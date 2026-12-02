#!/usr/bin/env node
import { query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { config } from "./config.js";
import { parseCli, resolveEvent, type AgentEvent } from "./event.js";
import { GitHubForge } from "./forge/github.js";
import { GitLabForge } from "./forge/gitlab.js";
import { ciAlreadyHandled, ciMarker } from "./forge/markers.js";
import type { Forge } from "./forge/types.js";
import { Git } from "./git.js";
import { buildAgentHistory } from "./history.js";
import { buildUserPrompt, SUMMARY_INSTRUCTIONS, SYSTEM_PROMPT_APPEND } from "./prompt.js";
import { buildForgeServer, FORGE_TOOL_NAMES, SERVER_NAME, type RunState } from "./tools.js";

/** Secrets the agent's own shell must not see. The forge tools run in this process and keep them. */
const SECRET_ENV = [
  "GITHUB_TOKEN",
  "AGENT_GITHUB_TOKEN",
  "GITLAB_TOKEN",
  "AGENT_GITLAB_TOKEN",
  "CI_JOB_TOKEN",
  "ACTIONS_RUNTIME_TOKEN",
  "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
  "GITLAB_RELAY_SECRET",
  "GITLAB_TRIGGER_TOKEN",
];

function createForge(event: AgentEvent & { prNumber: number }): Forge {
  return event.platform === "github" ? new GitHubForge(event.prNumber) : new GitLabForge(event.prNumber);
}

function log(msg: string) {
  console.log(`[reviewer-agent] ${msg}`);
}

function logMessage(m: SDKMessage) {
  if (m.type === "assistant") {
    for (const block of m.message.content) {
      if (block.type === "text" && block.text.trim()) console.log(block.text.trim());
      if (block.type === "tool_use") {
        const input = JSON.stringify(block.input);
        console.log(`  → ${block.name} ${input.length > 200 ? input.slice(0, 200) + "…" : input}`);
      }
    }
  }
}

async function main(): Promise<number> {
  const cli = parseCli();
  const event = await resolveEvent(cli);
  if (event.skip || !event.prNumber) {
    log(`Nothing to do: ${event.skip ?? "no pull request"}`);
    return 0;
  }
  log(`${event.platform} ${event.kind} for #${event.prNumber}${cli.dryRun ? " (dry run)" : ""}`);

  const forge = createForge({ ...event, prNumber: event.prNumber });
  if (cli.summary) return printSummary(forge);
  const pr = await forge.getPullRequest();
  if (pr.state !== "open" && pr.state !== "opened") {
    log(`PR is ${pr.state}; skipping.`);
    return 0;
  }
  if (pr.isFork) {
    log("PR comes from a fork; the agent cannot push there and does not run on untrusted forks. Skipping.");
    return 0;
  }

  const [ci, comments, agentComments] = await Promise.all([
    forge.getCiStatus(),
    forge.listPendingComments(),
    forge.listAgentComments(),
  ]);
  const agentBodies = agentComments.map((c) => c.body);
  const failedJobIds = ci.jobs.filter((j) => j.status === "failure" && !j.allowFailure).map((j) => j.id);
  const ciNeedsAction = ci.state === "failure" && !ciAlreadyHandled(agentBodies, ci.sha, failedJobIds);

  log(`CI: ${ci.state} (${failedJobIds.length} failed)${ci.state === "failure" && !ciNeedsAction ? ", already handled" : ""}; pending comments: ${comments.length}`);
  if (!ciNeedsAction && comments.length === 0) {
    log("No failing CI to handle and no pending comments. Done.");
    return 0;
  }

  const git = new Git(event.platform);
  if (!cli.noCheckout) await git.prepare(pr.sourceBranch, pr.targetBranch);
  const agentCommits = await git.agentCommitCount(pr.targetBranch).catch(() => 0);
  const autofixAllowed = agentCommits < config.maxAutofixCommits;

  const state: RunState = { repliedTo: new Set(), ciReported: false, pushedShas: [] };
  const forgeServer = buildForgeServer({
    forge,
    git,
    pr,
    ciTarget: ciNeedsAction ? { sha: ci.sha, failedJobIds } : undefined,
    pendingCommentIds: new Set(comments.map((c) => c.id)),
    autofixAllowed,
    dryRun: cli.dryRun,
    state,
  });

  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of SECRET_ENV) delete env[k];

  const prompt = buildUserPrompt({ event, pr, ci, ciNeedsAction, comments, autofixAllowed, agentCommits });

  let exitCode = 0;
  for await (const message of query({
    prompt,
    options: {
      cwd: config.workdir,
      model: config.model,
      effort: config.effort,
      maxTurns: config.maxTurns,
      maxBudgetUsd: config.maxBudgetUsd,
      systemPrompt: { type: "preset", preset: "claude_code", append: SYSTEM_PROMPT_APPEND },
      // Load the target repository's CLAUDE.md / project settings, not the runner's user settings.
      settingSources: ["project"],
      mcpServers: { [SERVER_NAME]: forgeServer },
      // Unattended: anything not explicitly allowed is denied instead of prompting.
      permissionMode: "dontAsk",
      allowedTools: ["Read", "Write", "Edit", "Glob", "Grep", "Bash", "TodoWrite", ...FORGE_TOOL_NAMES],
      disallowedTools: [
        "WebFetch",
        "Bash(git push *)",
        "Bash(git remote *)",
        "Bash(git config *)",
        "Bash(curl *)",
        "Bash(wget *)",
      ],
      env,
    },
  })) {
    logMessage(message);
    if (message.type === "result") {
      const turns = message.num_turns;
      const cost = message.total_cost_usd.toFixed(2);
      if (message.subtype === "success") {
        log(`Finished in ${turns} turns, $${cost}.`);
      } else {
        log(`Run ended with ${message.subtype} after ${turns} turns, $${cost}: ${message.errors.join("; ")}`);
        exitCode = 1;
      }
    }
  }

  // Leave a trace so the same CI failure is not re-processed on the next trigger.
  if (ciNeedsAction && !state.ciReported && !cli.dryRun) {
    await forge.postComment(
      `The reviewer agent could not finish analysing the CI failures on \`${ci.sha.slice(0, 8)}\`. A maintainer should take a look.\n\n${ciMarker(ci.sha, failedJobIds)}`,
    );
  }
  const unanswered = comments.filter((c) => !state.repliedTo.has(c.id));
  if (unanswered.length) log(`Warning: ${unanswered.length} comment(s) left unanswered: ${unanswered.map((c) => c.id).join(", ")}`);

  return exitCode;
}

/** `--summary`: print what the agent fixed on the PR and why. Read-only: no checkout, no tools, nothing posted. */
async function printSummary(forge: Forge): Promise<number> {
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

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
