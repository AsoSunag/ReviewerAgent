import { config } from "./config.js";
import type { Forge, PullRequestInfo, ReviewComment } from "./forge/types.js";
import type { Git } from "./git.js";
import { closedBody, type Proposal } from "./proposals.js";

export interface ProposalContext {
  forge: Forge;
  git: Git;
  pr: PullRequestInfo;
  /** All proposals on the PR; mutated in place as they change. */
  proposals: Proposal[];
  dryRun: boolean;
}

export type CommandAction = "apply" | "discard" | "revise";

export interface Command {
  action: CommandAction;
  proposalId: string;
  /** Text after the proposal id (instructions for revise). */
  rest: string;
}

export function parseCommand(body: string): Command | undefined {
  const prefix = config.commandPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = body.match(new RegExp(`^\\s*${prefix}\\s+(apply|discard|revise)\\s+(P\\d+)\\b([\\s\\S]*)$`, "im"));
  if (!m) return undefined;
  return { action: m[1]!.toLowerCase() as CommandAction, proposalId: m[2]!.toUpperCase(), rest: m[3]!.trim() };
}

export function findProposal(ctx: ProposalContext, id: string): Proposal {
  const p = ctx.proposals.find((x) => x.id === id.toUpperCase());
  if (!p) throw new Error(`There is no proposal ${id} on this pull request.`);
  if (p.status !== "open") throw new Error(`Proposal ${p.id} is already ${p.status}.`);
  return p;
}

export async function discardProposal(ctx: ProposalContext, p: Proposal, note: string): Promise<void> {
  if (ctx.dryRun) {
    console.log(`[dry-run] would discard ${p.id} (${note})`);
    return;
  }
  await ctx.git.deleteBranch(p.branch).catch(() => undefined); // already gone is fine
  const body = closedBody(p, "discarded", note);
  await ctx.forge.updateComment(p.commentId, body);
  Object.assign(p, { status: "discarded", body });
}

export async function applyProposal(ctx: ProposalContext, p: Proposal, note: string): Promise<string> {
  if (ctx.dryRun) {
    console.log(`[dry-run] would apply ${p.id} onto ${ctx.pr.sourceBranch}`);
    return "(dry-run)";
  }
  const sha = await ctx.git.landProposal(ctx.pr.sourceBranch, p.branch, p.base);
  await ctx.git.deleteBranch(p.branch).catch(() => undefined);
  const body = closedBody(p, "applied", `as \`${sha.slice(0, 8)}\` (${note})`);
  await ctx.forge.updateComment(p.commentId, body);
  Object.assign(p, { status: "applied", body });
  return sha;
}

/**
 * Execute `apply` and `discard` commands without involving the model: approval is a human decision.
 * Returns the ids of the comments handled and whether anything landed on the PR branch.
 */
export async function runCommands(
  ctx: ProposalContext,
  comments: ReviewComment[],
): Promise<{ handled: Set<string>; applied: boolean }> {
  const handled = new Set<string>();
  let applied = false;

  for (const c of comments) {
    const cmd = parseCommand(c.body);
    if (!cmd || cmd.action === "revise") continue;
    let reply: string;
    try {
      const p = findProposal(ctx, cmd.proposalId);
      if (cmd.action === "apply") {
        const sha = await applyProposal(ctx, p, `approved by @${c.author}`);
        applied = true;
        reply = `Applied ${p.id} to \`${ctx.pr.sourceBranch}\` as \`${sha.slice(0, 8)}\`.`;
      } else {
        await discardProposal(ctx, p, `by @${c.author}${cmd.rest ? `: ${cmd.rest}` : ""}`);
        reply = `Discarded ${p.id}.`;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      reply = `Could not ${cmd.action} ${cmd.proposalId}: ${msg}` +
        (cmd.action === "apply" ? `\nComment \`${config.commandPrefix} revise ${cmd.proposalId} rebase onto the latest branch\` to get an updated version.` : "");
    }
    console.log(`[reviewer-agent] ${c.id}: ${reply}`);
    if (!ctx.dryRun) await ctx.forge.replyToComment(c.id, reply);
    handled.add(c.id);
  }
  return { handled, applied };
}
