import { query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { claudeEnv, describeAuth, type ClaudeAuth } from "./auth.js";
import { config } from "./config.js";
import { decideScrub, type ScrubDecision } from "./sandbox.js";
import type { EventKind, Platform } from "./event.js";
import { GitHubForge } from "./forge/github.js";
import { GitLabForge } from "./forge/gitlab.js";
import { BOT_CAP_MARKER, botRounds, ciAlreadyHandled, ciMarker } from "./forge/markers.js";
import type { Forge, ReviewComment } from "./forge/types.js";
import { Git } from "./git.js";
import { buildAgentHistory } from "./history.js";
import { buildSystemPrompt, buildUserPrompt, SUMMARY_INSTRUCTIONS } from "./prompt.js";
import { buildForgeServer, forgeToolNames, SERVER_NAME, type RunState } from "./tools.js";
import { parseCommand, runCommands } from "./commands.js";
import { parseProposals, type Proposal } from "./proposals.js";

/** Secrets the agent's own shell must not see. The forge tools run in this process and keep them. */
const SECRET_ENV = [
  "GITHUB_TOKEN",
  "AGENT_GITHUB_TOKEN",
  "GH_TOKEN",
  "GITLAB_TOKEN",
  "AGENT_GITLAB_TOKEN",
  "CI_JOB_TOKEN",
  "ACTIONS_RUNTIME_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "GITLAB_RELAY_SECRET",
  "GITLAB_TRIGGER_TOKEN",
];

let loggedAuth: ClaudeAuth | undefined;
/** The sandbox probe starts bwrap: do it once per process, not on every poll in watch mode. */
let scrubDecision: ScrubDecision | undefined;

/** Environment for the Claude Code process: one Claude credential, no forge secrets. */
function agentEnv(): Record<string, string | undefined> {
  const firstCall = scrubDecision === undefined;
  const { env, auth, scrub } = claudeEnv(process.env, (e) => (scrubDecision ??= decideScrub(e)));
  if (auth !== loggedAuth) log(`Claude auth: ${describeAuth(auth)}.`);
  loggedAuth = auth;
  if (firstCall) {
    log(`Credential scrub for the agent's shell: ${scrub.on ? "on" : "off"} (${scrub.reason}).`);
    if (scrub.shellBlocked) {
      warn(
        "The agent's shell is blocked: Claude Code's sandbox cannot start here, and in CI it stays on to keep the Claude " +
          "credential hidden. The agent can answer but not build, test or commit. Install bubblewrap and socat, or set " +
          "AGENT_SCRUB_SUBPROCESS_ENV=0 to run the shell without the sandbox (its commands can then read the credential).",
      );
    }
  }
  for (const k of SECRET_ENV) delete env[k];
  return env;
}

export function createForge(platform: Platform, prNumber: number): Forge {
  return platform === "github" ? new GitHubForge(prNumber) : new GitLabForge(prNumber);
}

export function log(msg: string) {
  console.log(`[reviewer-agent] ${msg}`);
}

/** A warning: an annotation on GitHub Actions, a plain log line elsewhere (GitLab prints `::warning::` as is). */
function warn(msg: string) {
  if (process.env.GITHUB_ACTIONS === "true") console.log(`::warning::${msg}`);
  else log(`Warning: ${msg}`);
}

function logMessage(m: SDKMessage) {
  if (m.type !== "assistant") return;
  for (const block of m.message.content) {
    if (block.type === "text" && block.text.trim()) console.log(block.text.trim());
    if (block.type === "tool_use") {
      const input = JSON.stringify(block.input);
      console.log(`  → ${block.name} ${input.length > 200 ? input.slice(0, 200) + "…" : input}`);
    }
  }
}

export interface RunOptions {
  platform: Platform;
  prNumber: number;
  kind: EventKind;
  dryRun: boolean;
  noCheckout: boolean;
}

export interface RunResult {
  /** closed: PR merged/closed. idle: nothing to do. acted: something was handled. */
  outcome: "closed" | "idle" | "acted";
  exitCode: number;
  /** Proposals on the PR after the run (for local prompting). */
  proposals: Proposal[];
  prUrl?: string;
  prState?: string;
}

/** One pass over a PR: handle failing CI, reviewer decisions and pending comments. Safe to call repeatedly. */
export async function runOnce(o: RunOptions): Promise<RunResult> {
  const forge = createForge(o.platform, o.prNumber);
  const pr = await forge.getPullRequest();
  if (pr.state !== "open" && pr.state !== "opened") {
    log(`PR #${pr.number} is ${pr.state}.`);
    return { outcome: "closed", exitCode: 0, proposals: [], prUrl: pr.webUrl, prState: pr.state };
  }
  if (pr.isFork) {
    log("PR comes from a fork; the agent cannot push there and does not run on untrusted forks. Skipping.");
    return { outcome: "idle", exitCode: 0, proposals: [], prUrl: pr.webUrl };
  }

  const [ci, listed, agentComments] = await Promise.all([
    forge.getCiStatus(),
    forge.listPendingComments(),
    forge.listAgentComments(),
  ]);
  const agentBodies = agentComments.map((c) => c.body);

  // Loop guard: fix → push → bot reviews again → fix … Rounds are counted per head commit.
  let allPending = listed;
  const rounds = botRounds(agentBodies);
  const botPending = listed.filter((c) => c.fromBot);
  if (botPending.length && rounds.size >= config.maxBotRounds && !rounds.has(pr.headSha)) {
    allPending = listed.filter((c) => !c.fromBot);
    log(`Ignoring ${botPending.length} bot comment(s): ${rounds.size} bot review round(s) already handled (limit ${config.maxBotRounds}).`);
    if (!o.dryRun && !agentBodies.some((b) => b.includes(BOT_CAP_MARKER))) {
      await forge.postComment(
        `The reviewer agent has handled ${rounds.size} rounds of automated review on this pull request ` +
          `(limit \`AGENT_MAX_BOT_ROUNDS\` = ${config.maxBotRounds}). It now ignores new comments from ` +
          `${[...new Set(botPending.map((c) => `@${c.author}`))].join(", ")}; comments from people are still answered.\n\n${BOT_CAP_MARKER}`,
      );
    }
  }
  const proposals = parseProposals(agentComments);
  const failedJobIds = ci.jobs.filter((j) => j.status === "failure" && !j.allowFailure).map((j) => j.id);
  let ciNeedsAction = ci.state === "failure" && !ciAlreadyHandled(agentBodies, ci.sha, failedJobIds);

  // In propose mode, "apply" / "discard" commands are executed by code, never by the model.
  // Only people can approve: a bot comment is never a decision, whatever it says.
  const isDecision = (c: ReviewComment) => {
    const cmd = config.mode === "propose" && !c.fromBot ? parseCommand(c.body) : undefined;
    return !!cmd && cmd.action !== "revise";
  };
  const decisions = allPending.filter(isDecision);
  const comments = allPending.filter((c) => !isDecision(c));
  const idle = (): RunResult => ({ outcome: "idle", exitCode: 0, proposals, prUrl: pr.webUrl });

  if (!ciNeedsAction && comments.length === 0 && decisions.length === 0) {
    if (o.kind !== "local") log(`CI: ${ci.state}; nothing to do.`);
    return idle();
  }
  log(
    `#${pr.number} (${o.kind}, mode ${config.mode}${o.dryRun ? ", dry run" : ""}): CI ${ci.state} ` +
      `(${failedJobIds.length} failed${ci.state === "failure" && !ciNeedsAction ? ", already handled" : ""}), ` +
      `${comments.length} pending comment(s), ${decisions.length} proposal decision(s)`,
  );

  const git = new Git(o.platform);
  if (!o.noCheckout) await git.prepare(pr.sourceBranch, pr.targetBranch);

  if (decisions.length) {
    const { applied } = await runCommands({ forge, git, pr, proposals, dryRun: o.dryRun }, decisions);
    if (applied) {
      // The PR head moved; CI restarts on the new commit and the agent runs again when it finishes.
      ciNeedsAction = false;
      if (!o.noCheckout) await git.resetTo(pr.sourceBranch);
    }
    if (!ciNeedsAction && comments.length === 0) return { ...idle(), outcome: "acted" };
  }

  const agentCommits = await git.agentCommitCount(pr.targetBranch).catch(() => 0);
  const autofixAllowed = agentCommits < config.maxAutofixCommits;

  const state: RunState = { repliedTo: new Set(), answeredElsewhere: new Set(), ciReported: false, ciReportedElsewhere: false, pushedShas: [] };
  const forgeServer = buildForgeServer({
    mode: config.mode,
    forge,
    git,
    pr,
    proposals,
    ciTarget: ciNeedsAction ? { sha: ci.sha, failedJobIds } : undefined,
    pendingCommentIds: new Set(comments.map((c) => c.id)),
    autofixAllowed,
    dryRun: o.dryRun,
    state,
  });

  const env = agentEnv();

  const prompt = buildUserPrompt({
    mode: config.mode,
    event: { platform: o.platform, kind: o.kind, prNumber: o.prNumber },
    pr,
    ci,
    ciNeedsAction,
    comments,
    proposals,
    autofixAllowed,
    agentCommits,
  });

  let exitCode = 0;
  for await (const message of query({
    prompt,
    options: {
      cwd: config.workdir,
      model: config.model,
      effort: config.effort,
      maxTurns: config.maxTurns,
      maxBudgetUsd: config.maxBudgetUsd,
      systemPrompt: { type: "preset", preset: "claude_code", append: buildSystemPrompt(config.mode) },
      // Load the target repository's CLAUDE.md / project settings, not the runner's user settings.
      settingSources: ["project"],
      mcpServers: { [SERVER_NAME]: forgeServer },
      // Unattended: anything not explicitly allowed is denied instead of prompting.
      permissionMode: "dontAsk",
      allowedTools: ["Read", "Write", "Edit", "Glob", "Grep", "Bash", "TodoWrite", ...forgeToolNames(config.mode)],
      disallowedTools: [
        "WebFetch",
        "Bash(git push *)",
        "Bash(git remote *)",
        "Bash(git config *)",
        "Bash(git worktree *)",
        // Locally these CLIs are logged in as the user (they could merge, approve, …).
        "Bash(gh *)",
        "Bash(glab *)",
        "Bash(curl *)",
        "Bash(wget *)",
      ],
      env,
    },
  })) {
    logMessage(message);
    if (message.type === "result") {
      const cost = message.total_cost_usd.toFixed(2);
      if (message.subtype === "success") log(`Finished in ${message.num_turns} turns, $${cost}.`);
      else {
        log(`Run ended with ${message.subtype} after ${message.num_turns} turns, $${cost}: ${message.errors.join("; ")}`);
        exitCode = 1;
      }
    }
  }

  // Leave a trace so the same CI failure is not re-processed on the next trigger.
  if (ciNeedsAction && !state.ciReported && !state.ciReportedElsewhere && !o.dryRun) {
    await forge.postComment(
      `The reviewer agent could not finish analysing the CI failures on \`${ci.sha.slice(0, 8)}\`. A maintainer should take a look.\n\n${ciMarker(ci.sha, failedJobIds)}`,
    );
  }
  if (state.answeredElsewhere.size) {
    log(`Another run answered ${state.answeredElsewhere.size} of this run's comment(s) first: ${[...state.answeredElsewhere].join(", ")}`);
  }
  const unanswered = comments.filter((c) => !state.repliedTo.has(c.id) && !state.answeredElsewhere.has(c.id));
  if (unanswered.length) log(`Warning: ${unanswered.length} comment(s) left unanswered: ${unanswered.map((c) => c.id).join(", ")}`);
  if (!o.noCheckout) await git.resetTo(pr.sourceBranch).catch(() => undefined);

  return { outcome: "acted", exitCode, proposals, prUrl: pr.webUrl };
}

/** Print what the agent fixed on the PR and why. Read-only: no checkout, no tools, nothing posted. */
export async function printSummary(platform: Platform, prNumber: number): Promise<number> {
  const forge = createForge(platform, prNumber);
  const pr = await forge.getPullRequest();
  const history = await buildAgentHistory(forge);
  const prompt = `${SUMMARY_INSTRUCTIONS}

Pull request #${pr.number}: ${pr.title} (${pr.webUrl})

<agent_history>
${history}
</agent_history>`;

  let exitCode = 0;
  for await (const message of query({
    prompt,
    options: {
      model: config.model,
      effort: "medium",
      maxTurns: 2,
      settingSources: [],
      permissionMode: "dontAsk",
      allowedTools: [],
      // Bare names remove the tools from the model's context entirely.
      disallowedTools: ["Bash", "Read", "Write", "Edit", "Glob", "Grep", "WebFetch", "WebSearch", "Task", "Agent", "TodoWrite", "NotebookEdit"],
      env: agentEnv(),
    },
  })) {
    if (message.type !== "result") continue;
    if (message.subtype === "success") console.log(message.result);
    else {
      console.error(`Summary failed (${message.subtype}): ${message.errors.join("; ")}`);
      exitCode = 1;
    }
  }
  return exitCode;
}
