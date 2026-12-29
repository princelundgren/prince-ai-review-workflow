# prince-ai-review-workflow — instructions for agents

This repository is public: everything in it, its commits and its pull requests are public. Write
nothing about the maintainer's own machines, accounts, private repositories or employer.

- **Tests:** `npm ci && node --test && npx tsc --noEmit -p .`
- **The prompt's shared sections** come from `review-prompt.md` in
  `princelundgren/prince-claude-pr-review-workflow`, at a pinned commit SHA.
- **The review lives in the `review` action**: public callers use `ai-review.yml`, whose job
  dispatches the pull request to an external review runner; the AWS role it assumes trusts that
  path, so the job stays in that file. Private repositories run `.github/actions/review` directly.
  `claude-*` models run through Claude Code and other models run through Antigravity CLI (`agy`).
  The default is `claude-opus-5-6-medium`, and runners can override `MODELS` and `FALLBACK_MODEL`
  via `~/.config/ai-review/config`. The external runner uses the action's scripts,
  `ai-review-part.md`, `inputs.models.default`, `CLAUDE_PROMPT_SHA` and `$RUNNER_TEMP/ai-review`
  by name, so keep those names. Pull requests merge with a merge commit.
- **Lint** with `actionlint`, and shellcheck the action's `run:` blocks and
  `.github/actions/review/*.sh` as `lint.yml` does, since actionlint skips a composite action's
  steps.
