import { spawn } from "node:child_process";
import { request } from "../forge/http.js";
import { gitIn } from "../git.js";
import type { LocalRepo } from "./env.js";

interface Api {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
}

function api(repo: LocalRepo): Api {
  const gh = repo.platform === "github";
  const base = gh ? process.env.GITHUB_API_URL! : process.env.GITLAB_API_URL!;
  const headers: Record<string, string> = gh
    ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "reviewer-agent" }
    : { "PRIVATE-TOKEN": process.env.GITLAB_TOKEN!, "User-Agent": "reviewer-agent" };
  return {
    async get<T>(path: string) {
      return (await (await request(`${base}${path}`, { headers })).json()) as T;
    },
    async post<T>(path: string, body: unknown) {
      const res = await request(`${base}${path}`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return (await res.json()) as T;
    },
  };
}

const project = (repo: LocalRepo) => (repo.platform === "github" ? `/repos/${repo.path}` : `/projects/${encodeURIComponent(repo.path)}`);

export async function currentBranch(repo: LocalRepo): Promise<string> {
  const b = await gitIn(repo.root, "rev-parse", "--abbrev-ref", "HEAD");
  if (b === "HEAD") throw new Error("You are on a detached HEAD. Check out the branch you want to open a PR for.");
  return b;
}

/** Open PR/MR number for a branch, if any. */
export async function findPr(repo: LocalRepo, branch: string): Promise<{ number: number; url: string } | undefined> {
  const a = api(repo);
  if (repo.platform === "github") {
    const owner = repo.path.split("/")[0];
    const prs = await a.get<{ number: number; html_url: string }[]>(
      `${project(repo)}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`,
    );
    return prs[0] && { number: prs[0].number, url: prs[0].html_url };
  }
  const mrs = await a.get<{ iid: number; web_url: string }[]>(
    `${project(repo)}/merge_requests?state=opened&source_branch=${encodeURIComponent(branch)}`,
  );
  return mrs[0] && { number: mrs[0].iid, url: mrs[0].web_url };
}

function pushInteractive(cwd: string, branch: string): Promise<void> {
  // Inherit stdio so the user's credential helper / SSH agent can prompt if needed.
  return new Promise((resolve, reject) => {
    const p = spawn("git", ["push", "-u", "origin", `HEAD:refs/heads/${branch}`], { cwd, stdio: "inherit" });
    p.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`git push exited with ${code}`))));
    p.on("error", reject);
  });
}

export interface OpenPrOptions {
  title?: string;
  body?: string;
  base?: string;
  draft: boolean;
}

/** Push the current branch and open a PR/MR for it, or return the one that is already open. */
export async function openOrFindPr(repo: LocalRepo, opts: OpenPrOptions): Promise<{ number: number; url: string; created: boolean }> {
  const a = api(repo);
  const branch = await currentBranch(repo);
  const info = await a.get<{ default_branch: string }>(project(repo));
  const base = opts.base ?? info.default_branch;
  if (branch === base) throw new Error(`You are on ${base}. Create a feature branch first.`);

  await pushInteractive(repo.root, branch);

  const existing = await findPr(repo, branch);
  if (existing) return { ...existing, created: false };

  await gitIn(repo.root, "fetch", "--no-tags", "origin", base).catch(() => undefined);
  const subjects = (await gitIn(repo.root, "log", "--reverse", "--format=%s", `origin/${base}..HEAD`).catch(() => ""))
    .split("\n")
    .filter(Boolean);
  const title = opts.title ?? (subjects.length === 1 ? subjects[0]! : branch.replace(/[-_/]+/g, " "));
  const body = opts.body ?? (subjects.length ? subjects.map((s) => `- ${s}`).join("\n") : "");

  if (repo.platform === "github") {
    const pr = await a.post<{ number: number; html_url: string }>(`${project(repo)}/pulls`, {
      title,
      body,
      head: branch,
      base,
      draft: opts.draft,
    });
    return { number: pr.number, url: pr.html_url, created: true };
  }
  const mr = await a.post<{ iid: number; web_url: string }>(`${project(repo)}/merge_requests`, {
    source_branch: branch,
    target_branch: base,
    title: opts.draft ? `Draft: ${title}` : title,
    description: body,
  });
  return { number: mr.iid, url: mr.web_url, created: true };
}
