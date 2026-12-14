import { config, MARKER_PREFIX } from "./config.js";
import type { PostedComment } from "./forge/types.js";
import { defang } from "./forge/markers.js";

export type ProposalStatus = "open" | "applied" | "discarded";

export interface Proposal {
  id: string; // P1, P2, …
  title: string;
  branch: string;
  /** PR head the proposal was built on. */
  base: string;
  head: string;
  status: ProposalStatus;
  rev: number;
  commentId: string;
  url?: string;
  /** Current body of the proposal comment. */
  body: string;
}

const MARKER_RE = new RegExp(
  `${MARKER_PREFIX} proposal id=(P\\d+) branch=(\\S+) base=([0-9a-f]+) head=([0-9a-f]+) status=(open|applied|discarded) rev=(\\d+) -->`,
  "g",
);

/**
 * The agent's own marker is always the last one in the comment. Comments posted before text was defanged can
 * also hold a marker copied from the patch or the reviewer's text, so earlier matches are ignored.
 */
function lastMarker(body: string): RegExpExecArray | undefined {
  return [...body.matchAll(MARKER_RE)].at(-1);
}
const TITLE_RE = /^### Proposed fix P\d+: (.+)$/m;
const STATUS_LINE_RE = /^\*\*Status:\*\*.*$/m;
const MAX_PATCH_CHARS = 40_000;

export function proposalBranch(prNumber: number, id: string): string {
  return `reviewer-agent/pr-${prNumber}/${id}`;
}

export function parseProposals(comments: PostedComment[]): Proposal[] {
  const out: Proposal[] = [];
  for (const c of comments) {
    const m = lastMarker(c.body);
    if (!m) continue;
    out.push({
      id: m[1]!,
      branch: m[2]!,
      base: m[3]!,
      head: m[4]!,
      status: m[5] as ProposalStatus,
      rev: Number(m[6]),
      title: c.body.match(TITLE_RE)?.[1]?.trim() ?? m[1]!,
      commentId: c.id,
      url: c.url,
      body: c.body,
    });
  }
  return out;
}

export function nextProposalId(proposals: Proposal[]): string {
  const max = Math.max(0, ...proposals.map((p) => Number(p.id.slice(1))));
  return `P${max + 1}`;
}

function marker(p: Proposal): string {
  return `${MARKER_PREFIX} proposal id=${p.id} branch=${p.branch} base=${p.base} head=${p.head} status=${p.status} rev=${p.rev} -->`;
}

export function renderProposal(
  p: Proposal,
  details: { trigger: string; why: string; stat: string; patch: string; prNumber: number; prWord: string },
): string {
  // Only the marker added below may read as one: the rest comes from the model and the diff.
  const raw =
    details.patch.length > MAX_PATCH_CHARS
      ? `${details.patch.slice(0, MAX_PATCH_CHARS)}\n… diff truncated, fetch the branch to see all of it …`
      : details.patch;
  const patch = defang(raw);
  const cmd = config.commandPrefix;
  return `### Proposed fix ${p.id}: ${defang(p.title)}
**Status:** open, revision ${p.rev}, branch \`${p.branch}\`, based on \`${p.base.slice(0, 8)}\`

**Trigger:** ${defang(details.trigger)}

**Why:** ${defang(details.why)}

\`\`\`
${defang(details.stat)}
\`\`\`

<details><summary>Diff</summary>

\`\`\`diff
${patch}
\`\`\`
</details>

**Your decision.** Reply on this ${details.prWord} with one of:
- \`${cmd} apply ${p.id}\`: commit it to the ${details.prWord} branch
- \`${cmd} discard ${p.id}\`: drop it
- \`${cmd} revise ${p.id} <what to change>\`: I rework it and update this comment

Apply or discard several proposals in one comment: \`${cmd} apply P1 P2 P4\`.

To rework it yourself, run this from your local checkout of the ${details.prWord} branch:
\`reviewer-agent --pr ${details.prNumber} --proposal ${p.id} --write\`
It applies the change without committing it and saves \`${p.id}.patch\`. You can also fetch it with \`git fetch origin ${p.branch}\`.

${marker(p)}`;
}

/** Body of the proposal comment once it is closed (applied or discarded): new status, no action list. */
export function closedBody(p: Proposal, status: "applied" | "discarded", note: string): string {
  const m = lastMarker(p.body);
  const body = m ? `${p.body.slice(0, m.index)}${marker({ ...p, status })}${p.body.slice(m.index + m[0].length)}` : p.body;
  return body
    .replace(/\*\*Your decision\.\*\*[\s\S]*?(?=<!-- reviewer-agent proposal[^\n]*-->\s*$)/, "")
    .replace(STATUS_LINE_RE, () => `**Status:** ${status}: ${defang(note)}`);
}
