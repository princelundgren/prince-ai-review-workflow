# prince-gemini-pr-review-workflow

[![Lint workflows](https://github.com/princelundgren/prince-gemini-pr-review-workflow/actions/workflows/lint.yml/badge.svg)](https://github.com/princelundgren/prince-gemini-pr-review-workflow/actions/workflows/lint.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A GitHub Actions workflow and composite action that reviews pull requests across
the configured Claude and Antigravity models (by default `claude-opus-5-6-medium`; a comma-separated
list runs in parallel and merges into one review) using the same review checklist as [`prince-claude-pr-review-workflow`](https://github.com/princelundgren/prince-claude-pr-review-workflow)
and posts one combined comment review (`## AI review of <sha>`) listing the models used.

## How to call

Call the workflow from a pull request workflow of your own, granting `id-token: write` and passing
`CI_SECRETS_AWS_ACCOUNT`. It reviews each ready pull request push from the maintainer by reading
`GEMINI_DISPATCH_TOKEN` and `GEMINI_DISPATCH_REPO` from Parameter Store (`/ci/gemini`) and sending
a `repository_dispatch` (`public-gemini-review`) event to an external review runner. Callers that
prefer opt-in reviews per pull request can
create a `gemini-review` label and trigger on `types: [labeled]` instead, adding
`github.event.label.name != 'gemini-review' ||` to the `concurrency.group` check so unrelated labels
don't cancel an in-progress review (the workflow removes `gemini-review` after the run):

```yaml
name: AI review

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

permissions: {}

# An event from anyone but the maintainer gets a group of its own, so it can't cancel or hold back
# a review: the called job skips it.
concurrency:
  group: ai-review-${{ github.event.pull_request.number }}${{ github.event.sender.id != 4346800 && format('-{0}', github.run_id) || '' }}
  cancel-in-progress: true

jobs:
  review:
    permissions:
      contents: read
      pull-requests: write
      id-token: write
    uses: princelundgren/prince-gemini-pr-review-workflow/.github/workflows/ai-review.yml@v1
    secrets:
      CI_SECRETS_AWS_ACCOUNT: ${{ secrets.CI_SECRETS_AWS_ACCOUNT }}
```

It needs the `CI_SECRETS_AWS_ACCOUNT` secret and a reader role
that trusts the calling repository.

### Private repositories, through Claude Code and Antigravity

A private repository can run the review action itself on a self-hosted runner that has Claude Code
(`claude`) for `claude-*` models and/or Antigravity CLI (`agy`) for other models, so reviews are
paid by the runner user's own subscriptions and read no API key.

Put a Claude token from `claude setup-token` in `~/.config/ai-review/claude-oauth-token`, mode
`0600`. For Antigravity models, sign `agy` in via the macOS login Keychain or place its token file
at `~/.gemini/antigravity-cli/antigravity-oauth-token` (mode `0600`). When `FALLBACK_MODEL` is set
and no primary model answers, the action retries with that model inside the 15-minute budget.
When no model answers, the action posts a notice that says why instead of a review.

To toggle active models or fallback on a runner without changing calling workflows or tags, create
`~/.config/ai-review/config` (plain `KEY=VALUE` lines, no shell evaluation):

```ini
MODELS=claude-opus-5-6-medium
FALLBACK_MODEL=gemini-4-neon-high
```

`MODELS` overrides the `models` input and `FALLBACK_MODEL` overrides the `fallback-model` input
(setting `FALLBACK_MODEL=` disables fallback). Invalid config syntax or unknown keys fail closed.

```yaml
name: AI review

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

permissions: {}

concurrency:
  group: ai-review-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  review:
    # A person's ready pull request from a branch here; bots' pull requests stay off the runner.
    if: >-
      github.event.pull_request.draft == false
      && github.event.pull_request.head.repo.full_name == github.repository
      && github.event.pull_request.user.type == 'User'
    runs-on: [self-hosted, gemini-review]
    timeout-minutes: 20
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: princelundgren/prince-gemini-pr-review-workflow/.github/actions/review@v1
```

Claude Code runs with an empty home directory, no tools beyond the one that returns the answer, no
MCP servers and none of the user's hooks, skills or `CLAUDE.md` files. Attachments are off, since an
`@path` in the pull request's text would otherwise add that file of the runner's to the prompt. If
it starts with another tool or an MCP server, its answer is thrown away.

The runner runs as its user, with that user's keys and signed-in sessions, and under `pull_request`
the workflow is the branch's own: anyone who can push a branch, people, apps and bots alike, can run
their own steps on it. So, before registering one:

- Register it to the one repository, or to a runner group that only selected private repositories
  can use.
- Keep "Run workflows from fork pull requests" off for those repositories.

## License

[MIT](LICENSE)
