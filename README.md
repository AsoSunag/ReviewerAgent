# Reviewer Agent

An unattended pull request / merge request steward built on the
[Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/typescript). It acts like a senior
engineer and architect on every PR:

- **CI failures**: reads the failing job logs, decides whether each failure comes from the PR,
  is flaky, is an infrastructure problem or already existed on the target branch, fixes the ones the PR
  caused, and posts a short CI analysis.
- **Review comments**: answers every new comment from a trusted reviewer. It implements the changes
  it agrees with, explains its reasons when it disagrees, answers questions,
  and asks for clarification when a comment is ambiguous.
- **Summary on demand**: ask at any time what it fixed and why (see below).

Works on **GitHub** (Actions) and **GitLab** (CI + a small webhook relay), or **locally** on your machine
(see [Local mode](#local-mode)).

## Modes

Set with `AGENT_MODE` (or the action's `mode` input):

| Mode | What happens to a fix |
|---|---|
| `propose` (default) | Pushed to its own branch, `reviewer-agent/pr-<n>/P<k>`, and posted as a **proposal comment** with the reason and the diff. It reaches the PR branch only when a human approves it. |
| `autofix` | Committed and pushed straight to the PR branch. |

### Working with proposals

Reply on the PR/MR:

| Comment | Effect |
|---|---|
| `/agent apply P3` | Lands P3 on the PR branch: a fast-forward, or a cherry-pick if the branch has moved since. **Handled by code with no Claude call; only trusted reviewers can approve.** |
| `/agent apply P1 P3 P4` | Lands several proposals, in that order. Separate ids with spaces, commas or "and" (`P1, P3 and P4`). One that fails, for example on a conflict, does not stop the others; the reply lists the result of each one. |
| `/agent discard P3 [reason]` | Deletes the proposal branch and marks the proposal as discarded. Also takes several ids: `/agent discard P2 P5 [reason]`. Start the reason with a word, not an id: `/agent discard P2 P3 already covers it` discards both, `/agent discard P2 because P3 covers it` only P2. |
| `/agent revise P3 <instructions>` | The agent reworks P3 following your instructions and updates the proposal comment (new revision, new diff). |
| Plain-words reply about P3 | Same as `revise`, or `discard` if you ask to drop it. |

Claude cannot apply a proposal itself, even if a comment asks it to. Only your `apply` command lands code.

**Rework it yourself on disk.** From your local clone, on the PR branch:

```bash
node /path/to/ReviewerAgent/dist/index.js --pr 12 --proposal P3 --write
#   → saves .reviewer-agent/P3.patch and applies it as staged, uncommitted changes
node /path/to/ReviewerAgent/dist/index.js --pr 12 --proposal P3 --patch-only   # only write the patch file
```

This uses your own `origin` remote and credentials, and needs no token or API key. Once you have committed
your version, comment `/agent discard P3`.

The prefix is configurable (`AGENT_COMMAND_PREFIX`). There can be at most `AGENT_MAX_OPEN_PROPOSALS`
(default 5) open proposals per PR.

## Local mode

You can also run the agent on your own machine instead of in CI. It opens the PR for you and then
stays on your machine, watching that PR until it is merged or closed.

> **Before you use it, consider Claude Code's built-in `/ship` and `/steward`.** Local mode is very similar
> to them. `/ship` commits, pushes, opens the PR, reviews it, then watches CI failures, conflicts and review
> comments until the PR is merged or closed. `/steward` does the watching part for a PR that already exists.
> Neither ever merges. If you mainly want "open my PR and babysit it from my session", they may be all you need.
> Local mode is worth it when you want this agent's own behaviour on your machine: the **propose / apply
> workflow** and `/agent` commands, the same prompts and guardrails as its CI mode, `summary`, and one tool
> that works the same in CI and locally.

### Install

```bash
git clone https://github.com/AsoSunag/ReviewerAgent && cd ReviewerAgent
npm ci && npm run build && npm link          # puts `reviewer-agent` on your PATH
claude           # then /login with your Claude subscription (or export ANTHROPIC_API_KEY=…)
gh auth login    # GitHub, or: glab auth login (GitLab)
```

### Use

From your clone of the project, on your feature branch:

```bash
reviewer-agent open-pr [--title …] [--body …] [--base main] [--draft]   # push, open (or reuse) the PR, then watch it
reviewer-agent watch [--pr 12]            # watch a PR that already exists (default: the current branch's)
reviewer-agent apply P3 [P4 …]            # decide on one or more proposals from the terminal
reviewer-agent discard P3 [P4 …] [reason]
reviewer-agent revise P3 use a map instead of the switch
reviewer-agent write P3 [--patch-only]    # put the proposal in your working copy, uncommitted
reviewer-agent summary                    # what it fixed and why
```

While `open-pr`/`watch` runs in a terminal, **each new proposal (or new revision) is shown with a prompt**:
`[a]pply [d]iscard [r]evise [w]rite to disk [l]ater`. You can also decide on the PR with `/agent …` comments.
Whichever answer arrives first is the one used. A decision taken in the terminal is posted on the PR as your
own `/agent …` comment, so there is a record of it there, and it is then processed straight away.

How it works locally:
- **Your working copy is never touched.** The agent works in its own git worktree under
  `~/.reviewer-agent/<repo>-<id>/pr-<n>`, outside the repository so your test runner and linter don't see it.
  The worktree is removed when the PR is merged or closed.
- **Your credentials.** Your `gh`/`glab` login (or `GITHUB_TOKEN`/`GITLAB_TOKEN`), and your git identity for
  commits, which are still marked with the `Reviewer-Agent: true` trailer. Pushes come from you, so CI re-runs
  normally. The agent's shell cannot run `gh`/`glab`, since those are logged in as you.
- **Comments are posted under your account**, with a visible "🤖 posted by reviewer-agent" signature
  (`AGENT_SIGNATURE` changes it).
- **Polling.** It checks the PR every 60 s (`--interval`) and slows down to every 10 min when nothing happens.
  It calls Claude only when there is something to do.
- **Stop and restart any time.** All state lives in the PR (hidden markers in comments). A lock file prevents
  two local processes from working on the same PR at once.
- It runs only while your machine is on. Comments that arrive while it's off are handled on the next start.

### From Claude Code

`claude-code/skills/reviewer-agent/SKILL.md` is a skill that lets you say *"open a PR for this with the
reviewer agent"* in a Claude Code session. Claude runs `reviewer-agent open-pr --no-prompt` in the
background, and then runs `apply` / `discard` / `revise` / `summary` for you when you ask. Install it with:

```bash
mkdir -p ~/.claude/skills && cp -r claude-code/skills/reviewer-agent ~/.claude/skills/
```

A watcher started this way stops with the Claude Code session. For longer watching, run `reviewer-agent watch`
in a terminal.

## Asking for a summary of what it fixed and why

**On the PR/MR:** post a comment such as *"What did you fix and why?"* (include the `AGENT_MENTION` text
if you set one). The agent replies with a summary in these parts: fixes that landed (each with its root cause,
its trigger and the commit or proposal), proposals still waiting for a decision or discarded, suggestions
it declined and why, and open items such as flaky or infrastructure failures.

**From a terminal:** read-only. Nothing is checked out or posted.

```bash
GITHUB_REPOSITORY=AsoSunag/some-repo GITHUB_TOKEN=… \
  node dist/index.js --platform github --pr 123 --summary
# GitLab: GITLAB_PROJECT_ID=group/project GITLAB_API_URL=https://gitlab.com/api/v4 GITLAB_TOKEN=… … --platform gitlab --pr 45 --summary
```

The summary comes only from the agent's own record on the PR: its commits (marked with
`Reviewer-Agent: true`, whose messages must state the trigger and the reason) and the comments it posted.
It does not reconstruct anything after the fact.

## How it works

```
trigger (PR opened, CI finished, comment posted)
  └─ src/index.ts
       ├─ event.ts       turns the GitHub/GitLab event into a PR number
       ├─ forge/*        GitHub & GitLab REST adapters (PR, CI jobs, logs, comments)
       ├─ pre-flight     nothing to do (CI green or pending, no new comments)? → exit, Claude is not called
       ├─ git.ts         checks out the PR branch; token is passed per command, never stored in .git/config
       ├─ commands.ts    propose mode: runs "/agent apply|discard P<n>" without calling Claude
       └─ query()        Claude Agent SDK with the Claude Code tools (Read/Edit/Bash/…) plus an
                         in-process MCP server "forge" (tools.ts):
                           always:   get_ci_status, get_job_log, list_pending_comments, get_agent_history,
                                     reply_to_comment, report_ci_result
                           autofix:  push_changes, sync_with_remote
                           propose:  list_proposals, propose_fix, checkout_proposal, discard_proposal
```

A proposal's state is kept in a hidden marker in its own comment (branch, base commit, current head,
status, revision), so no database is needed. `src/proposals.ts` covers the format, and `src/local.ts`
covers `--write`.

**Not acting twice:** every comment the agent posts carries a hidden marker
(`<!-- reviewer-agent reply-to=<id> -->` or `ci-handled sha=… jobs=…`). A comment counts as answered,
and a CI failure as handled, once a marker for it exists. The agent never reacts to its own comments.
Every agent commit carries the trailer `Reviewer-Agent: true`. After `AGENT_MAX_AUTOFIX_COMMITS`
(default 5) such commits on a PR, pushing is turned off and the agent only comments.

**Working with the Claude code review:** comments from the bots in `AGENT_TRUSTED_BOTS` (default
`claude[bot]`, the Claude GitHub App's code review) are handled like a trusted reviewer's: the agent checks each
finding against the code, then fixes or proposes a fix, or explains why it is a false positive. Bots never need the
`AGENT_MENTION` text and can never apply or discard a proposal. To stop *fix → push → review again → fix …*,
the agent's replies to bot comments record the PR head commit (`bot-round=<sha>`). After
`AGENT_MAX_BOT_ROUNDS` (default 3) distinct commits, new bot comments are ignored, with one notice on the PR;
comments from people are still answered.

**Guardrails:**
- Runs in `dontAsk` permission mode: only the tools it lists are allowed.
- `git push`, `git remote`, `git config`, `git worktree`, `gh`, `glab`, `curl`, `wget` and WebFetch are blocked. The agent can push only
  through its tools. In autofix mode, `push_changes` can only fast-forward the PR branch. In propose mode, it can only
  push to its own proposal branches. Both check the commit trailer.
- Forge tokens are removed from the environment the agent's shell sees.
- Answers only comments from trusted users: GitHub `author_association` in `OWNER, MEMBER, COLLABORATOR`;
  GitLab Developer access or higher, plus the bots in `AGENT_TRUSTED_BOTS` (GitHub only). Ignores other bots and PRs from forks.
- The system prompt forbids making CI pass by weakening it (skipping tests, disabling lint rules, editing CI config).
- Limits per run: `maxTurns` and `maxBudgetUsd`.

## Claude credentials

The agent can run on your **Claude Pro/Max subscription** or on an **API key**, in CI and locally.

| | Subscription | API key |
|---|---|---|
| Get it | `claude setup-token` (in a terminal where Claude Code is installed; prints a token valid for one year) | [Claude Console](https://console.anthropic.com) → API keys |
| Secret / variable | `CLAUDE_CODE_OAUTH_TOKEN` | `ANTHROPIC_API_KEY` |
| GitHub Action input | `claude-code-oauth-token` | `anthropic-api-key` |
| Billing | Counts against your subscription's usage limits | Per token |

If both are set, the subscription token is used. Set `AGENT_CLAUDE_AUTH=api-key` to force the key instead.
Locally you need neither: the agent uses whatever `claude` is logged in with on your machine
(`AGENT_CLAUDE_AUTH=subscription` ignores an `ANTHROPIC_API_KEY` that happens to be in your shell).
Each run logs which one it used (`Claude auth: …`).

**Keeping the credential out of the agent's shell.** With `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`, Claude Code runs
the agent's shell commands in a sandbox that cannot see the Claude credential. On Linux that sandbox needs
**bubblewrap and socat**, and a kernel that lets bubblewrap create namespaces. Where it cannot start, Claude Code
blocks the shell entirely, so the agent can still answer comments but cannot build, test or commit.
`AGENT_SCRUB_SUBPROCESS_ENV` (action input `scrub-subprocess-env`) decides:

| Value | Behaviour |
|---|---|
| `auto` (default) | **In CI: always on.** If the sandbox cannot start, the agent's shell is blocked and the run shows a warning: it fails closed and never exposes the credential. **Locally:** on if the Linux sandbox starts, otherwise off. There the credential is your own login or key on your own machine. |
| `1` | Always on, even if that blocks the shell. |
| `0` | Off. The agent's shell commands can read the credential. In CI this is the only way to run the shell without the sandbox. |

The GitHub Action installs bubblewrap and socat on Linux runners, so the sandbox starts and the agent keeps a working
shell (`ci.yml` checks this on `ubuntu-latest`). Each run logs the decision, e.g.
`Credential scrub for the agent's shell: on (auto: bubblewrap and socat available)`.

**GitLab and self-hosted runners.** Most Docker runners cannot create the namespaces bubblewrap needs. There the
agent can answer comments, but its shell is blocked, so it cannot build, test or make proposals. You can either:
- run the job where unprivileged user namespaces are allowed, and install `bubblewrap` and `socat` in the job, or
- set `AGENT_SCRUB_SUBPROCESS_ENV=0` to accept that the agent's shell commands can read the credential. That
  includes commands a prompt injection in a CI log or comment could talk it into.

On macOS and Windows runners the scrub is on too. The agent does not check whether Claude Code's sandbox starts there.

`AGENT_MAX_BUDGET_USD` still applies on a subscription. There it is measured in API-price equivalent,
and stops a runaway run before it uses up your limits.

## Setup: GitHub

1. Add the repository secret `CLAUDE_CODE_OAUTH_TOKEN` (subscription) or `ANTHROPIC_API_KEY`
   (see [Claude credentials](#claude-credentials)). The template uses the subscription token; switch the
   commented line to use an API key.
2. Copy `templates/github/reviewer-agent.yml` to `.github/workflows/` in the watched repository. Then:
   - set `workflow_run.workflows` to the names of your CI workflows;
   - add the steps that install your toolchain, so the agent can run builds and tests.
   The template starts the agent once per review (`pull_request_review`), not once per inline comment.
   An older copy that also lists `pull_request_review_comment` works, but it starts a duplicate run for each comment.
   Runs shown as **cancelled** are expected: the job's concurrency group keeps one running and one waiting
   run per PR, and GitHub cancels older waiting runs when a burst of comments arrives. The run that is left
   reads every unanswered comment from the PR, so nothing is missed.
   The group is the PR number for every event. In an older copy, `workflow_run` events used the branch
   name instead (`github.event.workflow_run.head_branch` before `inputs.pr_number`). Then a run started
   after CI and one started by a review ran at the same time, and **both answered the same comments**.
   Copy the template's `concurrency.group` line to fix it.
3. **Who can start the agent.** Comment, review and post-CI runs get your secrets and a write token, whoever
   wrote the comment, and the agent then builds and tests the PR's code. The template's `if:` therefore starts the job only:
   - for this repository's own branches, not forks (plus a first step that stops comment runs on a fork's PR);
   - for comments and reviews by the owner, members and collaborators, or by `claude[bot]`;
   - once per bot review round: `claude[bot]` posts each inline comment as a review with no body, and those
     are skipped.

   The agent also ignores untrusted comments in its own code, but only after the job has started. If you change
   `trusted-bots`, change `'claude[bot]'` in the `if:` too. A bot that is missing there never starts a run.
   An older copy of the template has none of these checks. It still works, but anyone's comment starts a run
   with your secrets, and each inline comment from `claude[bot]` starts a run that is then cancelled. Copy the
   template's `if:` and its first step to fix it.
4. Pushes made with `GITHUB_TOKEN` **do not trigger new workflow runs**. To have CI re-run on the
   agent's fixes, use a GitHub App token (commented-out step in the template) or a fine-grained PAT.
5. If the repository (or its organization) limits which actions may run (*Settings → Actions → General →
   Allow specified actions*), keep **Allow actions created by GitHub** on (the action uses
   `actions/setup-node`) and add `AsoSunag/ReviewerAgent@*` to the list (not needed in repositories that
   AsoSunag owns: an owner's own actions are always allowed). Otherwise the run ends in **startup failure**
   with no jobs and no log. If you also run Claude's own PR review (see
   [This repository's own setup](#this-repositorys-own-setup)), add `anthropics/claude-code-action@*` and
   `oven-sh/setup-bun@*`, which that action uses internally. Without the second one, the review fails in
   *Set up job*.

Manual run: *Actions → Reviewer Agent → Run workflow* with a PR number.

## Setup: GitLab

1. Create a project access token (role Developer, scopes `api` and `write_repository`). Add it as the masked
   CI/CD variable `AGENT_GITLAB_TOKEN`, and add `CLAUDE_CODE_OAUTH_TOKEN` (subscription) or `ANTHROPIC_API_KEY`
   as well.
2. `include:` `templates/gitlab/reviewer-agent.gitlab-ci.yml` in your `.gitlab-ci.yml`, and add the toolchain
   your project needs to its `before_script`. The job runs in the `.post` stage of merge request pipelines,
   so it sees the final CI result.
3. GitLab CI cannot start on comments, so deploy the relay for that (any small container host):
   ```bash
   GITLAB_RELAY_SECRET=… GITLAB_TRIGGER_TOKEN=… GITLAB_API_URL=https://gitlab.example.com/api/v4 \
     node dist/relay/gitlab-relay.js
   ```
   Add a project webhook pointing at it (trigger: *Comments*, secret token = `GITLAB_RELAY_SECRET`).
   The relay starts a pipeline with `AGENT_EVENT=review_comment` and `AGENT_MR_IID`. Add the rule
   `if: $AGENT_EVENT → when: never` to your other jobs so those pipelines run only the agent.

## Configuration (env)

| Variable | Default | Meaning |
|---|---|---|
| `AGENT_MODE` | `propose` | `propose` (a human approves each fix) or `autofix` (the agent pushes) |
| `AGENT_COMMAND_PREFIX` | `/agent` | Prefix of the `apply` / `discard` / `revise` commands |
| `AGENT_MAX_OPEN_PROPOSALS` | `5` | Open proposals allowed per PR |
| `CLAUDE_CODE_OAUTH_TOKEN` | _(unset)_ | Claude Pro/Max subscription token from `claude setup-token` (see [Claude credentials](#claude-credentials)) |
| `ANTHROPIC_API_KEY` | _(unset)_ | API key, billed per token |
| `AGENT_CLAUDE_AUTH` | `auto` | `subscription`, `api-key` or `auto` (subscription token first, then API key, then the local `claude` login) |
| `AGENT_SCRUB_SUBPROCESS_ENV` | `auto` | Keep the Claude credential out of the agent's shell with Claude Code's sandbox: `auto` (fails closed in CI), `1` or `0` (see [Claude credentials](#claude-credentials)) |
| `AGENT_MODEL` | `claude-opus-5-5` | Claude model |
| `AGENT_EFFORT` | `high` | `low`…`max` |
| `AGENT_MAX_TURNS` | `80` | Agent turn limit per run |
| `AGENT_MAX_BUDGET_USD` | `5` | Cost ceiling per run (API-price equivalent when on a subscription) |
| `AGENT_MAX_AUTOFIX_COMMITS` | `5` | Autofix loop guard: agent commits per PR before pushing is turned off |
| `AGENT_MENTION` | _(unset)_ | Answer only comments containing this text, e.g. `@reviewer-agent` |
| `AGENT_TRUSTED_ASSOCIATIONS` | `OWNER,MEMBER,COLLABORATOR` | GitHub authors whose comments the agent answers |
| `AGENT_TRUSTED_BOTS` | `claude[bot]` | GitHub bots whose review comments the agent acts on (set but empty = none) |
| `AGENT_MAX_BOT_ROUNDS` | `3` | Bot review loop guard: PR head commits on which the agent answers bot comments |
| `AGENT_LOGIN` | _(the token's account)_ | Accounts the agent posts as, comma-separated. Only their comments count as the agent's replies, proposals and markers, so nobody else can forge one. Unset: the token's own account (`GET /user`); a GitHub Actions or App token cannot look itself up, so any bot except `AGENT_TRUSTED_BOTS` counts, including other apps that comment (Dependabot, Codecov…). If such apps are installed, set it: `github-actions[bot]` for `GITHUB_TOKEN`, `<slug>[bot]` for an App token. If you also run local mode on the same PR, list your login too. Any other lookup failure stops the run rather than trusting every author |
| `AGENT_GITLAB_MIN_ACCESS_LEVEL` | `30` | GitLab minimum access level |
| `AGENT_CHECK_NAME` | `reviewer-agent` | The agent's own job name, left out of the CI status |
| `AGENT_WORKDIR` | cwd | Checkout of the watched repository |
| `AGENT_DRY_RUN` | `false` | Print comments and pushes instead of performing them |
| `AGENT_GIT_NAME` | `github-actions[bot]` (GitLab: `reviewer-agent`) | Author and committer name of the agent's commits |
| `AGENT_GIT_EMAIL` | `41898282+github-actions[bot]@users.noreply.github.com` (GitLab: `reviewer-agent@noreply.invalid`) | Their email. With a GitHub App token, use the App's bot: `<bot user id>+<slug>[bot]@users.noreply.github.com` |
| `AGENT_SIGNATURE` | _(local: "🤖 posted by reviewer-agent")_ | Visible line added to the agent's comments |

The agent loads the watched repository's `CLAUDE.md` / `.claude/settings.json` (`settingSources: ["project"]`),
so you can describe project conventions and test commands there.

## Development

```bash
npm ci
npm test          # unit tests (node:test, no extra dependencies)
npm run typecheck # sources and tests
```

Tests sit next to the code as `src/**/*.test.ts`. They are compiled to `dist-test/` with `tsconfig.test.json`,
so they never end up in `dist/`. They cover the logic that decides what the agent does without a model call:
`/agent` command parsing and execution (with a fake git and forge), the Claude credential choice, the
loop-guard markers, and the sandbox decision. CI runs them on every PR.

## Local testing

```bash
npm ci && npm run build
cd /path/to/checkout-of-watched-repo
GITHUB_REPOSITORY=owner/repo GITHUB_TOKEN=… \
  node /path/to/ReviewerAgent/dist/index.js --platform github --pr 123 --dry-run
```

`--dry-run` prints replies, CI reports and pushes instead of performing them. It still checks out
the PR branch and may make local commits. `--no-checkout` uses the current checkout as is.

## This repository's own setup

This repository reviews its own pull requests with Claude, and runs the agent on them. You can copy this
setup into a project that uses the agent:

| Workflow | What it does |
|---|---|
| [`ci.yml`](.github/workflows/ci.yml) | Typecheck, unit tests (`npm test`) and build, plus a check that Claude Code's sandbox starts on the runner. The Reviewer Agent acts on its results. |
| [`claude-code-review.yml`](.github/workflows/claude-code-review.yml) | Claude reviews every PR with a custom prompt. Each finding is labelled `[blocker]`, `[should-fix]` or `[nit]`. A blocker or should-fix must name the line and the input or sequence that breaks it. There are at most 5 nits, posted as inline comments plus one summary. The prompt also lists checks specific to this agent: trust boundaries, the propose gate, secrets, the tool sandbox, prompt injection, loop guards, GitHub/GitLab parity, local mode and workflow safety. Adapt that list to your project. Skips forks' PRs. Re-run it by PR number from the Actions tab. |
| [`claude.yml`](.github/workflows/claude.yml) | `@claude` in an issue or PR comment, for the owner, members and collaborators only. |
| [`reviewer-agent.yml`](.github/workflows/reviewer-agent.yml) | The agent itself, in `propose` mode. It answers Claude's review (`trusted-bots: claude[bot]`, at most 3 rounds) and people's comments, and fixes failing `ci`. It is the template (see step 3 of [Setup: GitHub](#setup-github) for who can start it) with this repository's toolchain. It uses `AsoSunag/ReviewerAgent@main`, so a PR that breaks the agent cannot break its own reviewer. |

Requirements:

- The secret `CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token`). All three Claude workflows use it.
- Allowed actions (*Settings → Actions → General*): actions created by GitHub, plus
  `anthropics/claude-code-action@*` and `oven-sh/setup-bun@*` (used inside claude-code-action).
  In a repository owned by someone else, add `AsoSunag/ReviewerAgent@*` too.

The flow on a PR: `ci` and the Claude review run. The agent proposes fixes for failing CI and for the
review's findings. A maintainer lands them with `/agent apply P<n>`. These commits are pushed with
`GITHUB_TOKEN`, so they start no new `ci` or review run. The next push by a person does, or use a GitHub App
token (see step 4 of [Setup: GitHub](#setup-github)).

## License

[MIT](LICENSE)
