export type JobStatus = "pending" | "success" | "failure" | "skipped" | "cancelled";
export type CiState = "none" | "pending" | "success" | "failure";

export interface CiJob {
  /** Opaque id understood by Forge.getJobLog. */
  id: string;
  name: string;
  status: JobStatus;
  url?: string;
  /** Failure tolerated by the pipeline (GitLab allow_failure). */
  allowFailure?: boolean;
}

export interface CiStatus {
  state: CiState;
  sha: string;
  jobs: CiJob[];
}

export interface PullRequestInfo {
  number: number;
  title: string;
  body: string;
  author: string;
  sourceBranch: string;
  targetBranch: string;
  headSha: string;
  webUrl: string;
  /** True when the source branch lives in a fork: the agent cannot push there. */
  isFork: boolean;
  isDraft: boolean;
  state: string;
}

export type CommentKind = "inline" | "conversation" | "review";

export interface ReviewComment {
  id: string;
  kind: CommentKind;
  author: string;
  body: string;
  createdAt: string;
  url?: string;
  path?: string;
  line?: number;
  diffHunk?: string;
  /** Posted by a trusted bot (automated review), not a human. */
  fromBot?: boolean;
  /** Earlier messages in the same thread, oldest first (for context). */
  thread: { author: string; body: string }[];
}

export interface CommitInfo {
  sha: string;
  message: string;
  date: string;
  url?: string;
}

export interface CommentRef {
  /** Id usable with Forge.updateComment. */
  id: string;
  url: string;
}

export interface PostedComment {
  id: string;
  body: string;
  createdAt: string;
  url?: string;
}

export interface Forge {
  readonly name: "github" | "gitlab";
  getPullRequest(): Promise<PullRequestInfo>;
  getCiStatus(): Promise<CiStatus>;
  getJobLog(jobId: string, tailLines: number): Promise<string>;
  /** Review comments by trusted humans (and trusted bots) that the agent has not answered yet. */
  listPendingComments(): Promise<ReviewComment[]>;
  /** Comments previously posted by the agent on this PR. */
  listAgentComments(): Promise<PostedComment[]>;
  /** All commits of the PR, oldest first. */
  listCommits(): Promise<CommitInfo[]>;
  replyToComment(commentId: string, body: string): Promise<string>;
  /**
   * Post a top-level comment. By default it is marked as the agent's own;
   * `asUser` posts the text unmarked (a command the user typed in the terminal).
   */
  postComment(body: string, opts?: { asUser?: boolean }): Promise<CommentRef>;
  /** Replace the body of a comment the agent posted. */
  updateComment(commentId: string, body: string): Promise<void>;
}

export function summarizeCi(jobs: CiJob[], sha: string): CiStatus {
  const relevant = jobs.filter((j) => j.status !== "skipped");
  let state: CiState = "none";
  if (relevant.length > 0) {
    if (relevant.some((j) => j.status === "failure" && !j.allowFailure)) state = "failure";
    else if (relevant.some((j) => j.status === "pending")) state = "pending";
    else state = "success";
  }
  return { state, sha, jobs };
}

export function tail(text: string, lines: number): string {
  // Strip ANSI colour codes and GitHub/GitLab log timestamps/section markers.
  const clean = text
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z /gm, "")
    .replace(/section_(start|end):\d+:[^\r\n]*\r?/g, "");
  const all = clean.split(/\r?\n/);
  if (all.length <= lines) return clean;
  return `[... ${all.length - lines} earlier lines omitted ...]\n` + all.slice(-lines).join("\n");
}
