import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { config, COMMIT_TRAILER } from "./config.js";
import type { Platform } from "./event.js";

const run = promisify(execFile);

export async function gitIn(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, { cwd, maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

/**
 * Git operations that need credentials. The token is passed per command through
 * `http.extraHeader` and never written to .git/config, so the agent's own shell
 * commands cannot read it from the repository.
 */
export class Git {
  private readonly url: string;
  private readonly authHeader: string;

  constructor(
    platform: Platform,
    private readonly cwd = config.workdir,
  ) {
    if (platform === "github") {
      const server = process.env.GITHUB_SERVER_URL ?? "https://github.com";
      const token = process.env.AGENT_GITHUB_TOKEN ?? process.env.GITHUB_TOKEN ?? "";
      this.url = `${server}/${process.env.GITHUB_REPOSITORY}.git`;
      this.authHeader = basic("x-access-token", token);
    } else {
      const server = process.env.CI_SERVER_URL ?? "https://gitlab.com";
      const token = process.env.AGENT_GITLAB_TOKEN ?? process.env.GITLAB_TOKEN ?? "";
      this.url = `${server}/${process.env.CI_PROJECT_PATH}.git`;
      this.authHeader = basic("oauth2", token);
    }
  }

  git(...args: string[]): Promise<string> {
    return gitIn(this.cwd, ...args);
  }

  private authed(...args: string[]): Promise<string> {
    return this.git("-c", `http.extraHeader=Authorization: ${this.authHeader}`, ...args);
  }

  /** Fetch a remote branch into origin/<branch>. Returns its sha, or undefined if it does not exist. */
  async fetchBranch(branch: string): Promise<string | undefined> {
    const exists = await this.authed("ls-remote", "--heads", this.url, `refs/heads/${branch}`);
    if (!exists) return undefined;
    await this.authed("fetch", "--no-tags", this.url, `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
    return this.git("rev-parse", `origin/${branch}`);
  }

  /** Check out the PR source branch at its latest remote commit. */
  async prepare(sourceBranch: string, targetBranch: string): Promise<void> {
    await this.git("config", "user.name", config.gitAuthorName);
    await this.git("config", "user.email", config.gitAuthorEmail);
    for (const b of new Set([sourceBranch, targetBranch])) await this.fetchBranch(b);
    await this.resetTo(sourceBranch);
  }

  /** Force the local branch to match origin/<branch>, discarding local changes. */
  async resetTo(branch: string): Promise<void> {
    await this.git("checkout", "-f", "-B", `${config.localBranchPrefix}${branch}`, `origin/${branch}`);
    await this.git("clean", "-fd");
  }

  /** Name of the remote branch the current local branch stands for. */
  async currentBranch(): Promise<string> {
    const local = await this.git("rev-parse", "--abbrev-ref", "HEAD");
    const prefix = config.localBranchPrefix;
    return prefix && local.startsWith(prefix) ? local.slice(prefix.length) : local;
  }

  async isClean(): Promise<boolean> {
    return (await this.git("status", "--porcelain")) === "";
  }

  /** Commits the agent already made on this PR (loop guard). */
  async agentCommitCount(targetBranch: string): Promise<number> {
    const out = await this.git("log", `origin/${targetBranch}..HEAD`, `--grep=${COMMIT_TRAILER}`, "--fixed-strings", "--format=%H");
    return out ? out.split("\n").length : 0;
  }

  /** Throw unless the tree is clean and every commit in `range` carries the agent trailer. */
  async assertAgentCommits(range: string): Promise<string[]> {
    const dirty = await this.git("status", "--porcelain");
    if (dirty) throw new Error(`Working tree has uncommitted changes; commit or discard them first:\n${dirty}`);
    const shas = (await this.git("rev-list", range)).split("\n").filter(Boolean);
    if (shas.length === 0) throw new Error("No new commits. Commit your changes first.");
    for (const sha of shas) {
      const msg = await this.git("log", "-1", "--format=%B", sha);
      if (!msg.includes(COMMIT_TRAILER)) {
        throw new Error(`Commit ${sha.slice(0, 8)} is missing the "${COMMIT_TRAILER}" trailer. Amend it (git commit --amend) and retry.`);
      }
    }
    return shas;
  }

  /** Push local HEAD to a remote branch (fast-forward only) and refresh origin/<branch>. */
  async pushHead(branch: string): Promise<string> {
    try {
      await this.authed("push", this.url, `HEAD:refs/heads/${branch}`);
    } catch (err: any) {
      throw new Error(`Push to ${branch} rejected (the branch may have moved). Rebase onto the latest remote and retry.\n${err.stderr ?? err.message}`);
    }
    await this.fetchBranch(branch);
    return this.git("rev-parse", "HEAD");
  }

  async deleteBranch(branch: string): Promise<void> {
    await this.authed("push", this.url, "--delete", `refs/heads/${branch}`);
  }

  /** autofix mode: push the agent's commits to the PR branch. */
  async push(sourceBranch: string): Promise<string> {
    await this.assertAgentCommits(`origin/${sourceBranch}..HEAD`);
    return this.pushHead(sourceBranch);
  }

  /** Bring the branch up to date with the remote. */
  async syncWithRemote(branch: string): Promise<string> {
    await this.fetchBranch(branch);
    await this.git("rebase", `origin/${branch}`);
    return this.git("log", "--oneline", "-5");
  }

  async diff(base: string, head: string): Promise<{ stat: string; patch: string }> {
    const [stat, patch] = await Promise.all([this.git("diff", "--stat", base, head), this.git("diff", base, head)]);
    return { stat, patch };
  }

  /**
   * Land a proposal branch on the PR branch: fast-forward when the PR branch has not moved
   * since the proposal was made, cherry-pick its commits otherwise. Returns the new PR head.
   */
  async landProposal(sourceBranch: string, proposalBranch: string, base: string): Promise<string> {
    await this.fetchBranch(sourceBranch);
    if (!(await this.fetchBranch(proposalBranch))) throw new Error(`Branch ${proposalBranch} no longer exists.`);
    await this.resetTo(sourceBranch);
    const prHead = await this.git("rev-parse", "HEAD");
    if (prHead === base) {
      await this.git("merge", "--ff-only", `origin/${proposalBranch}`);
    } else {
      try {
        await this.git("cherry-pick", `${base}..origin/${proposalBranch}`);
      } catch {
        await this.git("cherry-pick", "--abort").catch(() => undefined);
        await this.resetTo(sourceBranch);
        throw new Error("It conflicts with commits pushed to the branch since it was proposed.");
      }
    }
    return this.pushHead(sourceBranch);
  }
}

function basic(user: string, token: string): string {
  return `Basic ${Buffer.from(`${user}:${token}`).toString("base64")}`;
}
