import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { config, type AgentMode } from "./config.js";
import type { Forge, PullRequestInfo } from "./forge/types.js";
import { ciMarker, defang, handledElsewhere, nothingLeftForThisRun } from "./forge/markers.js";
import type { Git } from "./git.js";
import { buildAgentHistory } from "./history.js";
import { discardProposal, findProposal, type ProposalContext } from "./commands.js";
import { nextProposalId, parseProposals, proposalBranch, renderProposal, type Proposal } from "./proposals.js";

export const SERVER_NAME = "forge";

/** Mutable record of what the agent did during the run. */
export interface RunState {
  repliedTo: Set<string>;
  /** Pending comments that another run answered while this one was working. */
  answeredElsewhere: Set<string>;
  ciReported: boolean;
  /** Another run reported this run's CI failure first. Not this run's own report: it must not open the propose_fix gate. */
  ciReportedElsewhere: boolean;
  pushedShas: string[];
}

interface ToolContext {
  mode: AgentMode;
  forge: Forge;
  git: Git;
  pr: PullRequestInfo;
  proposals: Proposal[];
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

/** Tool answer when another run of the agent got there first. */
const ELSEWHERE =
  "Another run of the reviewer agent has handled this while you were working, so posting it now would repeat that answer. " +
  "Post nothing about it: no reply, no proposal, no report. Go on with what is left, or end the run if nothing is.";

const COMMON_TOOLS = ["get_ci_status", "get_job_log", "list_pending_comments", "get_agent_history", "reply_to_comment", "report_ci_result"];
const MODE_TOOLS: Record<AgentMode, string[]> = {
  autofix: ["push_changes", "sync_with_remote"],
  propose: ["list_proposals", "propose_fix", "checkout_proposal", "discard_proposal"],
};

export function forgeToolNames(mode: AgentMode): string[] {
  return [...COMMON_TOOLS, ...MODE_TOOLS[mode]].map((n) => `mcp__${SERVER_NAME}__${n}`);
}

export function buildForgeServer(ctx: ToolContext) {
  const { forge, git, pr, state } = ctx;
  const prWord = forge.name === "gitlab" ? "merge request" : "pull request";
  const proposalCtx: ProposalContext = { forge, git, pr, proposals: ctx.proposals, dryRun: ctx.dryRun };

  /**
   * Re-read the agent's comments just before posting. Another run may have answered this run's comments,
   * reported its CI failure or published proposals since this run read the pull request; the proposal list
   * is refreshed in place so a new proposal gets the next free id instead of one another run already took.
   */
  async function refresh() {
    if (ctx.dryRun) return { commentIds: new Set<string>(), ci: false };
    const posted = await forge.listAgentComments();
    ctx.proposals.splice(0, ctx.proposals.length, ...parseProposals(posted));
    const done = handledElsewhere(
      posted.map((c) => c.body),
      {
        commentIds: ctx.pendingCommentIds,
        mine: state.repliedTo,
        ci: ctx.ciTarget && { ...ctx.ciTarget, reported: state.ciReported },
      },
    );
    for (const id of done.commentIds) state.answeredElsewhere.add(id);
    if (done.ci) state.ciReportedElsewhere = true;
    return done;
  }

  const common = [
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
      async () =>
        guarded(async () => {
          // Only the comments this run handles (not proposal decisions, not bot comments past the round limit).
          const pending = (await forge.listPendingComments()).filter((c) => ctx.pendingCommentIds.has(c.id));
          return text(JSON.stringify(pending, null, 2));
        }),
      { annotations: { readOnlyHint: true } },
    ),

    tool(
      "get_agent_history",
      "Everything you (the agent) did on this pull request in earlier runs, oldest first: your commits with their messages (what changed and why) and the comments you posted (CI analyses, proposals, replies). Use it to answer requests for a summary of what you fixed and why.",
      {},
      async () => guarded(async () => text(await buildAgentHistory(forge))),
      { annotations: { readOnlyHint: true } },
    ),

    tool(
      "reply_to_comment",
      "Post a reply to one review comment, in its thread. Call exactly once per pending comment, after the related fix has been pushed or proposed.",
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
          if ((await refresh()).commentIds.has(comment_id)) return fail(`${comment_id}: ${ELSEWHERE}`);
          const url = ctx.dryRun ? `(dry-run) reply to ${comment_id}` : await forge.replyToComment(comment_id, body);
          if (ctx.dryRun) console.log(`\n--- [dry-run] reply to ${comment_id} ---\n${body}\n`);
          state.repliedTo.add(comment_id);
          return text(`Replied: ${url}`);
        }),
      { annotations: { openWorldHint: true } },
    ),

    tool(
      "report_ci_result",
      "Post the CI analysis: per failing job, the root cause, whether it is caused by this PR, flaky, infrastructure or pre-existing, and what you did (commit sha or proposal id) or recommend. Call once, at the end of CI handling.",
      { summary: z.string().min(1).describe("Markdown summary") },
      async ({ summary }) =>
        guarded(async () => {
          if (!ctx.ciTarget) return fail("There is no CI failure to report on in this run.");
          if (state.ciReported) return fail("CI result already reported in this run.");
          if (state.ciReportedElsewhere) return fail(`The CI failure on ${ctx.ciTarget.sha.slice(0, 8)}: ${ELSEWHERE}`);
          if ((await refresh()).ci) {
            state.ciReportedElsewhere = true;
            return fail(`The CI failure on ${ctx.ciTarget.sha.slice(0, 8)}: ${ELSEWHERE}`);
          }
          const body = `### CI analysis for \`${ctx.ciTarget.sha.slice(0, 8)}\`\n\n${defang(summary)}\n\n${ciMarker(ctx.ciTarget.sha, ctx.ciTarget.failedJobIds)}`;
          const url = ctx.dryRun ? "(dry-run)" : (await forge.postComment(body)).url;
          if (ctx.dryRun) console.log(`\n--- [dry-run] CI report ---\n${body}\n`);
          state.ciReported = true;
          return text(`Posted: ${url}`);
        }),
      { annotations: { openWorldHint: true } },
    ),
  ];

  const autofix = [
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

  const propose = [
    tool(
      "list_proposals",
      "All fix proposals on this pull request with their id, title, status (open / applied / discarded), revision and branch.",
      {},
      async () =>
        guarded(async () => {
          await refresh();
          return text(JSON.stringify(ctx.proposals.map(({ body: _body, ...p }) => p), null, 2));
        }),
      { annotations: { readOnlyHint: true } },
    ),

    tool(
      "propose_fix",
      `Publish your local commits as a fix proposal for a human to approve. They are pushed to a separate branch, never to "${pr.sourceBranch}", and a proposal comment with the diff is posted.
- New proposal: commit on "${pr.sourceBranch}", then call without proposal_id.
- Revision: call checkout_proposal first, commit on the proposal branch, then call with proposal_id.
Every commit must contain the trailer "Reviewer-Agent: true". Afterwards the working tree is reset to "${pr.sourceBranch}", so each proposal is independent.`,
      {
        title: z.string().min(1).max(120).describe("Short imperative title, e.g. 'Handle empty input in parseConfig'"),
        trigger: z.string().min(1).describe("What prompted it: CI job and error, or reviewer comment (author + gist)"),
        why: z.string().min(1).describe("Root cause and why this fix is right; for a revision, also what changed since the previous revision"),
        proposal_id: z.string().optional().describe("Set to revise an existing open proposal (e.g. P2)"),
      },
      async ({ title, trigger, why, proposal_id }) =>
        guarded(async () => {
          const current = await git.currentBranch();
          let p: Proposal;
          let isNew: boolean;
          let note = "";

          // Everything this run came for may have been answered by another run in the meantime.
          const done = await refresh();
          const run = { commentIds: ctx.pendingCommentIds, mine: state.repliedTo, ci: !!ctx.ciTarget, ciReported: state.ciReported };
          if (!proposal_id && nothingLeftForThisRun(run, done)) return fail(ELSEWHERE);
          if (done.commentIds.size) {
            note = ` Another run already answered ${[...done.commentIds].join(", ")}: post nothing more about those.`;
          }

          if (proposal_id) {
            const existing = findProposal(proposalCtx, proposal_id);
            if (current !== existing.branch) return fail(`Call checkout_proposal ${existing.id} before revising it.`);
            await git.assertAgentCommits(`origin/${existing.branch}..HEAD`);
            p = existing;
            isNew = false;
          } else {
            const open = ctx.proposals.filter((x) => x.status === "open").length;
            if (open >= config.maxOpenProposals) {
              return fail(`There are already ${open} open proposals (limit ${config.maxOpenProposals}). Revise one of them or wait for reviewers.`);
            }
            if (current !== pr.sourceBranch) return fail(`Commit new fixes on ${pr.sourceBranch} (currently on ${current}).`);
            await git.assertAgentCommits(`origin/${pr.sourceBranch}..HEAD`);
            // A run that published the next id a moment ago may not be listed yet, and a run that failed after
            // its push leaves a branch with no comment: take the next id whose branch is free, never push over one.
            let id = nextProposalId(ctx.proposals);
            for (let tries = 0; !ctx.dryRun && (await git.fetchBranch(proposalBranch(pr.number, id))); tries++) {
              if (tries >= 5) return fail(`Branches up to ${proposalBranch(pr.number, id)} already exist. Call list_proposals before trying again.`);
              id = `P${Number(id.slice(1)) + 1}`;
            }
            p = {
              id,
              title,
              branch: proposalBranch(pr.number, id),
              base: await git.git("rev-parse", `origin/${pr.sourceBranch}`),
              head: "",
              status: "open",
              rev: 0,
              commentId: "",
              body: "",
            };
            isNew = true;
          }

          let head: string;
          try {
            head = ctx.dryRun ? await git.git("rev-parse", "HEAD") : await git.pushHead(p.branch);
          } catch (err) {
            // The free-branch check above is check-then-push: another run can create the same branch in between.
            // The plain push refuses to overwrite it; send the model back for a fresh id instead of a rebase.
            // pushHead can also throw after its own push succeeded (the follow-up fetch): then the branch is ours.
            const remote = isNew ? await git.fetchBranch(p.branch) : undefined;
            if (!remote) throw err;
            if (remote !== (await git.git("rev-parse", "HEAD"))) {
              return fail(`Another run created ${p.branch} while this proposal was being prepared. Call propose_fix again to take the next free id.`);
            }
            head = remote;
          }
          const { stat, patch } = await git.diff(p.base, head);
          const next: Proposal = { ...p, title, head, rev: p.rev + 1 };
          const body = renderProposal(next, { trigger, why, stat, patch, prNumber: pr.number, prWord });

          let url: string | undefined;
          if (ctx.dryRun) {
            console.log(`\n--- [dry-run] proposal ${next.id} ---\n${body}\n`);
          } else if (isNew) {
            const ref = await forge.postComment(body);
            next.commentId = ref.id;
            url = ref.url;
          } else {
            await forge.updateComment(p.commentId, body);
            url = p.url;
          }
          next.body = body;
          if (isNew) ctx.proposals.push(next);
          else Object.assign(p, next);

          await git.resetTo(pr.sourceBranch);
          return text(`${isNew ? "Proposed" : "Updated"} ${next.id} (revision ${next.rev}) on branch ${next.branch}${url ? `: ${url}` : ""}. Working tree is back on ${pr.sourceBranch}.${note}`);
        }),
      { annotations: { openWorldHint: true } },
    ),

    tool(
      "checkout_proposal",
      "Check out an open proposal's branch so you can revise it. Commit your changes there, then call propose_fix with its proposal_id.",
      { proposal_id: z.string() },
      async ({ proposal_id }) =>
        guarded(async () => {
          const p = findProposal(proposalCtx, proposal_id);
          if (!(await git.isClean())) return fail("Working tree has uncommitted changes; commit or discard them first.");
          if (!(await git.fetchBranch(p.branch))) return fail(`Branch ${p.branch} no longer exists.`);
          await git.resetTo(p.branch);
          return text(`On ${p.branch} (based on ${p.base.slice(0, 8)}). Diff vs base: git diff ${p.base.slice(0, 8)} HEAD`);
        }),
    ),

    tool(
      "discard_proposal",
      "Discard an open proposal (deletes its branch, marks the comment as discarded). Use only when a reviewer asks for it, or when you replace it with a better proposal.",
      { proposal_id: z.string(), reason: z.string().min(1) },
      async ({ proposal_id, reason }) =>
        guarded(async () => {
          const p = findProposal(proposalCtx, proposal_id);
          await discardProposal(proposalCtx, p, reason);
          return text(`Discarded ${p.id}.`);
        }),
    ),
  ];

  const tools = [...common, ...(ctx.mode === "autofix" ? autofix : propose)];
  return createSdkMcpServer({ name: SERVER_NAME, version: "0.2.0", tools });
}
