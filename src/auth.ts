import { decideScrub, type ScrubDecision } from "./sandbox.js";

/**
 * How the agent pays for Claude. The Claude Agent SDK runs Claude Code, which accepts:
 *
 * - `CLAUDE_CODE_OAUTH_TOKEN`: a long-lived token for a Claude Pro/Max subscription, made with
 *   `claude setup-token`. Usage counts against the subscription's limits, not API billing.
 * - `ANTHROPIC_API_KEY`: a Claude Console API key, billed per token.
 * - neither, on your own machine: whatever `claude` is logged in with there (`/login`).
 *
 * `AGENT_CLAUDE_AUTH` picks one explicitly: `subscription`, `api-key` or `auto` (default). In `auto`,
 * a subscription token wins over an API key when both are set.
 */
export type ClaudeAuth = "subscription" | "api-key" | "local-login";

type Env = Record<string, string | undefined>;

const OAUTH_TOKEN = "CLAUDE_CODE_OAUTH_TOKEN";
const API_KEY = "ANTHROPIC_API_KEY";

const inCi = (env: Env) => env.GITHUB_ACTIONS === "true" || env.GITLAB_CI === "true";

function choice(env: Env): "subscription" | "api-key" | "auto" {
  const raw = (env.AGENT_CLAUDE_AUTH ?? "auto").trim().toLowerCase() || "auto";
  if (raw !== "subscription" && raw !== "api-key" && raw !== "auto") {
    throw new Error(`AGENT_CLAUDE_AUTH must be "subscription", "api-key" or "auto", got "${raw}"`);
  }
  return raw;
}

const MISSING =
  "No Claude credentials. Set a subscription token (`claude setup-token` → secret CLAUDE_CODE_OAUTH_TOKEN, " +
  "action input `claude-code-oauth-token`) or an API key (ANTHROPIC_API_KEY, action input `anthropic-api-key`).";

/**
 * Environment for the Claude Code process, with exactly one Claude credential left in it.
 * Empty variables (unset action inputs arrive as "") are removed so they cannot shadow the other one.
 */
export function claudeEnv(
  base: Env,
  scrubFor: (env: Env) => ScrubDecision = (env) => decideScrub(env),
): { env: Env; auth: ClaudeAuth; scrub: ScrubDecision; credentialExposed: boolean } {
  const env: Env = { ...base };
  for (const k of [OAUTH_TOKEN, API_KEY]) if (!env[k]?.trim()) delete env[k];

  const want = choice(env);
  let auth: ClaudeAuth;
  if (want === "subscription" || (want === "auto" && env[OAUTH_TOKEN])) {
    // Claude Code prefers an API key over a subscription, so the key must go.
    delete env[API_KEY];
    if (!env[OAUTH_TOKEN] && inCi(env)) throw new Error(`AGENT_CLAUDE_AUTH=subscription but ${OAUTH_TOKEN} is not set. ${MISSING}`);
    auth = env[OAUTH_TOKEN] ? "subscription" : "local-login";
  } else if (env[API_KEY]) {
    delete env[OAUTH_TOKEN];
    auth = "api-key";
  } else if (want === "api-key") {
    throw new Error(`AGENT_CLAUDE_AUTH=api-key but ${API_KEY} is not set.`);
  } else if (inCi(env)) {
    throw new Error(MISSING);
  } else {
    auth = "local-login";
  }

  // Keep the Claude credential out of the agent's Bash commands, hooks and MCP servers, where the
  // sandbox that does it can run (see sandbox.ts).
  const scrub = scrubFor(env);
  if (scrub.on) env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = "1";
  else delete env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB;
  // Worth a warning only in CI, where the credential is a secret the PR's code must not read, and only
  // when nobody chose this with AGENT_SCRUB_SUBPROCESS_ENV=0.
  const credentialExposed = !scrub.on && !scrub.explicit && auth !== "local-login" && inCi(env);
  return { env, auth, scrub, credentialExposed };
}

export function describeAuth(auth: ClaudeAuth): string {
  switch (auth) {
    case "subscription":
      return `Claude subscription (${OAUTH_TOKEN})`;
    case "api-key":
      return `Anthropic API key (${API_KEY})`;
    case "local-login":
      return "the local Claude Code login";
  }
}
