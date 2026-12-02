import { COMMIT_TRAILER, MARKER_PREFIX } from "./config.js";
import type { Forge } from "./forge/types.js";

const MAX_COMMENT_CHARS = 2000;

/**
 * Everything the agent has done on a PR, oldest first: its commits (which carry the
 * reason for each change) and the comments it posted (CI analyses and replies).
 */
export async function buildAgentHistory(forge: Forge): Promise<string> {
  const [commits, comments] = await Promise.all([forge.listCommits(), forge.listAgentComments()]);

  const entries = [
    ...commits
      .filter((c) => c.message.includes(COMMIT_TRAILER))
      .map((c) => ({
        date: c.date,
        text: `COMMIT ${c.sha.slice(0, 8)} (${c.date})${c.url ? ` ${c.url}` : ""}\n${c.message.replace(COMMIT_TRAILER, "").trim()}`,
      })),
    ...comments.map((c) => {
      const body = c.body
        .replace(new RegExp(`${MARKER_PREFIX}[^>]*-->`, "g"), "")
        .trim();
      const clipped = body.length > MAX_COMMENT_CHARS ? body.slice(0, MAX_COMMENT_CHARS) + " […]" : body;
      return { date: c.createdAt, text: `COMMENT (${c.createdAt})${c.url ? ` ${c.url}` : ""}\n${clipped}` };
    }),
  ].sort((a, b) => a.date.localeCompare(b.date));

  if (entries.length === 0) return "The agent has not committed or commented on this pull request yet.";
  return entries.map((e) => e.text).join("\n\n---\n\n");
}
