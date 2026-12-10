import { execFileSync } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";

/**
 * `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1` keeps the Claude credential out of the agent's Bash commands, hooks and
 * MCP servers by running them in Claude Code's subprocess sandbox. On Linux that sandbox needs bubblewrap
 * (`bwrap`) and `socat`, and a kernel that lets bwrap create namespaces. When it cannot start, Claude Code
 * blocks Bash altogether: the agent can still read and answer, but cannot build, test or commit.
 *
 * `AGENT_SCRUB_SUBPROCESS_ENV` picks the behaviour:
 * - `auto` (default): in CI, always scrub. The credential is a secret that the PR's code and anything the agent
 *   reads (CI logs, comments) must not get at, so a sandbox that cannot start blocks the shell rather than
 *   exposing it (fail closed). Outside CI, scrub only where the Linux sandbox starts; elsewhere the credential is
 *   the user's own login or key on their own machine.
 * - `1` / `true`: always scrub.
 * - `0` / `false`: never scrub. The only way to give the agent's shell the credential in CI.
 */
export interface SandboxCheck {
  ok: boolean;
  /** Why the sandbox can or cannot start, for the log. */
  reason: string;
}

export interface ScrubDecision {
  on: boolean;
  /** Set by AGENT_SCRUB_SUBPROCESS_ENV rather than detected. */
  explicit: boolean;
  /** The scrub is on but the sandbox cannot start here, so Claude Code blocks the agent's shell. */
  shellBlocked: boolean;
  reason: string;
}

export const inCi = (env: Env) => env.GITHUB_ACTIONS === "true" || env.GITLAB_CI === "true";

type Env = Record<string, string | undefined>;

function onPath(bin: string, env: Env): boolean {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    try {
      accessSync(join(dir, bin), constants.X_OK);
      return true;
    } catch {
      /* not here */
    }
  }
  return false;
}

/** Whether Claude Code's Linux sandbox can start on this machine: tools installed, and bwrap allowed to run. */
export function checkLinuxSandbox(env: Env = process.env): SandboxCheck {
  const missing = ["bwrap", "socat"].filter((b) => !onPath(b, env));
  if (missing.length) return { ok: false, reason: `${missing.join(" and ")} not installed` };
  try {
    // The namespaces the sandbox relies on. Fails where unprivileged user namespaces are blocked
    // (most Docker containers, Ubuntu's AppArmor restriction).
    execFileSync("bwrap", ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--unshare-all", "true"], {
      stdio: "pipe",
      timeout: 10_000,
    });
    return { ok: true, reason: "bubblewrap and socat available" };
  } catch (err) {
    const stderr = (err as { stderr?: Buffer }).stderr?.toString().trim();
    return { ok: false, reason: `bubblewrap cannot start here${stderr ? ` (${stderr.split("\n")[0]})` : ""}` };
  }
}

export function decideScrub(
  env: Env,
  platform: NodeJS.Platform = process.platform,
  check: () => SandboxCheck = () => checkLinuxSandbox(env),
): ScrubDecision {
  const raw = (env.AGENT_SCRUB_SUBPROCESS_ENV ?? "auto").trim().toLowerCase() || "auto";
  const explicit = { explicit: true, shellBlocked: false };
  if (raw === "1" || raw === "true") return { on: true, ...explicit, reason: "forced by AGENT_SCRUB_SUBPROCESS_ENV" };
  if (raw === "0" || raw === "false") return { on: false, ...explicit, reason: "turned off by AGENT_SCRUB_SUBPROCESS_ENV" };
  if (raw !== "auto") throw new Error(`AGENT_SCRUB_SUBPROCESS_ENV must be "auto", "1" or "0", got "${raw}"`);

  const ci = inCi(env);
  if (platform !== "linux") {
    return ci
      ? { on: true, explicit: false, shellBlocked: false, reason: `auto: kept on in CI (the sandbox is not checked on ${platform})` }
      : { on: false, explicit: false, shellBlocked: false, reason: "auto: outside CI, only used on Linux" };
  }
  const c = check();
  if (c.ok) return { on: true, explicit: false, shellBlocked: false, reason: `auto: ${c.reason}` };
  return ci
    ? { on: true, explicit: false, shellBlocked: true, reason: `auto: ${c.reason}; kept on in CI, so the agent's shell is blocked` }
    : { on: false, explicit: false, shellBlocked: false, reason: `auto: ${c.reason}` };
}
