import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { config } from "./config.js";
import type { Forge, PullRequestInfo } from "./forge/types.js";
import { ciMarker } from "./forge/markers.js";
import type { Git } from "./git.js";
import { buildAgentHistory } from "./history.js";

export const SERVER_NAME = "forge";

/** Mutable record of what the agent did during the run. */
export interface RunState {
  repliedTo: Set<string>;
  ciReported: boolean;
  pushedShas: string[];
}

interface ToolContext {
  forge: Forge;
  git: Git;
  pr: PullRequestInfo;
  /** sha + failed job ids the CI report refers to. */
  ciTarget?: { sha: string; failedJobIds: string[] };
  pendingCommentIds: Set<string>;
  autofixAllowed: boolean;
  dryRun: boolean;
  state: RunState;
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const fail = (t: string) => ({ content: [{ type: "text" as const, text: t }], isError: true });

async function guarded<T>(fn: () => Promise<T>) {
  try {
    return await fn();
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

export function buildForgeServer(ctx: ToolContext) {
  const { forge, git, pr, state } = ctx;

  const tools = [
    tool(
      "get_ci_status",
      "Current CI status of the pull request head commit: overall state and every job with its id, name, status and URL. Use the job id with get_job_log.",
      {},
      async () => guarded(async () => text(JSON.stringify(await forge.getCiStatus(), null, 2))),
      { annotations: { readOnlyHint: true } },
    ),

    tool(
      "get_job_log",
      "Return the tail of a CI job log (ANSI codes stripped). Increase tail_lines if the error is not visible.",
      {
        job_id: z.string().describe("Job id from get_ci_status"),
        tail_lines: z.number().int().min(20).max(5000).optional().describe(`Default ${config.defaultLogTail}`),
      },
      async ({ job_id, tail_lines }) =>
        guarded(async () => text(await forge.getJobLog(job_id, tail_lines ?? config.defaultLogTail))),
      { annotations: { readOnlyHint: true } },
    ),

    tool(
      "list_pending_comments",
      "Review comments from trusted reviewers that have not been answered yet, with file/line and the earlier messages of each thread.",
      {},
      async () => guarded(async () => text(JSON.stringify(await forge.listPendingComments(), null, 2))),
      { annotations: { readOnlyHint: true } },
    ),

    tool(
      "get_agent_history",
      "Everything you (the agent) did on this pull request in earlier runs, oldest first: your commits with their messages (what changed and why) and the comments you posted (CI analyses, replies). Use it to answer requests for a summary of what you fixed and why.",
      {},
      async () => guarded(async () => text(await buildAgentHistory(forge))),
      { annotations: { readOnlyHint: true } },
    ),

    tool(
      "reply_to_comment",
      "Post a reply to one review comment, in its thread. Call exactly once per pending comment, after any related code change has been pushed.",
      {
        comment_id: z.string().describe("Comment id from list_pending_comments"),
        body: z.string().min(1).describe("Markdown reply"),
      },
      async ({ comment_id, body }) =>
        guarded(async () => {
          if (state.repliedTo.has(comment_id)) return fail(`Already replied to ${comment_id} in this run.`);
          if (!ctx.pendingCommentIds.has(comment_id)) {
            return fail(`${comment_id} is not a pending comment. Use an id returned by list_pending_comments.`);
          }
          const url = ctx.dryRun ? `(dry-run) reply to ${comment_id}` : await forge.replyToComment(comment_id, body);
          if (ctx.dryRun) console.log(`\n--- [dry-run] reply to ${comment_id} ---\n${body}\n`);
          state.repliedTo.add(comment_id);
          return text(`Replied: ${url}`);
        }),
      { annotations: { openWorldHint: true } },
    ),

    tool(
      "report_ci_result",
      "Post the CI analysis on the pull request: per failing job, the root cause, whether it is caused by this PR, flaky, infrastructure or pre-existing, and what you did (fix commit sha) or recommend. Call once, at the end of CI handling.",
      { summary: z.string().min(1).describe("Markdown summary") },
      async ({ summary }) =>
        guarded(async () => {
          if (!ctx.ciTarget) return fail("There is no CI failure to report on in this run.");
          if (state.ciReported) return fail("CI result already reported in this run.");
          const body = `### CI analysis for \`${ctx.ciTarget.sha.slice(0, 8)}\`\n\n${summary}\n\n${ciMarker(ctx.ciTarget.sha, ctx.ciTarget.failedJobIds)}`;
          const url = ctx.dryRun ? "(dry-run)" : await forge.postComment(body);
          if (ctx.dryRun) console.log(`\n--- [dry-run] CI report ---\n${body}\n`);
          state.ciReported = true;
          return text(`Posted: ${url}`);
        }),
      { annotations: { openWorldHint: true } },
    ),

    tool(
      "push_changes",
      `Push the local commits to the pull request branch "${pr.sourceBranch}" (fast-forward only). Every new commit must contain the trailer line "Reviewer-Agent: true". Returns the pushed HEAD sha.`,
      {},
      async () =>
        guarded(async () => {
          if (!ctx.autofixAllowed) {
            return fail(`Pushing is disabled for this run (the agent already made ${config.maxAutofixCommits}+ commits on this PR). Explain in your replies what should change instead.`);
          }
          if (ctx.dryRun) {
            const log = await git.git("log", "--oneline", `origin/${pr.sourceBranch}..HEAD`);
            console.log(`\n--- [dry-run] would push ---\n${log}\n`);
            return text(`(dry-run) Would push:\n${log}`);
          }
          const sha = await git.push(pr.sourceBranch);
          state.pushedShas.push(sha);
          return text(`Pushed ${sha} to ${pr.sourceBranch}.`);
        }),
      { annotations: { destructiveHint: false, openWorldHint: true } },
    ),

    tool(
      "sync_with_remote",
      "Fetch the latest commits of the PR branch and rebase local commits onto them. Use when push_changes is rejected.",
      {},
      async () => guarded(async () => text(await git.syncWithRemote(pr.sourceBranch))),
    ),
  ];

  return createSdkMcpServer({ name: SERVER_NAME, version: "0.1.0", tools });
}

export const FORGE_TOOL_NAMES = [
  "get_ci_status",
  "get_job_log",
  "list_pending_comments",
  "get_agent_history",
  "reply_to_comment",
  "report_ci_result",
  "push_changes",
  "sync_with_remote",
].map((n) => `mcp__${SERVER_NAME}__${n}`);
