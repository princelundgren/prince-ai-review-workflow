import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";

import { parseModelList, parseRunnerConfig, resolveReviewConfig } from "../.github/actions/review/config.mjs";

/** @type {string} */ let dir;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ai-review-config-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

test("parseRunnerConfig parses comments, blank lines, MODELS and FALLBACK_MODEL", () => {
  const parsed = parseRunnerConfig("# comment\n\nMODELS = claude-opus-5-6-medium, gemini-4-neon-high\r\nFALLBACK_MODEL=\n");
  assert.deepEqual(parsed, {
    ok: true,
    values: { MODELS: "claude-opus-5-6-medium, gemini-4-neon-high", FALLBACK_MODEL: "" },
  });
});

test("parseRunnerConfig rejects malformed lines and unknown keys", () => {
  assert.equal(parseRunnerConfig("MODELS claude-opus-5-6-medium").ok, false);
  const unknown = parseRunnerConfig("FOO=bar");
  assert.equal(unknown.ok, false);
  assert.match(/** @type {{ reason: string }} */ (unknown).reason, /FOO/);
  const injection = parseRunnerConfig("$(id)=bar");
  assert.equal(injection.ok, false);
  assert.doesNotMatch(/** @type {{ reason: string }} */ (injection).reason, /\$\(id\)/);
});

test("parseModelList deduplicates and validates model IDs", () => {
  assert.deepEqual(parseModelList("claude-opus-5-6-medium, gemini-4-neon-high, claude-opus-5-6-medium", "test"), {
    ok: true,
    models: ["claude-opus-5-6-medium", "gemini-4-neon-high"],
  });
  assert.equal(parseModelList("bad model!", "test").ok, false);
});

test("resolveReviewConfig uses env inputs when config file is absent", () => {
  const resolved = resolveReviewConfig({
    envModels: "claude-opus-5-6-medium",
    envFallback: "gemini-4-neon-high",
    configFile: join(dir, "missing"),
  });
  assert.deepEqual(resolved, {
    ok: true,
    models: ["claude-opus-5-6-medium"],
    fallback: "gemini-4-neon-high",
  });
});

test("resolveReviewConfig overrides env inputs and lets empty FALLBACK_MODEL disable fallback", async () => {
  const configFile = join(dir, "config");
  await writeFile(configFile, "MODELS=gemini-4-neon-high\nFALLBACK_MODEL=\n");
  const resolved = resolveReviewConfig({
    envModels: "claude-opus-5-6-medium",
    envFallback: "claude-sonnet-5-6-medium",
    configFile,
  });
  assert.deepEqual(resolved, { ok: true, models: ["gemini-4-neon-high"], fallback: "" });
});

test("resolveReviewConfig clears fallback when it is already a primary model", async () => {
  const configFile = join(dir, "config");
  await writeFile(configFile, "MODELS=claude-opus-5-6-medium,gemini-4-neon-high\nFALLBACK_MODEL=gemini-4-neon-high\n");
  const resolved = resolveReviewConfig({ configFile });
  assert.deepEqual(resolved, {
    ok: true,
    models: ["claude-opus-5-6-medium", "gemini-4-neon-high"],
    fallback: "",
  });
});

test("resolveReviewConfig fails closed on empty MODELS, bad config, or unreadable config directory", async () => {
  const emptyFile = join(dir, "empty-models");
  await writeFile(emptyFile, "MODELS=\n");
  assert.match(/** @type {{ reason: string }} */ (resolveReviewConfig({ envModels: "claude-opus-5-6-medium", configFile: emptyFile })).reason, /empty/);

  const badFile = join(dir, "bad");
  await writeFile(badFile, "EXTRA=1\n");
  assert.equal(resolveReviewConfig({ envModels: "claude-opus-5-6-medium", configFile: badFile }).ok, false);

  // Reading a directory triggers EISDIR (non-ENOENT).
  assert.match(/** @type {{ reason: string }} */ (resolveReviewConfig({ envModels: "claude-opus-5-6-medium", configFile: dir })).reason, /Could not read/);

  assert.match(/** @type {{ reason: string }} */ (resolveReviewConfig({ envModels: "", configFile: join(dir, "none") })).reason, /No models/);

  const badFallback = join(dir, "bad-fallback");
  await writeFile(badFallback, "FALLBACK_MODEL=a,b\n");
  assert.equal(resolveReviewConfig({ envModels: "claude-opus-5-6-medium", configFile: badFallback }).ok, false);
});
