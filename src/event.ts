import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { MARKER_PREFIX } from "./config.js";
import { GitHubForge } from "./forge/github.js";

export type Platform = "github" | "gitlab";
export type EventKind = "pr_opened" | "pr_updated" | "ci_completed" | "review_comment" | "manual" | "local";

export interface AgentEvent {
  platform: Platform;
  kind: EventKind;
  prNumber?: number;
  /** Reason to exit without doing anything. */
  skip?: string;
}

export const LOCAL_COMMANDS = ["open-pr", "watch", "apply", "discard", "revise", "write", "summary"] as const;
export type LocalCommand = (typeof LOCAL_COMMANDS)[number];

export interface CliOptions {
  /** Local-mode subcommand; undefined = CI mode (event-driven, single pass). */
  command?: LocalCommand;
  /** Positional arguments after the command (proposal id, revise instructions). */
  args: string[];
  title?: string;
  body?: string;
  base?: string;
  draft: boolean;
  watch: boolean;
  prompt: boolean;
  intervalSec: number;
  dryRun: boolean;
  /** Print a summary of what the agent fixed on the PR and why, then exit. */
  summary: boolean;
  /** With --write: proposal id to bring into the local checkout. */
  proposal?: string;
  write: boolean;
  patchOnly: boolean;
  out: string;
  noCheckout: boolean;
  platform?: Platform;
  pr?: number;
}

export function parseCli(argv = process.argv.slice(2)): CliOptions {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      title: { type: "string" },
      body: { type: "string" },
      base: { type: "string" },
      draft: { type: "boolean", default: false },
      "no-watch": { type: "boolean", default: false },
      "no-prompt": { type: "boolean", default: false },
      interval: { type: "string", default: "60" },
      "dry-run": { type: "boolean", default: false },
      summary: { type: "boolean", default: false },
      proposal: { type: "string" },
      write: { type: "boolean", default: false },
      "patch-only": { type: "boolean", default: false },
      out: { type: "string", default: ".reviewer-agent" },
      "no-checkout": { type: "boolean", default: false },
      platform: { type: "string" },
      pr: { type: "string" },
    },
  });
  const platform = values.platform as Platform | undefined;
  if (platform && platform !== "github" && platform !== "gitlab") throw new Error(`--platform must be github or gitlab`);
  const [command, ...args] = positionals;
  if (command && !(LOCAL_COMMANDS as readonly string[]).includes(command)) {
    throw new Error(`Unknown command "${command}". Commands: ${LOCAL_COMMANDS.join(", ")}`);
  }
  const intervalSec = Number(values.interval);
  if (!Number.isFinite(intervalSec) || intervalSec < 10) throw new Error("--interval must be a number of seconds ≥ 10");
  return {
    command: command as LocalCommand | undefined,
    args,
    title: values.title,
    body: values.body,
    base: values.base,
    draft: !!values.draft,
    watch: !values["no-watch"],
    prompt: !values["no-prompt"],
    intervalSec,
    dryRun: !!values["dry-run"] || process.env.AGENT_DRY_RUN === "true",
    summary: !!values.summary,
    proposal: values.proposal,
    write: !!values.write || !!values["patch-only"],
    patchOnly: !!values["patch-only"],
    out: values.out ?? ".reviewer-agent",
    noCheckout: !!values["no-checkout"],
    platform,
    pr: values.pr ? Number(values.pr) : undefined,
  };
}

export async function resolveEvent(cli: CliOptions): Promise<AgentEvent> {
  const platform: Platform =
    cli.platform ?? (process.env.GITHUB_ACTIONS === "true" ? "github" : process.env.GITLAB_CI === "true" ? "gitlab" : "github");

  if (cli.pr) return { platform, kind: "manual", prNumber: cli.pr };
  return platform === "github" ? resolveGitHub() : resolveGitLab();
}

async function resolveGitHub(): Promise<AgentEvent> {
  const name = process.env.GITHUB_EVENT_NAME;
  const path = process.env.GITHUB_EVENT_PATH;
  if (!name || !path) return { platform: "github", kind: "manual", skip: "No GitHub event context and no --pr given" };
  const payload = JSON.parse(readFileSync(path, "utf8"));
  const ev = (kind: EventKind, prNumber?: number, skip?: string): AgentEvent => ({ platform: "github", kind, prNumber, skip });

  switch (name) {
    case "pull_request":
    case "pull_request_target":
      return ev(payload.action === "opened" || payload.action === "reopened" ? "pr_opened" : "pr_updated", payload.pull_request.number);

    case "pull_request_review_comment":
    case "pull_request_review": {
      const body: string = payload.comment?.body ?? payload.review?.body ?? "";
      return ev("review_comment", payload.pull_request.number, body.includes(MARKER_PREFIX) ? "Comment was posted by the agent" : undefined);
    }

    case "issue_comment": {
      if (!payload.issue?.pull_request) return ev("review_comment", undefined, "Comment is on an issue, not a pull request");
      const body: string = payload.comment?.body ?? "";
      return ev("review_comment", payload.issue.number, body.includes(MARKER_PREFIX) ? "Comment was posted by the agent" : undefined);
    }

    case "workflow_run":
    case "check_suite": {
      const obj = payload.workflow_run ?? payload.check_suite;
      if (obj.conclusion === null || obj.status !== "completed") return ev("ci_completed", undefined, "CI not completed yet");
      const pr: number | undefined = obj.pull_requests?.[0]?.number ?? (await GitHubForge.findPrForSha(obj.head_sha));
      return ev("ci_completed", pr, pr ? undefined : `No open pull request for ${obj.head_sha}`);
    }

    case "workflow_dispatch": {
      const pr = Number(payload.inputs?.pr_number);
      return ev("manual", pr || undefined, pr ? undefined : "workflow_dispatch requires the pr_number input");
    }

    default:
      return ev("manual", undefined, `Unsupported GitHub event ${name}`);
  }
}

function resolveGitLab(): AgentEvent {
  const iid = Number(process.env.AGENT_MR_IID ?? process.env.CI_MERGE_REQUEST_IID);
  if (!iid) return { platform: "gitlab", kind: "manual", skip: "Not a merge request pipeline (no CI_MERGE_REQUEST_IID / AGENT_MR_IID)" };
  const kind = (process.env.AGENT_EVENT as EventKind | undefined) ?? "ci_completed";
  return { platform: "gitlab", kind, prNumber: iid };
}
