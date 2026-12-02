import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { config } from "../config.js";
import { gitIn } from "../git.js";
import { proposalBranch } from "../proposals.js";

/**
 * Bring a fix proposal into the user's local checkout so they can rework it by hand:
 * saves <out>/<id>.patch and, unless patchOnly, applies it to the working tree (staged, not committed).
 * Uses the local `origin` remote and the user's own git credentials. No API token needed.
 */
export async function writeProposalLocally(opts: {
  prNumber: number;
  proposalId: string;
  cwd: string;
  outDir: string;
  patchOnly: boolean;
  remote?: string;
}): Promise<number> {
  const id = opts.proposalId.toUpperCase();
  const branch = proposalBranch(opts.prNumber, id);
  const remote = opts.remote ?? "origin";
  const git = (...args: string[]) => gitIn(opts.cwd, ...args);

  try {
    await git("fetch", "--no-tags", remote, `refs/heads/${branch}`);
  } catch {
    console.error(`Could not fetch ${branch} from ${remote}. Was ${id} already applied or discarded?`);
    return 1;
  }
  const head = await git("rev-parse", "FETCH_HEAD");
  const current = await git("rev-parse", "--abbrev-ref", "HEAD");
  const base = await git("merge-base", "HEAD", head);
  const patch = await git("diff", "--binary", base, head);
  if (!patch) {
    console.log(`${id} adds nothing on top of your current branch (${current}).`);
    return 0;
  }

  const outDir = resolve(opts.cwd, opts.outDir);
  await mkdir(outDir, { recursive: true });
  const file = join(outDir, `${id}.patch`);
  await writeFile(file, patch + "\n");
  console.log(`Saved ${file}`);
  console.log(`  proposal ${id}: ${branch} @ ${head.slice(0, 8)}, diffed against ${base.slice(0, 8)} (merge-base with ${current})`);

  if (opts.patchOnly) return 0;
  if ((await git("status", "--porcelain", "--untracked-files=no")) !== "") {
    console.error("Your working tree has uncommitted changes; not applying. Commit or stash them, or apply the patch yourself:");
    console.error(`  git apply --3way "${file}"`);
    return 1;
  }
  try {
    await git("apply", "--3way", file);
  } catch (err: any) {
    console.error(`The patch did not apply cleanly onto ${current}:\n${err.stderr ?? err.message}`);
    console.error("Resolve the conflict markers, or reset with: git checkout -- . && git reset");
    return 1;
  }
  console.log(`Applied ${id} to ${current} as staged, uncommitted changes. Rework it, then commit.`);
  console.log(`When you are done, comment "${config.commandPrefix} discard ${id}" on the PR so the agent stops tracking the proposal.`);
  return 0;
}
