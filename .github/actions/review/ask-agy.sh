#!/usr/bin/env bash
set -euo pipefail

# Runs the configured claude-* models in parallel against $RUNNER_TEMP/gemini/{system,material}.md and
# merges their structured answers via merge.mjs. External dispatchers run it by this name and path.
# Inputs via env: MODELS, RUNNER_TEMP, HOME, REVIEW_ACTION_DIR (defaults to GITHUB_ACTION_PATH).
action_dir="${REVIEW_ACTION_DIR:-${GITHUB_ACTION_PATH:?REVIEW_ACTION_DIR or GITHUB_ACTION_PATH is required}}"
runner_temp="${RUNNER_TEMP:?RUNNER_TEMP is required}"
token_file="${HOME:?HOME is required}/.config/ai-review/claude-oauth-token"
dir="$runner_temp/gemini"
home_base="$runner_temp/gemini-home"
work_base="$runner_temp/gemini-work"

IFS=',' read -r -a raw_models <<< "${MODELS:-}"
model_list=()
if [ "${#raw_models[@]}" -gt 0 ]; then
  for m in "${raw_models[@]}"; do
    m=$(printf '%s' "$m" | tr -d '[:space:]')
    [ -n "$m" ] || continue
    if [[ "$m" != claude-* ]]; then
      echo "The review runs only claude-* models, not '$m'." > "$dir/call-failure.txt"
      echo "::error::The review runs only claude-* models, not '$m'."
      exit 1
    fi
    model_list+=("$m")
  done
fi
if [ "${#model_list[@]}" -eq 0 ]; then
  echo "No models were configured for the review." > "$dir/call-failure.txt"
  exit 1
fi

rm -rf "$home_base" "$work_base" "$dir/models"
mkdir -p "$home_base" "$work_base" "$dir/models"
trap 'rm -rf "$home_base"' EXIT

# ask_model <index> <model>
ask_model() (
  m_dir="$dir/models/$1"
  mkdir -p "$m_dir"
  CLAUDE_BIN=$(command -v claude || true) CLAUDE_MODEL="$2" CLAUDE_TOKEN_FILE="$token_file" \
    CLAUDE_HOME="$home_base/$1" CLAUDE_WORK="$work_base/$1" SYSTEM_FILE="$dir/system.md" MATERIAL_FILE="$dir/material.md" \
    RESPONSE_FILE="$m_dir/response.txt" FAILURE_FILE="$m_dir/call-failure.txt" \
    node "$action_dir/claude.mjs" || echo "The Claude call failed; the job log says why." > "$m_dir/call-failure.txt"
)

pids=()
idx=0
for model in "${model_list[@]}"; do
  idx=$((idx + 1))
  ask_model "$idx" "$model" &
  pids+=("$!")
done
for pid in "${pids[@]}"; do
  wait "$pid" || true
done

node -e '
  const { writeFileSync } = require("node:fs");
  const { join } = require("node:path");
  const dir = process.argv[1];
  const models = process.argv.slice(2);
  const specs = models.map((model, i) => ({
    model,
    responseFile: join(dir, "models", String(i + 1), "response.txt"),
    failureFile: join(dir, "models", String(i + 1), "call-failure.txt"),
  }));
  writeFileSync(join(dir, "merge-input.json"), JSON.stringify(specs));
' "$dir" "${model_list[@]}"
MERGE_INPUT="$dir/merge-input.json" \
  RESPONSE_FILE="$dir/response.txt" \
  FAILURE_FILE="$dir/call-failure.txt" \
  MODELS_LINE_FILE="$dir/models-line.txt" \
  node "$action_dir/merge.mjs"
