import { config, MARKER_PREFIX } from "../config.js";
import { HttpError, request } from "./http.js";
import { answeredIds, defang, isAgentAuthor, isAgentBody, mentionMatches, replyMarker, sign, type AgentIdentity } from "./markers.js";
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

interface GlNote {
  id: number;
  body: string;
  system: boolean;
  author: { id: number; username: string };
  created_at: string;
  resolvable?: boolean;
  resolved?: boolean;
  position?: { new_path?: string; old_path?: string; new_line?: number | null; old_line?: number | null };
}
interface GlDiscussion {
  id: string;
  individual_note: boolean;
  notes: GlNote[];
}

export class GitLabForge implements Forge {
  readonly name = "gitlab" as const;
  private readonly api: string;
  private readonly project: string;
  private readonly token: string;
  private mr?: any;
  private accessCache = new Map<number, number>();
  private identity?: Promise<AgentIdentity>;

  constructor(private readonly mrIid: number) {
    this.api = process.env.CI_API_V4_URL ?? process.env.GITLAB_API_URL ?? "https://gitlab.com/api/v4";
    const project = process.env.CI_PROJECT_ID ?? process.env.GITLAB_PROJECT_ID;
    const token = process.env.AGENT_GITLAB_TOKEN ?? process.env.GITLAB_TOKEN;
    if (!project) throw new Error("CI_PROJECT_ID (or GITLAB_PROJECT_ID) is not set");
    if (!token) throw new Error("GITLAB_TOKEN (or AGENT_GITLAB_TOKEN) is not set");
    this.project = encodeURIComponent(project);
    this.token = token;
  }

  private headers(): Record<string, string> {
    return { "PRIVATE-TOKEN": this.token, "User-Agent": "reviewer-agent" };
  }

  private get base(): string {
    return `${this.api}/projects/${this.project}`;
  }

  private async get<T>(path: string): Promise<T> {
    const res = await request(`${this.base}${path}`, { headers: this.headers() });
    return (await res.json()) as T;
  }

  private async post<T>(path: string, body: unknown, method = "POST"): Promise<T> {
    const res = await request(`${this.base}${path}`, {
      method,
      headers: { ...this.headers(), "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return (await res.json()) as T;
  }

  private async paginate<T>(path: string): Promise<T[]> {
    const out: T[] = [];
    let page = "1";
    while (page) {
      const sep = path.includes("?") ? "&" : "?";
      const res = await request(`${this.base}${path}${sep}per_page=100&page=${page}`, { headers: this.headers() });
      out.push(...((await res.json()) as T[]));
      page = res.headers.get("x-next-page") ?? "";
    }
    return out;
  }

  private async loadMr(): Promise<any> {
    this.mr ??= await this.get<any>(`/merge_requests/${this.mrIid}`);
    return this.mr;
  }

  async getPullRequest(): Promise<PullRequestInfo> {
    const mr = await this.loadMr();
    return {
      number: mr.iid,
      title: mr.title,
      body: mr.description ?? "",
      author: mr.author?.username ?? "unknown",
      sourceBranch: mr.source_branch,
      targetBranch: mr.target_branch,
      headSha: mr.sha,
      webUrl: mr.web_url,
      isFork: mr.source_project_id !== mr.target_project_id,
      isDraft: !!(mr.draft ?? mr.work_in_progress),
      state: mr.state,
    };
  }

  async getCiStatus(): Promise<CiStatus> {
    const mr = await this.loadMr();
    let pipelineId: number | undefined = mr.head_pipeline?.id;
    let sha: string = mr.head_pipeline?.sha ?? mr.sha;
    if (!pipelineId) {
      const pipelines = await this.get<{ id: number; sha: string }[]>(`/merge_requests/${this.mrIid}/pipelines`);
      pipelineId = pipelines[0]?.id;
      sha = pipelines[0]?.sha ?? sha;
    }
    if (!pipelineId) return summarizeCi([], sha);

    const ownJobId = Number(process.env.CI_JOB_ID);
    const raw = await this.paginate<any>(`/pipelines/${pipelineId}/jobs`);
    const jobs: CiJob[] = raw
      .filter((j) => j.id !== ownJobId && j.name !== config.selfCheckName)
      .map((j) => ({
        id: String(j.id),
        name: `${j.stage}/${j.name}`,
        status: mapJob(j.status),
        url: j.web_url,
        allowFailure: !!j.allow_failure,
      }));
    return summarizeCi(jobs, sha);
  }

  async getJobLog(jobId: string, tailLines: number): Promise<string> {
    const res = await request(`${this.base}/jobs/${encodeURIComponent(jobId)}/trace`, { headers: this.headers() });
    return tail(await res.text(), tailLines);
  }

  private async accessLevel(userId: number): Promise<number> {
    const cached = this.accessCache.get(userId);
    if (cached !== undefined) return cached;
    let level = 0;
    try {
      level = (await this.get<{ access_level: number }>(`/members/all/${userId}`)).access_level;
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 404)) throw err;
    }
    this.accessCache.set(userId, level);
    return level;
  }

  private async discussions(): Promise<GlDiscussion[]> {
    return this.paginate<GlDiscussion>(`/merge_requests/${this.mrIid}/discussions`);
  }

  /**
   * The account this token posts as, looked up once. See AgentIdentity. A failure fails the call (and is
   * retried on the next one): trusting every author's markers instead would let a forged one in.
   */
  private whoAmI(): Promise<AgentIdentity> {
    this.identity ??= (async (): Promise<AgentIdentity> => {
      if (config.agentLogins.length) return { kind: "login", logins: config.agentLogins };
      try {
        const res = await request(`${this.api}/user`, { headers: this.headers() });
        return { kind: "login", logins: [((await res.json()) as { username: string }).username] };
      } catch (err) {
        this.identity = undefined;
        throw new Error(`Could not tell which account the token posts as (set AGENT_LOGIN to skip the lookup): ${err instanceof Error ? err.message : err}`);
      }
    })();
    return this.identity;
  }

  /** A note the agent posted: its marker, from its own account. */
  private async ownNote(): Promise<(n: GlNote) => boolean> {
    const me = await this.whoAmI();
    return (n) => isAgentBody(n.body) && isAgentAuthor(me, { login: n.author.username });
  }

  async listAgentComments(): Promise<PostedComment[]> {
    const mr = await this.loadMr();
    const own = await this.ownNote();
    return (await this.discussions())
      .flatMap((d) => d.notes.map((n) => ({ ...n, discussionId: d.id })))
      .filter(own)
      .map((n) => ({
        id: `note:${n.discussionId}:${n.id}`,
        body: n.position?.new_path ? `[inline on ${n.position.new_path}] ${n.body}` : n.body,
        createdAt: n.created_at,
        url: `${mr.web_url}#note_${n.id}`,
      }));
  }

  async listCommits(): Promise<CommitInfo[]> {
    const commits = await this.paginate<any>(`/merge_requests/${this.mrIid}/commits`);
    // GitLab returns newest first.
    return commits
      .map((c) => ({ sha: c.id, message: c.message, date: c.committed_date ?? c.created_at, url: c.web_url }))
      .reverse();
  }

  async listPendingComments(): Promise<ReviewComment[]> {
    const mr = await this.loadMr();
    const discussions = await this.discussions();
    const own = await this.ownNote();
    const answered = answeredIds(discussions.flatMap((d) => d.notes.filter(own).map((n) => n.body)));
    const pending: ReviewComment[] = [];

    for (const d of discussions) {
      const notes = d.notes.filter((n) => !n.system);
      for (const [i, n] of notes.entries()) {
        const id = `note:${d.id}:${n.id}`;
        if (!n.body?.trim() || own(n) || answered.has(id)) continue;
        if (n.resolvable && n.resolved) continue;
        if (!mentionMatches(n.body)) continue;
        if (notes.slice(i + 1).some(own)) continue;
        if ((await this.accessLevel(n.author.id)) < config.gitlabMinAccessLevel) continue;
        pending.push({
          id,
          kind: n.position ? "inline" : "conversation",
          author: n.author.username,
          body: n.body,
          createdAt: n.created_at,
          url: `${mr.web_url}#note_${n.id}`,
          path: n.position?.new_path ?? n.position?.old_path,
          line: n.position?.new_line ?? n.position?.old_line ?? undefined,
          thread: notes.slice(0, i).map((t) => ({ author: t.author.username, body: t.body })),
        });
      }
    }
    return pending.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async replyToComment(commentId: string, body: string): Promise<string> {
    const [kind, discussionId] = commentId.split(":");
    if (kind !== "note" || !discussionId) throw new Error(`Unknown comment id ${commentId}`);
    const note = await this.post<{ id: number }>(`/merge_requests/${this.mrIid}/discussions/${discussionId}/notes`, {
      body: sign(`${defang(body)}\n\n${replyMarker(commentId)}`),
    });
    return `${(await this.loadMr()).web_url}#note_${note.id}`;
  }

  async postComment(body: string, opts?: { asUser?: boolean }): Promise<CommentRef> {
    const text = opts?.asUser ? body : sign(body.includes(MARKER_PREFIX) ? body : `${body}\n\n${MARKER_PREFIX} -->`);
    const note = await this.post<{ id: number }>(`/merge_requests/${this.mrIid}/notes`, { body: text });
    return { id: `note::${note.id}`, url: `${(await this.loadMr()).web_url}#note_${note.id}` };
  }

  async updateComment(commentId: string, body: string): Promise<void> {
    const noteId = commentId.split(":").pop();
    if (!commentId.startsWith("note:") || !noteId) throw new Error(`Cannot update comment ${commentId}`);
    await this.post(`/merge_requests/${this.mrIid}/notes/${noteId}`, { body: sign(body) }, "PUT");
  }
}

function mapJob(status: string): JobStatus {
  switch (status) {
    case "success":
      return "success";
    case "failed":
      return "failure";
    case "canceled":
    case "canceling":
      return "cancelled";
    case "skipped":
    case "manual":
      return "skipped";
    default:
      return "pending"; // created, pending, running, preparing, waiting_for_resource, scheduled
  }
}
