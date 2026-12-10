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
  /** One or more proposals, in the order given, without duplicates. */
  proposalIds: string[];
  /** Text after the proposal ids (a reason for discard, instructions for revise). */
  rest: string;
}

/** `P1`, then more ids separated by spaces, commas and/or "and": `P1 P2`, `P1, P3`, `P1, P2 and P4`. */
const ID_LIST = String.raw`P\d+(?:(?:\s*,\s*|\s+)(?:and\s+)?P\d+)*`;

export function parseCommand(body: string): Command | undefined {
  const prefix = config.commandPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = body.match(new RegExp(`^\\s*${prefix}\\s+(apply|discard|revise)\\s+(${ID_LIST})\\b([\\s\\S]*)$`, "im"));
  if (!m) return undefined;
  const proposalIds = [...new Set(m[2]!.match(/P\d+/gi)!.map((id) => id.toUpperCase()))];
  return { action: m[1]!.toLowerCase() as CommandAction, proposalIds, rest: m[3]!.trim() };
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
 * A command may name several proposals. They are handled one by one in the order given, and a proposal
 * that fails (e.g. a conflict) does not stop the others: each is based on the PR branch, not on each other.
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
    const lines: string[] = [];
    for (const id of cmd.proposalIds) {
      let found = false;
      try {
        const p = findProposal(ctx, id);
        found = true;
        if (cmd.action === "apply") {
          const sha = await applyProposal(ctx, p, `approved by @${c.author}`);
          applied = true;
          lines.push(`Applied ${p.id} to \`${ctx.pr.sourceBranch}\` as \`${sha.slice(0, 8)}\`.`);
        } else {
          await discardProposal(ctx, p, `by @${c.author}${cmd.rest ? `: ${cmd.rest}` : ""}`);
          lines.push(`Discarded ${p.id}.`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        lines.push(
          `Could not ${cmd.action} ${id}: ${msg}` +
            // Only a proposal that exists and is open can be helped by a revision.
            (cmd.action === "apply" && found ? ` Comment \`${config.commandPrefix} revise ${id} rebase onto the latest branch\` to get an updated version.` : ""),
        );
      }
    }
    const reply = lines.length === 1 ? lines[0]! : lines.map((l) => `- ${l}`).join("\n");
    console.log(`[reviewer-agent] ${c.id}: ${reply}`);
    if (!ctx.dryRun) await ctx.forge.replyToComment(c.id, reply);
    handled.add(c.id);
  }
  return { handled, applied };
}
