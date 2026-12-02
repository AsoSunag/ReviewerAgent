import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { config, COMMIT_TRAILER } from "./config.js";
import type { Platform } from "./event.js";

const run = promisify(execFile);

/**
 * Git operations that need credentials. The token is passed per command through
 * `http.extraHeader` and never written to .git/config, so the agent's own shell
 * commands cannot read it from the repository.
 */
export class Git {
  private readonly url: string;
  private readonly authHeader: string;

  constructor(
    private readonly platform: Platform,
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

  async git(...args: string[]): Promise<string> {
    const { stdout } = await run("git", args, { cwd: this.cwd, maxBuffer: 64 * 1024 * 1024 });
    return stdout.trim();
  }

  private authed(...args: string[]): Promise<string> {
    return this.git("-c", `http.extraHeader=Authorization: ${this.authHeader}`, ...args);
  }

  /** Check out the PR source branch at its latest remote commit. */
  async prepare(sourceBranch: string, targetBranch: string): Promise<void> {
    await this.git("config", "user.name", config.gitAuthorName);
    await this.git("config", "user.email", config.gitAuthorEmail);
    for (const b of new Set([sourceBranch, targetBranch])) {
      await this.authed("fetch", "--no-tags", this.url, `+refs/heads/${b}:refs/remotes/origin/${b}`);
    }
    await this.git("checkout", "-B", sourceBranch, `origin/${sourceBranch}`);
  }

  /** Commits the agent already pushed to this PR (loop guard). */
  async agentCommitCount(targetBranch: string): Promise<number> {
    const out = await this.git("log", `origin/${targetBranch}..HEAD`, `--grep=${COMMIT_TRAILER}`, "--fixed-strings", "--format=%H");
    return out ? out.split("\n").length : 0;
  }

  async push(sourceBranch: string): Promise<string> {
    const dirty = await this.git("status", "--porcelain");
    if (dirty) throw new Error(`Working tree has uncommitted changes; commit or discard them first:\n${dirty}`);

    const pending = await this.git("rev-list", `origin/${sourceBranch}..HEAD`);
    if (!pending) throw new Error("No new commits to push.");
    for (const sha of pending.split("\n")) {
      const msg = await this.git("log", "-1", "--format=%B", sha);
      if (!msg.includes(COMMIT_TRAILER)) {
        throw new Error(
          `Commit ${sha.slice(0, 8)} is missing the "${COMMIT_TRAILER}" trailer. Amend it (git commit --amend) and retry.`,
        );
      }
    }

    try {
      await this.authed("push", this.url, `HEAD:refs/heads/${sourceBranch}`);
    } catch (err: any) {
      throw new Error(
        `Push rejected (someone may have pushed to the branch meanwhile). Rebase onto the latest remote and retry.\n${err.stderr ?? err.message}`,
      );
    }
    await this.authed("fetch", "--no-tags", this.url, `+refs/heads/${sourceBranch}:refs/remotes/origin/${sourceBranch}`);
    return this.git("rev-parse", "HEAD");
  }

  /** Bring the branch up to date with the remote (used by the agent through a tool). */
  async syncWithRemote(sourceBranch: string): Promise<string> {
    await this.authed("fetch", "--no-tags", this.url, `+refs/heads/${sourceBranch}:refs/remotes/origin/${sourceBranch}`);
    await this.git("rebase", `origin/${sourceBranch}`);
    return this.git("log", "--oneline", "-5");
  }
}

function basic(user: string, token: string): string {
  return `Basic ${Buffer.from(`${user}:${token}`).toString("base64")}`;
}
