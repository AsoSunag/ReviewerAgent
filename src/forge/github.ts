import { config, MARKER_PREFIX } from "../config.js";
import { HttpError, request } from "./http.js";
import {
  summarizeCi,
  tail,
  type CiJob,
  type CiStatus,
  type CommentRef,
  type CommitInfo,
  type Forge,
  type PostedComment,
  type JobStatus,
  type PullRequestInfo,
  type ReviewComment,
} from "./types.js";
import { defang, isAgentBody, isAgentAuthor, answeredIds, replyMarker, quote, mentionMatches, sign, isTrustedBot, type AgentIdentity } from "./markers.js";

interface GhUser {
  login: string;
  type: string;
}
interface GhReviewComment {
  id: number;
  in_reply_to_id?: number;
  user: GhUser | null;
  body: string;
  created_at: string;
  html_url: string;
  path: string;
  line: number | null;
  original_line: number | null;
  diff_hunk: string;
  author_association: string;
}
interface GhIssueComment {
  id: number;
  user: GhUser | null;
  body: string;
  created_at: string;
  html_url: string;
  author_association: string;
}
interface GhReview {
  id: number;
  user: GhUser | null;
  body: string | null;
  state: string;
  submitted_at: string;
  html_url: string;
  author_association: string;
}

export class GitHubForge implements Forge {
  readonly name = "github" as const;
  private readonly api: string;
  private readonly repo: string;
  private readonly token: string;
  private headSha?: string;
  private reviewRoot = new Map<string, number>();
  /** Pending comment ids posted by trusted bots (their replies are marked as a bot review round). */
  private botComments = new Set<string>();
  private identity?: Promise<AgentIdentity>;

  constructor(private readonly prNumber: number) {
    this.api = process.env.GITHUB_API_URL ?? "https://api.github.com";
    const repo = process.env.GITHUB_REPOSITORY;
    const token = process.env.AGENT_GITHUB_TOKEN ?? process.env.GITHUB_TOKEN;
    if (!repo) throw new Error("GITHUB_REPOSITORY is not set");
    if (!token) throw new Error("GITHUB_TOKEN (or AGENT_GITHUB_TOKEN) is not set");
    this.repo = repo;
    this.token = token;
  }

  private headers(accept = "application/vnd.github+json"): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: accept,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "reviewer-agent",
    };
  }

  private async get<T>(path: string): Promise<T> {
    const res = await request(`${this.api}${path}`, { headers: this.headers() });
    return (await res.json()) as T;
  }

  private async post<T>(path: string, body: unknown, method = "POST"): Promise<T> {
    const res = await request(`${this.api}${path}`, {
      method,
      headers: { ...this.headers(), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return (await res.json()) as T;
  }

  private async paginate<T>(path: string, pick?: (page: any) => T[]): Promise<T[]> {
    const out: T[] = [];
    let url: string | null = `${this.api}${path}${path.includes("?") ? "&" : "?"}per_page=100`;
    while (url) {
      const res: Response = await request(url, { headers: this.headers() });
      const data: unknown = await res.json();
      out.push(...(pick ? pick(data) : (data as T[])));
      const next: RegExpMatchArray | null | undefined = res.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/);
      url = next?.[1] ?? null;
    }
    return out;
  }

  /** Resolve the PR(s) whose head is `sha` (used for workflow_run / check_suite events). */
  static async findPrForSha(sha: string): Promise<number | undefined> {
    const api = process.env.GITHUB_API_URL ?? "https://api.github.com";
    const token = process.env.AGENT_GITHUB_TOKEN ?? process.env.GITHUB_TOKEN;
    const res = await request(`${api}/repos/${process.env.GITHUB_REPOSITORY}/commits/${sha}/pulls`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "reviewer-agent" },
    });
    const prs = (await res.json()) as { number: number; state: string }[];
    return prs.find((p) => p.state === "open")?.number;
  }

  async getPullRequest(): Promise<PullRequestInfo> {
    const pr = await this.get<any>(`/repos/${this.repo}/pulls/${this.prNumber}`);
    this.headSha = pr.head.sha;
    return {
      number: pr.number,
      title: pr.title,
      body: pr.body ?? "",
      author: pr.user?.login ?? "unknown",
      sourceBranch: pr.head.ref,
      targetBranch: pr.base.ref,
      headSha: pr.head.sha,
      webUrl: pr.html_url,
      isFork: pr.head.repo?.full_name !== pr.base.repo.full_name,
      isDraft: !!pr.draft,
      state: pr.state,
    };
  }

  async getCiStatus(): Promise<CiStatus> {
    const sha = this.headSha ?? (await this.getPullRequest()).headSha;
    const jobs: CiJob[] = [];

    const runs = await this.paginate<any>(`/repos/${this.repo}/commits/${sha}/check-runs`, (p) => p.check_runs);
    for (const run of runs) {
      if (run.name === config.selfCheckName) continue;
      jobs.push({ id: `check:${run.id}`, name: run.name, status: mapCheck(run.status, run.conclusion), url: run.html_url });
    }

    const combined = await this.get<any>(`/repos/${this.repo}/commits/${sha}/status`);
    for (const s of combined.statuses ?? []) {
      if (s.context === config.selfCheckName) continue;
      const status: JobStatus = s.state === "success" ? "success" : s.state === "pending" ? "pending" : "failure";
      jobs.push({ id: `status:${s.id}`, name: s.context, status, url: s.target_url ?? undefined });
    }
    return summarizeCi(jobs, sha);
  }

  async getJobLog(jobId: string, tailLines: number): Promise<string> {
    const [kind, id] = jobId.split(":");
    if (kind === "status") {
      return "This is a commit status from an external CI system; its logs are not available through the GitHub API. Open the job URL from get_ci_status or reproduce the failure locally.";
    }
    if (kind !== "check" || !id) throw new Error(`Unknown job id ${jobId}`);
    try {
      // For GitHub Actions, the check run id is the workflow job id.
      const res = await request(`${this.api}/repos/${this.repo}/actions/jobs/${id}/logs`, { headers: this.headers() });
      return tail(await res.text(), tailLines);
    } catch (err) {
      if (!(err instanceof HttpError) || (err.status !== 404 && err.status !== 410)) throw err;
    }
    // Third-party check: fall back to the check run output.
    const run = await this.get<any>(`/repos/${this.repo}/check-runs/${id}`);
    const parts = [run.output?.title, run.output?.summary, run.output?.text].filter(Boolean);
    const annotations = run.output?.annotations_count
      ? await this.get<any[]>(`/repos/${this.repo}/check-runs/${id}/annotations`)
      : [];
    for (const a of annotations) parts.push(`${a.path}:${a.start_line} [${a.annotation_level}] ${a.message}`);
    return tail(parts.join("\n\n") || "No output available for this check.", tailLines);
  }

  /**
   * The account this token posts as, looked up once. See AgentIdentity. Any other failure fails the call
   * (and is retried on the next one): trusting every author's markers instead would let a forged one in.
   */
  private whoAmI(): Promise<AgentIdentity> {
    this.identity ??= (async (): Promise<AgentIdentity> => {
      if (config.agentLogins.length) return { kind: "login", logins: config.agentLogins };
      try {
        return { kind: "login", logins: [(await this.get<GhUser>("/user")).login] };
      } catch (err) {
        // GITHUB_TOKEN and App installation tokens answer 403 "Resource not accessible by integration". Other
        // 403s (rate limits) and 401s (bad token) must not be mistaken for one: they would drop a personal
        // token's own comments.
        if (err instanceof HttpError && err.status === 403 && /not accessible by integration/i.test(err.message)) {
          return { kind: "bot" };
        }
        this.identity = undefined;
        throw new Error(`Could not tell which account the token posts as (set AGENT_LOGIN to skip the lookup): ${err instanceof Error ? err.message : err}`);
      }
    })();
    return this.identity;
  }

  /** A comment the agent posted: its marker, from its own account. */
  private async ownComment(): Promise<(c: { user: GhUser | null; body: string | null }) => boolean> {
    const me = await this.whoAmI();
    return (c) => isAgentBody(c.body) && isAgentAuthor(me, c.user);
  }

  async listAgentComments(): Promise<PostedComment[]> {
    const own = await this.ownComment();
    const [rc, ic] = await Promise.all([
      this.paginate<GhReviewComment>(`/repos/${this.repo}/pulls/${this.prNumber}/comments`),
      this.paginate<GhIssueComment>(`/repos/${this.repo}/issues/${this.prNumber}/comments`),
    ]);
    return [
      ...rc.filter(own).map((c) => ({
        id: `rc:${c.id}`,
        body: `[inline on ${c.path}] ${c.body}`,
        createdAt: c.created_at,
        url: c.html_url,
      })),
      ...ic.filter(own).map((c) => ({
        id: `ic:${c.id}`,
        body: c.body,
        createdAt: c.created_at,
        url: c.html_url,
      })),
    ];
  }

  async listCommits(): Promise<CommitInfo[]> {
    const commits = await this.paginate<any>(`/repos/${this.repo}/pulls/${this.prNumber}/commits`);
    return commits.map((c) => ({ sha: c.sha, message: c.commit.message, date: c.commit.committer?.date ?? c.commit.author?.date, url: c.html_url }));
  }

  async listPendingComments(): Promise<ReviewComment[]> {
    const own = await this.ownComment();
    const [reviewComments, issueComments, reviews] = await Promise.all([
      this.paginate<GhReviewComment>(`/repos/${this.repo}/pulls/${this.prNumber}/comments`),
      this.paginate<GhIssueComment>(`/repos/${this.repo}/issues/${this.prNumber}/comments`),
      this.paginate<GhReview>(`/repos/${this.repo}/pulls/${this.prNumber}/reviews`),
    ]);
    const answered = answeredIds([...reviewComments, ...issueComments].filter(own).map((c) => c.body ?? ""));
    // Trusted bots do not know the mention text, so it is not required from them. Only the agent's own comments
    // are skipped: a marker pasted by someone else must not hide their comment.
    const isCandidate = (c: { user: GhUser | null; body: string | null; author_association: string }) =>
      !!c.body?.trim() &&
      !own(c) &&
      (isTrustedBot(c.user) ||
        (c.user?.type !== "Bot" && config.trustedAssociations.includes(c.author_association) && mentionMatches(c.body)));

    const pending: ReviewComment[] = [];

    const byRoot = new Map<number, GhReviewComment[]>();
    for (const c of reviewComments) {
      const root = c.in_reply_to_id ?? c.id;
      byRoot.set(root, [...(byRoot.get(root) ?? []), c]);
    }
    for (const [root, thread] of byRoot) {
      thread.sort((a, b) => a.created_at.localeCompare(b.created_at));
      thread.forEach((c, i) => {
        const id = `rc:${c.id}`;
        if (!isCandidate(c) || answered.has(id)) return;
        // Ignore if the agent already replied later in the same thread.
        if (thread.slice(i + 1).some(own)) return;
        this.reviewRoot.set(id, root);
        pending.push({
          id,
          kind: "inline",
          author: c.user?.login ?? "unknown",
          fromBot: isTrustedBot(c.user),
          body: c.body,
          createdAt: c.created_at,
          url: c.html_url,
          path: c.path,
          line: c.line ?? c.original_line ?? undefined,
          diffHunk: c.diff_hunk,
          thread: thread.slice(0, i).map((t) => ({ author: t.user?.login ?? "unknown", body: t.body })),
        });
      });
    }

    const sortedIssue = [...issueComments].sort((a, b) => a.created_at.localeCompare(b.created_at));
    sortedIssue.forEach((c, i) => {
      const id = `ic:${c.id}`;
      if (!isCandidate(c) || answered.has(id)) return;
      pending.push({
        id,
        kind: "conversation",
        author: c.user?.login ?? "unknown",
        fromBot: isTrustedBot(c.user),
        body: c.body,
        createdAt: c.created_at,
        url: c.html_url,
        thread: sortedIssue.slice(Math.max(0, i - 5), i).map((t) => ({ author: t.user?.login ?? "unknown", body: t.body })),
      });
    });

    for (const r of reviews) {
      const id = `rv:${r.id}`;
      if (!isCandidate(r) || answered.has(id)) continue;
      pending.push({
        id,
        kind: "review",
        author: r.user?.login ?? "unknown",
        fromBot: isTrustedBot(r.user),
        body: `[review: ${r.state}] ${r.body}`,
        createdAt: r.submitted_at,
        url: r.html_url,
        thread: [],
      });
    }

    for (const c of pending) if (c.fromBot) this.botComments.add(c.id);
    return pending.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async replyToComment(commentId: string, body: string): Promise<string> {
    const [kind, raw] = commentId.split(":");
    const botRound = this.botComments.has(commentId) ? this.headSha : undefined;
    const marked = sign(`${defang(body)}\n\n${replyMarker(commentId, botRound)}`);
    if (kind === "rc") {
      const root = this.reviewRoot.get(commentId) ?? Number(raw);
      const res = await this.post<{ html_url: string }>(
        `/repos/${this.repo}/pulls/${this.prNumber}/comments/${root}/replies`,
        { body: marked },
      );
      return res.html_url;
    }
    if (kind === "ic" || kind === "rv") {
      const original =
        kind === "ic"
          ? await this.get<GhIssueComment>(`/repos/${this.repo}/issues/comments/${raw}`)
          : await this.get<GhReview>(`/repos/${this.repo}/pulls/${this.prNumber}/reviews/${raw}`);
      const header = `${quote(original.body ?? "", original.user?.login ?? "unknown")}\n\n`;
      const res = await this.post<{ html_url: string }>(`/repos/${this.repo}/issues/${this.prNumber}/comments`, {
        body: header + marked,
      });
      return res.html_url;
    }
    throw new Error(`Unknown comment id ${commentId}`);
  }

  async postComment(body: string, opts?: { asUser?: boolean }): Promise<CommentRef> {
    const text = opts?.asUser ? body : sign(body.includes(MARKER_PREFIX) ? body : `${body}\n\n${MARKER_PREFIX} -->`);
    const res = await this.post<{ id: number; html_url: string }>(`/repos/${this.repo}/issues/${this.prNumber}/comments`, { body: text });
    return { id: `ic:${res.id}`, url: res.html_url };
  }

  async updateComment(commentId: string, body: string): Promise<void> {
    const [kind, id] = commentId.split(":");
    body = sign(body);
    if (kind === "ic") await this.post(`/repos/${this.repo}/issues/comments/${id}`, { body }, "PATCH");
    else if (kind === "rc") await this.post(`/repos/${this.repo}/pulls/comments/${id}`, { body }, "PATCH");
    else throw new Error(`Cannot update comment ${commentId}`);
  }
}

function mapCheck(status: string, conclusion: string | null): JobStatus {
  if (status !== "completed") return "pending";
  switch (conclusion) {
    case "success":
    case "neutral":
      return "success";
    case "skipped":
      return "skipped";
    case "cancelled":
    case "stale":
      return "cancelled";
    default:
      return "failure"; // failure, timed_out, action_required, startup_failure
  }
}
