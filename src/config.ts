function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a number, got "${raw}"`);
  return n;
}

function list(name: string, fallback: string[]): string[] {
  const raw = process.env[name];
  if (!raw) return fallback;
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

/** Running in GitLab CI, where a GitHub bot identity means nothing. */
const onGitLab = process.env.GITLAB_CI === "true";

export type AgentMode = "autofix" | "propose";

function mode(): AgentMode {
  const raw = (process.env.AGENT_MODE ?? "propose").trim().toLowerCase();
  if (raw !== "autofix" && raw !== "propose") throw new Error(`AGENT_MODE must be "autofix" or "propose", got "${raw}"`);
  return raw;
}

export const config = {
  /**
   * autofix: the agent commits and pushes fixes to the PR branch itself.
   * propose: each fix is pushed to its own proposal branch and only lands on the PR branch
   *          when a trusted reviewer comments `<commandPrefix> apply P<n>`.
   */
  mode: mode(),
  /** Prefix of reviewer commands, e.g. `/agent apply P2`. */
  commandPrefix: process.env.AGENT_COMMAND_PREFIX ?? "/agent",
  /** propose mode: maximum number of open proposals per PR. */
  maxOpenProposals: int("AGENT_MAX_OPEN_PROPOSALS", 5),

  /** Claude model used by the agent. */
  model: process.env.AGENT_MODEL ?? "claude-opus-5-5",
  effort: (process.env.AGENT_EFFORT ?? "high") as "low" | "medium" | "high" | "xhigh" | "max",
  maxTurns: int("AGENT_MAX_TURNS", 80),
  maxBudgetUsd: int("AGENT_MAX_BUDGET_USD", 5),

  /** Directory containing the checked-out repository the agent works on. */
  workdir: process.env.AGENT_WORKDIR ?? process.cwd(),

  /** Stop pushing CI fixes once the agent has made this many commits on the PR (loop guard). */
  maxAutofixCommits: int("AGENT_MAX_AUTOFIX_COMMITS", 5),

  /** Name of the agent's own CI check/job, excluded from CI status. */
  selfCheckName: process.env.AGENT_CHECK_NAME ?? "reviewer-agent",

  /** If set (e.g. "@reviewer-agent"), only comments containing this text are answered. */
  mentionTrigger: process.env.AGENT_MENTION?.trim() || undefined,

  /** GitHub author_association values whose comments the agent acts on. */
  trustedAssociations: list("AGENT_TRUSTED_ASSOCIATIONS", ["OWNER", "MEMBER", "COLLABORATOR"]),

  /**
   * GitHub bot logins whose review comments the agent acts on, like a trusted reviewer's (e.g. the Claude
   * code review). Set but empty = trust no bot. Bots can never issue apply/discard/revise commands.
   */
  trustedBots: (process.env.AGENT_TRUSTED_BOTS ?? "claude[bot]")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  /**
   * Loop guard for bot reviews: each head commit on which the agent answered bot comments counts as one round.
   * After this many rounds, new bot comments are ignored (human comments still are answered).
   */
  maxBotRounds: int("AGENT_MAX_BOT_ROUNDS", 3),

  /** Minimum GitLab access level (30 = Developer) for comments the agent acts on. */
  gitlabMinAccessLevel: int("AGENT_GITLAB_MIN_ACCESS_LEVEL", 30),

  /** Number of log lines returned by default when reading a CI job log. */
  defaultLogTail: int("AGENT_LOG_TAIL", 400),

  /**
   * Prefix for the agent's local branch names. Local mode sets it so the agent's worktree can track
   * the PR branch while the user has that same branch checked out in their own working copy.
   */
  localBranchPrefix: "",
  /**
   * The accounts the agent posts as (comma-separated). Only comments by these accounts count as the agent's
   * own: its replies, proposals and loop-guard markers. Empty = ask the forge whose token it is (`GET /user`).
   * A GitHub Actions or App token cannot answer that, and then any bot other than a trusted reviewer bot
   * counts. Set it to narrow that down (`<slug>[bot]` for an App), or to list both accounts when local mode
   * (which posts as you) and CI work on the same pull request.
   */
  agentLogins: (process.env.AGENT_LOGIN ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  /** Visible line added to every comment the agent posts (set in local mode, where it posts as the user). */
  signature: process.env.AGENT_SIGNATURE ?? "",

  /**
   * The agent's commit identity. Never `<login>@users.noreply.github.com` for a login that is not
   * ours: GitHub credits such a commit to whichever account owns that login. On GitHub the default is
   * the Actions bot, which is also who pushes with GITHUB_TOKEN; with a GitHub App token, set both to
   * the App's bot (`<slug>[bot]`, `<bot user id>+<slug>[bot]@users.noreply.github.com`). Elsewhere the
   * address is under `.invalid`, a domain no one can own.
   */
  gitAuthorName: process.env.AGENT_GIT_NAME || (onGitLab ? "reviewer-agent" : "github-actions[bot]"),
  gitAuthorEmail:
    process.env.AGENT_GIT_EMAIL ||
    (onGitLab ? "reviewer-agent@noreply.invalid" : "41898282+github-actions[bot]@users.noreply.github.com"),
};

/** Hidden marker put on every comment the agent posts. */
export const MARKER_PREFIX = "<!-- reviewer-agent";
export const COMMIT_TRAILER = "Reviewer-Agent: true";
