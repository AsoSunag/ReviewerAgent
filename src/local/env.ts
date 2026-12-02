import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { config } from "../config.js";
import type { Platform } from "../event.js";
import { gitIn } from "../git.js";

const run = promisify(execFile);

export interface LocalRepo {
  /** Top level of the user's working copy. */
  root: string;
  platform: Platform;
  host: string;
  /** owner/repo (GitHub) or group/subgroup/project (GitLab). */
  path: string;
}

/** Parse https://host/path(.git), git@host:path(.git) and ssh://git@host[:port]/path(.git). */
export function parseRemote(url: string): { host: string; path: string } {
  const m =
    url.match(/^[a-z+]+:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?\/?$/i) ?? url.match(/^(?:[^@]+@)?([^:/]+):(.+?)(?:\.git)?\/?$/);
  if (!m) throw new Error(`Cannot parse remote URL "${url}"`);
  return { host: m[1]!.toLowerCase(), path: m[2]! };
}

export async function detectLocalRepo(cwd: string, platformHint?: Platform): Promise<LocalRepo> {
  let root: string;
  try {
    root = await gitIn(cwd, "rev-parse", "--show-toplevel");
  } catch {
    throw new Error("Not inside a git repository. Run this from your clone of the repository.");
  }
  const { host, path } = parseRemote(await gitIn(root, "remote", "get-url", "origin"));
  const platform = platformHint ?? (host.includes("github") ? "github" : "gitlab");
  return { root, platform, host, path };
}

async function cliToken(cmd: string, args: string[], hint: string): Promise<string> {
  try {
    const { stdout } = await run(cmd, args);
    const token = stdout.trim();
    if (token) return token;
  } catch {
    /* fall through */
  }
  throw new Error(hint);
}

/** Point the forge adapters and Git at the local repo, using the user's own credentials. */
export async function configureLocalEnv(repo: LocalRepo): Promise<void> {
  const env = process.env;
  if (repo.platform === "github") {
    env.GITHUB_REPOSITORY = repo.path;
    env.GITHUB_SERVER_URL = `https://${repo.host}`;
    env.GITHUB_API_URL ??= repo.host === "github.com" ? "https://api.github.com" : `https://${repo.host}/api/v3`;
    env.GITHUB_TOKEN ??=
      env.GH_TOKEN ??
      (await cliToken("gh", ["auth", "token", "--hostname", repo.host], "No GitHub token: run `gh auth login`, or set GITHUB_TOKEN."));
  } else {
    env.CI_SERVER_URL = `https://${repo.host}`;
    env.CI_PROJECT_PATH = repo.path;
    env.GITLAB_PROJECT_ID = repo.path;
    env.GITLAB_API_URL ??= `https://${repo.host}/api/v4`;
    env.GITLAB_TOKEN ??= await cliToken(
      "glab",
      ["config", "get", "token", "--host", repo.host],
      "No GitLab token: run `glab auth login`, or set GITLAB_TOKEN (scopes: api, write_repository).",
    );
  }

  // Comments go out under the user's account, so make the agent's ones recognisable.
  config.signature ||= "<sub>🤖 posted by reviewer-agent</sub>";
  // The user may have the PR branch checked out; the agent's worktree uses its own local branch names.
  config.localBranchPrefix = "reviewer-agent/local/";
  // Commits are made locally on behalf of the user: use their identity unless overridden.
  if (!process.env.AGENT_GIT_NAME) config.gitAuthorName = (await gitIn(repo.root, "config", "user.name").catch(() => "")) || config.gitAuthorName;
  if (!process.env.AGENT_GIT_EMAIL) config.gitAuthorEmail = (await gitIn(repo.root, "config", "user.email").catch(() => "")) || config.gitAuthorEmail;
}

/** Folder that holds the agent's worktrees and lock files for this repository (outside the repo). */
export function stateDir(repo: LocalRepo): string {
  const id = createHash("sha256").update(repo.root).digest("hex").slice(0, 8);
  return join(homedir(), ".reviewer-agent", `${basename(repo.root)}-${id}`);
}

/**
 * A separate git worktree for the agent, so it never touches the user's working copy.
 * Kept outside the repository so the project's tools (test runners, linters) do not pick it up.
 */
export async function ensureWorktree(repo: LocalRepo, prNumber: number): Promise<string> {
  const dir = join(stateDir(repo), `pr-${prNumber}`);
  await mkdir(stateDir(repo), { recursive: true });
  await gitIn(repo.root, "worktree", "prune");
  if (!existsSync(join(dir, ".git"))) await gitIn(repo.root, "worktree", "add", "--detach", dir, "HEAD");
  return dir;
}

export async function removeWorktree(repo: LocalRepo, prNumber: number): Promise<void> {
  const dir = join(stateDir(repo), `pr-${prNumber}`);
  if (existsSync(dir)) await gitIn(repo.root, "worktree", "remove", "--force", dir).catch(() => undefined);
  // Local branches the agent created for this worktree.
  const branches = await gitIn(repo.root, "branch", "--list", `${config.localBranchPrefix}*`, "--format=%(refname:short)").catch(() => "");
  for (const b of branches.split("\n").filter(Boolean)) await gitIn(repo.root, "branch", "-D", b).catch(() => undefined);
}

/** Keep `--write` output (.reviewer-agent/) out of `git status` without touching tracked files. */
export async function excludeOutputDir(repo: LocalRepo): Promise<void> {
  const common = await gitIn(repo.root, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const file = join(common, "info", "exclude");
  const current = existsSync(file) ? await readFile(file, "utf8") : "";
  if (!current.split(/\r?\n/).includes(".reviewer-agent/")) {
    await mkdir(join(common, "info"), { recursive: true });
    await appendFile(file, `${current.endsWith("\n") || !current ? "" : "\n"}.reviewer-agent/\n`);
  }
}
