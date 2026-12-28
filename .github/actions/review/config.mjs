// @ts-check
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ALLOWED_KEYS = new Set(["MODELS", "FALLBACK_MODEL"]);
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_KEY_PATTERN = /^[A-Z_]{1,32}$/;

/**
 * Parses a plain `KEY=VALUE` runner config file without shell evaluation.
 * Only `MODELS` and `FALLBACK_MODEL` are accepted; blank lines and `#` comments are ignored.
 * @param {string} text
 * @returns {{ ok: true, values: Record<string, string> } | { ok: false, reason: string }}
 */
export function parseRunnerConfig(text) {
  /** @type {Record<string, string>} */
  const values = {};
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) {
      return { ok: false, reason: `Invalid runner config on line ${i + 1}: expected KEY=VALUE.` };
    }
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (!ALLOWED_KEYS.has(key)) {
      const shown = SAFE_KEY_PATTERN.test(key) ? `'${key}'` : "unknown key";
      return { ok: false, reason: `Invalid runner config on line ${i + 1}: unsupported key ${shown}.` };
    }
    values[key] = value;
  }
  return { ok: true, values };
}

/**
 * Splits and validates a comma-separated model list, deduplicating while preserving order.
 * @param {string} raw
 * @param {string} source
 * @returns {{ ok: true, models: string[] } | { ok: false, reason: string }}
 */
export function parseModelList(raw, source) {
  /** @type {string[]} */
  const models = [];
  const seen = new Set();
  for (const part of raw.split(",")) {
    const model = part.trim();
    if (model === "") continue;
    if (!MODEL_ID_PATTERN.test(model)) {
      return { ok: false, reason: `Invalid model ID in ${source}.` };
    }
    if (!seen.has(model)) {
      seen.add(model);
      models.push(model);
    }
  }
  return { ok: true, models };
}

/**
 * Resolves active models and optional fallback model from runner config (if present) over action inputs.
 * An empty `FALLBACK_MODEL=` in the config file explicitly disables fallback.
 * @param {{ envModels?: string, envFallback?: string, configFile?: string }} input
 * @returns {{ ok: true, models: string[], fallback: string } | { ok: false, reason: string }}
 */
export function resolveReviewConfig({ envModels = "", envFallback = "", configFile }) {
  /** @type {Record<string, string>} */
  let fileValues = {};
  if (configFile) {
    /** @type {string | undefined} */
    let raw;
    try {
      raw = readFileSync(configFile, "utf8");
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "ENOENT") {
        return { ok: false, reason: "Could not read the runner config file." };
      }
    }
    if (raw !== undefined) {
      const parsed = parseRunnerConfig(raw);
      if (!parsed.ok) return parsed;
      fileValues = parsed.values;
    }
  }

  const hasFileModels = Object.hasOwn(fileValues, "MODELS");
  if (hasFileModels && fileValues.MODELS === "") {
    return { ok: false, reason: "MODELS in runner config is empty." };
  }
  const modelsResult = parseModelList(
    hasFileModels ? fileValues.MODELS : envModels,
    hasFileModels ? "runner config MODELS" : "models input",
  );
  if (!modelsResult.ok) return modelsResult;
  if (modelsResult.models.length === 0) {
    return { ok: false, reason: "No models were configured for the review." };
  }

  const hasFileFallback = Object.hasOwn(fileValues, "FALLBACK_MODEL");
  const rawFallback = (hasFileFallback ? fileValues.FALLBACK_MODEL : envFallback).trim();
  let fallback = "";
  if (rawFallback !== "") {
    if (!MODEL_ID_PATTERN.test(rawFallback)) {
      return {
        ok: false,
        reason: `Invalid model ID in ${hasFileFallback ? "runner config FALLBACK_MODEL" : "fallback-model input"}.`,
      };
    }
    if (!modelsResult.models.includes(rawFallback)) {
      fallback = rawFallback;
    }
  }

  return { ok: true, models: modelsResult.models, fallback };
}

/** @param {string} name */
function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function main() {
  const configFile = process.env.AI_REVIEW_CONFIG || join(required("HOME"), ".config/ai-review/config");
  const outFile = required("OUT_FILE");
  const failureFile = required("FAILURE_FILE");
  const result = resolveReviewConfig({
    envModels: process.env.MODELS ?? "",
    envFallback: process.env.FALLBACK_MODEL ?? "",
    configFile,
  });
  if (!result.ok) {
    writeFileSync(failureFile, result.reason);
    console.log(`::error::${result.reason}`);
    process.exitCode = 1;
    return;
  }
  writeFileSync(outFile, `${JSON.stringify({ models: result.models, fallback: result.fallback })}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.log(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
