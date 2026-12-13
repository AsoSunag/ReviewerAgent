import { config, MARKER_PREFIX } from "../config.js";

/** Add the configured visible signature, just before the hidden marker if there is one. */
export function sign(body: string): string {
  const sig = config.signature;
  if (!sig || body.includes(sig)) return body;
  const at = body.indexOf(MARKER_PREFIX);
  return at === -1 ? `${body}\n\n${sig}` : `${body.slice(0, at).trimEnd()}\n\n${sig}\n\n${body.slice(at)}`;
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
 * Any other lookup failure stops the run instead of trusting every author: a forged marker must not count
 * just because the lookup failed. Set AGENT_LOGIN to skip the lookup.
 */
export type AgentIdentity = { kind: "login"; logins: string[] } | { kind: "bot" };

export function isAgentAuthor(identity: AgentIdentity, user: { login: string; type?: string } | null | undefined): boolean {
  if (!user) return false;
  if (identity.kind === "login") return identity.logins.some((l) => l.toLowerCase() === user.login.toLowerCase());
  return user.type === "Bot" && !isTrustedBot({ login: user.login, type: user.type });
}

/** `botRoundSha`: head commit of the PR when the agent answers a trusted bot (counts bot review rounds). */
export function replyMarker(commentId: string, botRoundSha?: string): string {
  return `${MARKER_PREFIX}${botRoundSha ? ` bot-round=${botRoundSha}` : ""} reply-to=${commentId} -->`;
}

/** Head commits on which the agent already answered trusted-bot comments, one per bot review round. */
export function botRounds(bodies: string[]): Set<string> {
  const shas = new Set<string>();
  for (const body of bodies) {
    if (!isAgentBody(body)) continue;
    for (const m of body.matchAll(/bot-round=([0-9a-f]+)/g)) if (m[1]) shas.add(m[1]);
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
    for (const m of body.matchAll(/reply-to=(\S+) -->/g)) if (m[1]) ids.add(m[1]);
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
  const firstLines = body.trim().split(/\r?\n/).slice(0, 4);
  const more = body.trim().split(/\r?\n/).length > 4 ? "\n> …" : "";
  return `> **@${author}**: ` + firstLines.join("\n> ") + more;
}

/** The lookup of the token's own account failed (after request()'s retries): stop rather than trust every author. */
export function identityError(err: unknown): Error {
  return new Error(
    `Could not tell which account the token posts as (${err instanceof Error ? err.message : err}). ` +
      "Without it, anyone's pasted marker would count as the agent's. Set AGENT_LOGIN (action input agent-login) to skip the lookup.",
  );
}
