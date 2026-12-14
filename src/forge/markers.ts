import { config, MARKER_PREFIX } from "../config.js";

/** Add the configured visible signature, just before the hidden marker if there is one. */
export function sign(body: string): string {
  const sig = config.signature;
  if (!sig || body.includes(sig)) return body;
  const at = body.indexOf(MARKER_PREFIX);
  return at === -1 ? `${body}\n\n${sig}` : `${body.slice(0, at).trimEnd()}\n\n${sig}\n\n${body.slice(at)}`;
}

/**
 * Text the agent did not write itself (a quoted comment, the model's reply, a reviewer's discard reason) goes
 * into comments posted from the agent's account, where a marker would pass the author check. Escape the
 * marker's `<` so it shows as text and no longer reads as one.
 */
export function defang(text: string): string {
  return text.replaceAll(MARKER_PREFIX, `&lt;${MARKER_PREFIX.slice(1)}`);
}

export function isAgentBody(body: string | null | undefined): boolean {
  return !!body && body.includes(MARKER_PREFIX);
}

/**
 * Who the agent posts as. The marker alone proves nothing: anyone who can comment can paste it, and a forged
 * reply marker would hide a real comment from the agent, a forged proposal marker would change its proposals.
 * - login: the token's own account, or the accounts in AGENT_LOGIN.
 * - bot: a GitHub Actions or App token, which cannot look itself up. Its comments come from a bot account,
 *   so any bot counts except the reviewer bots the agent answers. People can no longer forge a marker.
 * Any other lookup failure fails the run: request() has already retried it, and trusting every author instead
 * would let a forged marker in.
 */
export type AgentIdentity = { kind: "login"; logins: string[] } | { kind: "bot" };

export function isAgentAuthor(identity: AgentIdentity, user: { login: string; type?: string } | null | undefined): boolean {
  if (!user) return false;
  if (identity.kind === "login") return identity.logins.some((l) => l.toLowerCase() === user.login.toLowerCase());
  return user.type === "Bot" && !isTrustedBot({ login: user.login, type: user.type });
}

/** Real markers only: the prefix's own `<`, so an escaped copy (see defang) does not match. */
const PREFIX_RE = MARKER_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const BOT_ROUND_RE = new RegExp(`${PREFIX_RE} bot-round=([0-9a-f]+)`, "g");
const REPLY_TO_RE = new RegExp(`${PREFIX_RE}(?: bot-round=[0-9a-f]+)? reply-to=(\\S+) -->`, "g");

/** `botRoundSha`: head commit of the PR when the agent answers a trusted bot (counts bot review rounds). */
export function replyMarker(commentId: string, botRoundSha?: string): string {
  return `${MARKER_PREFIX}${botRoundSha ? ` bot-round=${botRoundSha}` : ""} reply-to=${commentId} -->`;
}

/** Head commits on which the agent already answered trusted-bot comments, one per bot review round. */
export function botRounds(bodies: string[]): Set<string> {
  const shas = new Set<string>();
  for (const body of bodies) {
    if (!isAgentBody(body)) continue;
    for (const m of body.matchAll(BOT_ROUND_RE)) if (m[1]) shas.add(m[1]);
  }
  return shas;
}

export const BOT_CAP_MARKER = `${MARKER_PREFIX} bot-rounds-exhausted -->`;

export function isTrustedBot(user: { login: string; type: string } | null | undefined): boolean {
  return !!user && user.type === "Bot" && config.trustedBots.includes(user.login.toLowerCase());
}

export function ciMarker(sha: string, failedJobs: string[]): string {
  return `${MARKER_PREFIX} ci-handled sha=${sha} jobs=${[...failedJobs].sort().join(",")} -->`;
}

/** Ids of comments the agent has already replied to, read from its markers. */
export function answeredIds(bodies: string[]): Set<string> {
  const ids = new Set<string>();
  for (const body of bodies) {
    if (!isAgentBody(body)) continue;
    for (const m of body.matchAll(REPLY_TO_RE)) if (m[1]) ids.add(m[1]);
  }
  return ids;
}

/** Whether the agent already reported on this exact set of failed jobs for this commit. */
export function ciAlreadyHandled(bodies: string[], sha: string, failedJobs: string[]): boolean {
  const marker = ciMarker(sha, failedJobs);
  return bodies.some((b) => b.includes(marker));
}

/** Comments the agent should look at: all of them, or only those mentioning it / starting with a command. */
export function mentionMatches(body: string): boolean {
  if (!config.mentionTrigger) return true;
  const lower = body.toLowerCase();
  return lower.includes(config.mentionTrigger.toLowerCase()) || lower.trimStart().startsWith(config.commandPrefix.toLowerCase());
}

export function quote(body: string, author: string): string {
  const firstLines = defang(body).trim().split(/\r?\n/).slice(0, 4);
  const more = body.trim().split(/\r?\n/).length > 4 ? "\n> …" : "";
  return `> **@${author}**: ` + firstLines.join("\n> ") + more;
}

/**
 * What another run of the agent has handled since this run read the pull request. Two runs can overlap
 * (a CI-completed run in another concurrency group, local mode next to CI, a missing concurrency group),
 * and each answers the comments it saw at its start: without this check the second one posts the same
 * answer again, minutes later, with a new proposal for the same finding.
 * `mine`: the comment ids this run already answered itself.
 */
export function handledElsewhere(
  bodies: string[],
  run: { commentIds: Iterable<string>; mine: Set<string>; ci?: { sha: string; failedJobIds: string[]; reported: boolean } },
): { commentIds: Set<string>; ci: boolean } {
  const answered = answeredIds(bodies);
  const commentIds = new Set([...run.commentIds].filter((id) => answered.has(id) && !run.mine.has(id)));
  const ci = !!run.ci && !run.ci.reported && ciAlreadyHandled(bodies, run.ci.sha, run.ci.failedJobIds);
  return { commentIds, ci };
}

/**
 * Whether a new proposal would only repeat another run's work: another run handled something this run came
 * for, and nothing is left that is this run's own. A comment or CI failure this run answered itself is its
 * own (its fix may still be on the way), and so is one nobody has answered yet.
 */
export function nothingLeftForThisRun(
  run: { commentIds: Iterable<string>; mine: Set<string>; ci: boolean; ciReported: boolean },
  done: { commentIds: Set<string>; ci: boolean },
): boolean {
  if (!done.commentIds.size && !done.ci) return false;
  if (run.mine.size || run.ciReported || (run.ci && !done.ci)) return false;
  return [...run.commentIds].every((id) => done.commentIds.has(id));
}
