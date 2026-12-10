import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { claudeEnv } from "./auth.js";

const CI = { GITHUB_ACTIONS: "true" };

describe("claudeEnv", () => {
  it("uses the subscription token when both credentials are set, and drops the API key", () => {
    const { env, auth } = claudeEnv({ ...CI, CLAUDE_CODE_OAUTH_TOKEN: "tok", ANTHROPIC_API_KEY: "key" });
    assert.equal(auth, "subscription");
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, "tok");
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
  });

  it("ignores an empty token, as an unset action input arrives", () => {
    const { env, auth } = claudeEnv({ ...CI, CLAUDE_CODE_OAUTH_TOKEN: "", ANTHROPIC_API_KEY: "key" });
    assert.equal(auth, "api-key");
    assert.equal(env.ANTHROPIC_API_KEY, "key");
    assert.ok(!("CLAUDE_CODE_OAUTH_TOKEN" in env));
  });

  it("treats whitespace-only values as unset", () => {
    const { auth } = claudeEnv({ ...CI, CLAUDE_CODE_OAUTH_TOKEN: "  ", ANTHROPIC_API_KEY: "key" });
    assert.equal(auth, "api-key");
  });

  it("AGENT_CLAUDE_AUTH=api-key forces the key and drops the token", () => {
    const { env, auth } = claudeEnv({ CLAUDE_CODE_OAUTH_TOKEN: "tok", ANTHROPIC_API_KEY: "key", AGENT_CLAUDE_AUTH: "api-key" });
    assert.equal(auth, "api-key");
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  });

  it("AGENT_CLAUDE_AUTH=api-key without a key fails", () => {
    assert.throws(() => claudeEnv({ CLAUDE_CODE_OAUTH_TOKEN: "tok", AGENT_CLAUDE_AUTH: "api-key" }), /ANTHROPIC_API_KEY is not set/);
  });

  it("fails in CI with no credential", () => {
    assert.throws(() => claudeEnv({ ...CI, CLAUDE_CODE_OAUTH_TOKEN: "", ANTHROPIC_API_KEY: "" }), /No Claude credentials/);
    assert.throws(() => claudeEnv({ GITLAB_CI: "true" }), /No Claude credentials/);
  });

  it("AGENT_CLAUDE_AUTH=subscription in CI without a token fails", () => {
    assert.throws(() => claudeEnv({ ...CI, ANTHROPIC_API_KEY: "key", AGENT_CLAUDE_AUTH: "subscription" }), /CLAUDE_CODE_OAUTH_TOKEN is not set/);
  });

  it("falls back to the local Claude Code login outside CI", () => {
    assert.equal(claudeEnv({}).auth, "local-login");
  });

  it("AGENT_CLAUDE_AUTH=subscription locally drops a stray API key and uses the local login", () => {
    const { env, auth } = claudeEnv({ ANTHROPIC_API_KEY: "key", AGENT_CLAUDE_AUTH: "subscription" });
    assert.equal(auth, "local-login");
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
  });

  it("rejects an unknown AGENT_CLAUDE_AUTH", () => {
    assert.throws(() => claudeEnv({ AGENT_CLAUDE_AUTH: "oauth" }), /must be "subscription", "api-key" or "auto"/);
  });

  it("sets the scrub flag only when the sandbox decision is on", () => {
    const on = claudeEnv({ ...CI, ANTHROPIC_API_KEY: "key" }, () => ({ on: true, explicit: false, reason: "test" }));
    assert.equal(on.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, "1");
    assert.equal(on.credentialExposed, false);
    // Off removes a flag inherited from the caller's environment too: otherwise it would block Bash.
    const off = claudeEnv({ ...CI, ANTHROPIC_API_KEY: "key", CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" }, () => ({ on: false, explicit: false, reason: "test" }));
    assert.equal(off.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, undefined);
  });

  it("flags an exposed credential only in CI, and not when turned off on purpose", () => {
    const auto = { on: false, explicit: false, reason: "auto: socat not installed" };
    assert.equal(claudeEnv({ ...CI, ANTHROPIC_API_KEY: "key" }, () => auto).credentialExposed, true);
    assert.equal(claudeEnv({ ANTHROPIC_API_KEY: "key" }, () => auto).credentialExposed, false);
    assert.equal(claudeEnv({}, () => auto).credentialExposed, false);
    const chosen = { on: false, explicit: true, reason: "turned off" };
    assert.equal(claudeEnv({ ...CI, ANTHROPIC_API_KEY: "key" }, () => chosen).credentialExposed, false);
  });

  it("does not modify the environment it was given", () => {
    const base = { ...CI, CLAUDE_CODE_OAUTH_TOKEN: "tok", ANTHROPIC_API_KEY: "key" };
    claudeEnv(base);
    assert.deepEqual(base, { ...CI, CLAUDE_CODE_OAUTH_TOKEN: "tok", ANTHROPIC_API_KEY: "key" });
  });
});
