import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import { ask, claudeArgs, parseTimeoutMinutes, readStream } from "../.github/actions/review/claude.mjs";

const init = { type: "system", subtype: "init", tools: ["StructuredOutput"], mcp_servers: [] };
const answer = { summary: { critical: "None.", suggestions: "None.", nits: "None.", checked: "All." }, findings: [] };
const success = { type: "result", subtype: "success", is_error: false, result: "free text", structured_output: answer };
/** @param {object[]} events */
const stream = (...events) => events.map((event) => JSON.stringify(event)).join("\n") + "\n";
/** @param {string} error */
const failed = (error) => stream(init, { type: "assistant", error }, { type: "result", subtype: "success", is_error: true, result: "secret text" });

test("readStream takes the structured answer, not the free text", () => {
  assert.deepEqual(readStream(stream(init, { type: "rate_limit_event" }, success)), { ok: true, response: JSON.stringify(answer) });
});

for (const [name, change] of /** @type {const} */ ([
  ["another tool", { tools: ["StructuredOutput", "Bash"] }],
  ["an MCP server", { mcp_servers: [{ name: "x" }] }],
  ["no tool list", { tools: undefined }],
])) {
  test(`readStream refuses a session that started with ${name}`, () => {
    const outcome = readStream(stream({ ...init, ...change }, success));
    assert.match(/** @type {{ reason: string }} */ (outcome).reason, /more than the answer tool/);
  });
}

for (const [error, reason] of /** @type {const} */ ([
  ["rate_limit", /usage limit/],
  ["authentication_failed", /refused the runner's token \(authentication_failed\)/],
  ["billing_error", /refused the runner's token \(billing_error\)/],
  ["overloaded", /run failed \(overloaded\)/],
  ["Bad\ntext", /run failed \(success\)/],
])) {
  test(`readStream names a run that failed with ${JSON.stringify(error)} without quoting it`, () => {
    const outcome = /** @type {{ ok: boolean, reason: string }} */ (readStream(failed(error)));
    assert.equal(outcome.ok, false);
    assert.match(outcome.reason, reason);
    assert.doesNotMatch(outcome.reason, /secret|Bad/);
  });
}

test("readStream refuses output with no session, no result, no structured answer or a broken line", () => {
  for (const text of ["", stream(init), stream(init, { ...success, structured_output: undefined }), "not json\n"]) {
    assert.equal(readStream(text).ok, false);
  }
});

test("readStream refuses an answer the review can't post", () => {
  const finding = { severity: "🟡", path: "a.js", line: 1, side: "RIGHT", body: "" };
  const outcome = readStream(stream(init, { ...success, structured_output: { ...answer, findings: [finding] } }));
  assert.match(/** @type {{ reason: string }} */ (outcome).reason, /findings\[0\]\.body/);
});

test("claudeArgs shuts off tools and the user's setup, and splits the effort off the model ID", () => {
  assert.deepEqual(claudeArgs({ model: "claude-opus-5-6-medium", systemFile: "s", schema: "{}" }), [
    "-p", "--safe-mode", "--setting-sources", "user", "--strict-mcp-config", "--tools", "",
    "--disable-slash-commands", "--no-session-persistence",
    "--model", "claude-opus-5-6", "--effort", "medium",
    "--system-prompt-file", "s", "--json-schema", "{}", "--output-format", "stream-json", "--verbose",
  ]);
  const plain = claudeArgs({ model: "claude-opus-5-6", systemFile: "s", schema: "{}" });
  assert.equal(plain[plain.indexOf("--model") + 1], "claude-opus-5-6");
  assert.equal(plain.includes("--effort"), false);
});

/** @type {string} */
let dir;
/** @param {Partial<Parameters<typeof ask>[0]>} [change] */
const call = (change) => ask({
  claude: join(dir, "claude"), model: "claude-opus-5-6-medium", tokenFile: join(dir, "token"), home: join(dir, "home"),
  work: join(dir, "work"), systemFile: join(dir, "system.md"), materialFile: join(dir, "material.md"), ...change,
});
/** @param {string} body */
const standIn = async (body) => {
  await writeFile(join(dir, "claude"), `#!${process.execPath}\n${body}`);
  await chmod(join(dir, "claude"), 0o755);
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "claude-"));
  await writeFile(join(dir, "token"), "the-token\n");
  await writeFile(join(dir, "material.md"), "the material");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

test("ask gives Claude Code the material and the token, and nothing else of the job's environment", async () => {
  process.env.JOB_SECRET = "leak";
  await standIn(`
    const fs = require("node:fs");
    fs.writeFileSync(${JSON.stringify(join(dir, "seen.json"))}, JSON.stringify({ env: process.env, cwd: process.cwd(), args: process.argv.slice(2), stdin: fs.readFileSync(0, "utf8"), home: fs.readdirSync(process.env.HOME) }));
    process.stdout.write(${JSON.stringify(stream(init, success))});`);
  try {
    assert.deepEqual(call(), { ok: true, response: JSON.stringify(answer) });
  } finally {
    delete process.env.JOB_SECRET;
  }
  const seen = JSON.parse(await readFile(join(dir, "seen.json"), "utf8"));
  // macOS adds this one to every process it starts.
  delete seen.env.__CF_USER_TEXT_ENCODING;
  assert.deepEqual(seen.env, {
    PATH: "/usr/bin:/bin", HOME: join(dir, "home"), CLAUDE_CODE_OAUTH_TOKEN: "the-token", DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_ATTACHMENTS: "1", DISABLE_AUTO_COMPACT: "1", FORCE_PROMPT_CACHING_5M: "1",
  });
  assert.equal(seen.cwd, await realpath(join(dir, "work")));
  const schema = JSON.parse(await readFile(new URL("../.github/actions/review/answer-schema.json", import.meta.url), "utf8"));
  assert.deepEqual(JSON.parse(seen.args[seen.args.indexOf("--json-schema") + 1]), schema);
  assert.equal(seen.stdin, "the material");
  assert.deepEqual(seen.home, []);
});

test("ask has the runner hide the token in its log, and prints it nowhere else", async (t) => {
  await standIn(`process.stdout.write(${JSON.stringify(stream(init, success))});`);
  const log = t.mock.method(console, "log", () => {});
  const before = process.env.GITHUB_ACTIONS;
  try {
    process.env.GITHUB_ACTIONS = "true";
    call();
    assert.deepEqual(log.mock.calls.map((printed) => printed.arguments), [["::add-mask::the-token"]]);
    delete process.env.GITHUB_ACTIONS;
    call();
    assert.equal(log.mock.callCount(), 1);
  } finally {
    if (before === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = before;
  }
});

test("ask reports why Claude Code stopped before it read all the material", async () => {
  await writeFile(join(dir, "material.md"), "x".repeat(900_000));
  await standIn(`require("node:fs").writeSync(1, ${JSON.stringify(failed("rate_limit"))}); process.exit(1);`);
  assert.deepEqual(call(), { ok: false, reason: "Claude hit its usage limit." });
});

test("parseTimeoutMinutes defaults to 12 and enforces 1..15", () => {
  assert.equal(parseTimeoutMinutes(undefined), 12);
  assert.equal(parseTimeoutMinutes(""), 12);
  assert.equal(parseTimeoutMinutes("6"), 6);
  assert.equal(parseTimeoutMinutes("15"), 15);
  assert.throws(() => parseTimeoutMinutes("0"));
  assert.throws(() => parseTimeoutMinutes("16"));
  assert.throws(() => parseTimeoutMinutes("abc"));
});

test("ask reports a missing token, a missing Claude Code and a call that hangs", async () => {
  await standIn("setTimeout(() => {}, 60000);");
  const reason = (/** @type {ReturnType<typeof ask>} */ outcome) => (outcome.ok ? "" : outcome.reason);
  assert.match(reason(call({ tokenFile: join(dir, "none") })), /no Claude token/);
  assert.match(reason(call({ claude: join(dir, "none") })), /not installed/);
  assert.match(reason(call({ timeoutMs: 300 })), /no answer within/);
});
