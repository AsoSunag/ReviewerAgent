import { createInterface, type Interface } from "node:readline/promises";
import { join } from "node:path";
import { config } from "../config.js";
import { createForge, log, runOnce, type RunResult } from "../run.js";
import type { Proposal } from "../proposals.js";
import { ensureWorktree, excludeOutputDir, removeWorktree, stateDir, type LocalRepo } from "./env.js";
import { withLock } from "./lock.js";
import { writeProposalLocally } from "./write.js";

export interface Session {
  repo: LocalRepo;
  prNumber: number;
  worktree: string;
  lockFile: string;
  dryRun: boolean;
}

export async function startSession(repo: LocalRepo, prNumber: number, dryRun: boolean): Promise<Session> {
  const worktree = await ensureWorktree(repo, prNumber);
  await excludeOutputDir(repo);
  config.workdir = worktree;
  return { repo, prNumber, worktree, lockFile: join(stateDir(repo), `pr-${prNumber}.lock`), dryRun };
}

/** One pass, serialised with any other reviewer-agent process working on the same PR. */
export function runLocked(s: Session): Promise<RunResult> {
  return withLock(s.lockFile, () =>
    runOnce({ platform: s.repo.platform, prNumber: s.prNumber, kind: "local", dryRun: s.dryRun, noCheckout: false }),
  );
}

export type Decision = "apply" | "discard" | "revise";

/**
 * A decision taken in the terminal is posted on the PR as the user's own command comment
 * (so there is an audit trail and CI or another watcher would handle it the same way),
 * then processed immediately.
 */
export async function decide(s: Session, action: Decision, proposalId: string, text = ""): Promise<RunResult> {
  const id = proposalId.toUpperCase();
  const command = `${config.commandPrefix} ${action} ${id}${text ? ` ${text}` : ""}`;
  if (s.dryRun) log(`[dry-run] would comment: ${command}`);
  else await createForge(s.repo.platform, s.prNumber).postComment(command, { asUser: true });
  log(`Posted "${command}" on #${s.prNumber}; processing it now.`);
  return runLocked(s);
}

const whyOf = (p: Proposal) => p.body.match(/\*\*Why:\*\* ([^\n]+)/)?.[1] ?? "";

/** Asks about each new proposal (or new revision) in the terminal while the watcher keeps polling. */
class Prompter {
  private rl: Interface;
  private asked = new Set<string>();
  private queue: Proposal[] = [];
  private busy = false;

  constructor(private readonly s: Session) {
    this.rl = createInterface({ input: process.stdin, output: process.stdout });
  }

  offer(proposals: Proposal[]) {
    for (const p of proposals) {
      const key = `${p.id}@${p.rev}`;
      if (p.status !== "open" || this.asked.has(key)) continue;
      this.asked.add(key);
      this.queue.push(p);
    }
    void this.drain();
  }

  private async drain() {
    if (this.busy) return;
    this.busy = true;
    try {
      for (let p = this.queue.shift(); p; p = this.queue.shift()) await this.ask(p);
    } finally {
      this.busy = false;
    }
  }

  private async ask(p: Proposal) {
    console.log(`\n── Proposal ${p.id} (revision ${p.rev}): ${p.title}`);
    if (whyOf(p)) console.log(`   Why: ${whyOf(p)}`);
    if (p.url) console.log(`   ${p.url}`);
    for (;;) {
      const answer = (await this.rl.question("   [a]pply  [d]iscard  [r]evise  [w]rite to disk  [l]ater > ")).trim().toLowerCase();
      try {
        switch (answer[0]) {
          case "a":
            await decide(this.s, "apply", p.id);
            return;
          case "d": {
            const reason = (await this.rl.question("   Reason (optional) > ")).trim();
            await decide(this.s, "discard", p.id, reason);
            return;
          }
          case "r": {
            const what = (await this.rl.question("   What should change? > ")).trim();
            if (!what) continue;
            await decide(this.s, "revise", p.id, what);
            return;
          }
          case "w":
            await writeProposalLocally({ prNumber: this.s.prNumber, proposalId: p.id, cwd: this.s.repo.root, outDir: ".reviewer-agent", patchOnly: false });
            continue; // still ask what to do with it on the PR
          case "l":
            console.log(`   Later: decide on the PR, or run \`reviewer-agent apply|discard|revise ${p.id}\`.`);
            return;
          default:
            continue;
        }
      } catch (err) {
        console.error(`   ${err instanceof Error ? err.message : err}`);
        return;
      }
    }
  }

  close() {
    this.rl.close();
  }
}

export interface WatchOptions {
  intervalSec: number;
  maxIntervalSec: number;
  prompt: boolean;
}

/** Poll the PR until it is merged or closed, handling CI, comments and proposals as they come. */
export async function watch(s: Session, opts: WatchOptions): Promise<number> {
  const prompter = opts.prompt && process.stdin.isTTY ? new Prompter(s) : undefined;
  log(
    `Watching #${s.prNumber} (mode ${config.mode}) from ${s.worktree}. ` +
      `${prompter ? "You will be asked about new proposals here. " : ""}Ctrl+C to stop; restarting later is safe.`,
  );
  let delay = opts.intervalSec;
  for (;;) {
    let result: RunResult | undefined;
    try {
      result = await runLocked(s);
    } catch (err) {
      log(`Error (will retry): ${err instanceof Error ? err.message : err}`);
    }
    if (result?.outcome === "closed") {
      prompter?.close();
      await removeWorktree(s.repo, s.prNumber);
      log(`#${s.prNumber} is ${result.prState}. Stopped watching and removed the worktree.`);
      return 0;
    }
    if (result) prompter?.offer(result.proposals);
    delay = result?.outcome === "acted" ? opts.intervalSec : Math.min(Math.round(delay * 1.5), opts.maxIntervalSec);
    await new Promise((r) => setTimeout(r, delay * 1000));
  }
}
