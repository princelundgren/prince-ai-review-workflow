// @ts-check
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { readAnswer } from "./contract.mjs";

// Leaves the callers time to post: public pull requests wait 15 minutes for the review, jobs run 20.
const DEFAULT_TIMEOUT_MINUTES = 12;
const MAX_TIMEOUT_MINUTES = 15;
const TIMEOUT_MS = DEFAULT_TIMEOUT_MINUTES * 60 * 1000;

/**
 * Parses an optional timeout in minutes (1..15), defaulting to 12 when unset.
 * @param {string | undefined} raw
 * @returns {number}
 */
export function parseTimeoutMinutes(raw) {
  if (raw === undefined || raw === "") return DEFAULT_TIMEOUT_MINUTES;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`CLAUDE_TIMEOUT_MINUTES must be an integer between 1 and ${MAX_TIMEOUT_MINUTES}`);
  }
  const minutes = Number(raw);
  if (minutes > MAX_TIMEOUT_MINUTES) {
    throw new Error(`CLAUDE_TIMEOUT_MINUTES must be an integer between 1 and ${MAX_TIMEOUT_MINUTES}`);
  }
  return minutes;
}
// The one tool Claude Code offers under --tools "" with --json-schema: it hands back the answer.
const ANSWER_TOOL = "StructuredOutput";
const SIGN_IN_ERRORS = new Set(["authentication_failed", "oauth_org_not_allowed", "account_on_hold", "billing_error"]);

/** @typedef {{ ok: true, response: string } | { ok: false, reason: string }} Outcome */

/** @param {unknown} value @returns {value is Record<string, any>} */
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The arguments of a review call: no tools or MCP servers, and none of the user's hooks, skills or CLAUDE.md files. A
 * model ID may end in an effort level (`claude-opus-5-6-medium`), which Claude Code takes as a flag of its own.
 * @param {{ model: string, systemFile: string, schema: string }} call
 */
export function claudeArgs({ model, systemFile, schema }) {
  const [, name, effort] = /^(.+?)(?:-(low|medium|high|xhigh|max))?$/.exec(model) ?? [];
  return [
    // Safe mode still reads .claude/settings.local.json from a git repository around the runner; HOME's settings are empty.
    "-p", "--safe-mode", "--setting-sources", "user", "--strict-mcp-config", "--tools", "",
    "--disable-slash-commands", "--no-session-persistence",
    "--model", name, ...(effort ? ["--effort", effort] : []),
    "--system-prompt-file", systemFile, "--json-schema", schema, "--output-format", "stream-json", "--verbose",
  ];
}

/**
 * Takes the answer from Claude Code's stream-json output. A failure reason is the action's own text and never quotes
 * the stream, so nothing the model wrote reaches it.
 * @param {string} stream Claude Code's stdout, one JSON event per line
 * @returns {Outcome}
 */
export function readStream(stream) {
  /** @type {Record<string, any>[]} */
  const events = [];
  for (const line of stream.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const event = JSON.parse(line);
      if (isRecord(event)) events.push(event);
    } catch {
      return { ok: false, reason: "Claude Code wrote a line that isn't JSON; the job log has its errors." };
    }
  }
  const init = events.find((event) => event.type === "system" && event.subtype === "init");
  if (!init) return { ok: false, reason: "Claude Code stopped before it started a session; the job log has its errors." };
  const tools = Array.isArray(init.tools) ? init.tools : [undefined];
  if (tools.some((tool) => tool !== ANSWER_TOOL) || !Array.isArray(init.mcp_servers) || init.mcp_servers.length > 0) {
    return { ok: false, reason: "Claude Code started with more than the answer tool, so nothing it said is posted." };
  }
  const result = events.findLast((event) => event.type === "result");
  if (!result) return { ok: false, reason: "Claude Code ended without a result; the job log has its errors." };
  if (result.is_error !== false || result.subtype !== "success") {
    const error = events.findLast((event) => event.type === "assistant" && event.error)?.error;
    if (error === "rate_limit") return { ok: false, reason: "Claude hit its usage limit." };
    if (SIGN_IN_ERRORS.has(error)) {
      return { ok: false, reason: `Claude refused the runner's token (${error}): the maintainer renews it or its plan.` };
    }
    const cause = [error, result.subtype].find((text) => typeof text === "string" && /^[a-z_]{1,40}$/.test(text));
    return { ok: false, reason: `Claude Code's run failed (${cause ?? "unknown"}); the job log has its errors.` };
  }
  const response = JSON.stringify(result.structured_output ?? null);
  const answer = readAnswer(response);
  if (!answer.ok) return { ok: false, reason: `Claude's answer doesn't fit the review's form (${answer.reason}).` };
  return { ok: true, response };
}

/**
 * Asks Claude for the review in a process that gets only the token and an empty home and working directory.
 * @param {{ claude: string, model: string, tokenFile: string, home: string, work: string, systemFile: string, materialFile: string, timeoutMs?: number }} call
 * @returns {Outcome}
 */
export function ask({ claude, model, tokenFile, home, work, systemFile, materialFile, timeoutMs = TIMEOUT_MS }) {
  let token = "";
  try {
    token = readFileSync(tokenFile, "utf8").trim();
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") throw error;
  }
  if (!token) return { ok: false, reason: "This runner has no Claude token." };
  // Only the runner reads this command and hides the token from then on; anywhere else it would print it.
  if (process.env.GITHUB_ACTIONS === "true") {
    for (const line of token.split(/\r?\n/)) if (line) console.log(`::add-mask::${line}`);
  }
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  const actionDir = dirname(fileURLToPath(import.meta.url));
  const schema = JSON.stringify(JSON.parse(readFileSync(join(actionDir, "answer-schema.json"), "utf8")));
  const run = spawnSync(claude, claudeArgs({ model, systemFile, schema }), {
    cwd: work,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: home,
      CLAUDE_CODE_OAUTH_TOKEN: token,
      DISABLE_AUTOUPDATER: "1",
      // Without it, an @path in the pull request's text puts that file of the runner's into the prompt, tools or not.
      CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
      // A large pull request would otherwise be summarised before it is reviewed.
      DISABLE_AUTO_COMPACT: "1",
      // A review is two turns seconds apart, so the subscription's default 1-hour cache only costs more quota.
      FORCE_PROMPT_CACHING_5M: "1",
    },
    input: readFileSync(materialFile),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  if (run.stderr) console.error(run.stderr);
  const code = /** @type {NodeJS.ErrnoException | undefined} */ (run.error)?.code;
  if (code === "ENOENT") return { ok: false, reason: "Claude Code is not installed on this runner." };
  if (code === "ETIMEDOUT") return { ok: false, reason: `Claude gave no answer within ${timeoutMs / 60000} minutes.` };
  // EPIPE: Claude Code stopped before it read all the material; its output says why.
  if (run.error && code !== "EPIPE") throw run.error;
  return readStream(run.stdout);
}

/** @param {string} name */
function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function main() {
  const outcome = ask({
    claude: process.env.CLAUDE_BIN || "claude",
    model: required("CLAUDE_MODEL"),
    tokenFile: required("CLAUDE_TOKEN_FILE"),
    home: required("CLAUDE_HOME"),
    work: required("CLAUDE_WORK"),
    systemFile: required("SYSTEM_FILE"),
    materialFile: required("MATERIAL_FILE"),
    timeoutMs: parseTimeoutMinutes(process.env.CLAUDE_TIMEOUT_MINUTES) * 60 * 1000,
  });
  if (outcome.ok) writeFileSync(required("RESPONSE_FILE"), outcome.response);
  else {
    console.log(`::warning::${outcome.reason}`);
    writeFileSync(required("FAILURE_FILE"), outcome.reason);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.log(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
