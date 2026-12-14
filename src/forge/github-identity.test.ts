import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { config } from "../config.js";
import { GitHubForge } from "./github.js";
import { replyMarker } from "./markers.js";

const realFetch = globalThis.fetch;
const realLogins = config.agentLogins;
let userCalls = 0;

/** `/user` answers with `status` and `body`; the comment list has one marked comment from github-actions[bot]. */
function mockFetch(status: number, body: string): void {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const path = new URL(String(input)).pathname;
    if (path === "/user") {
      userCalls++;
      return new Response(body, { status });
    }
    if (path === "/repos/o/r/issues/1/comments") {
      const c = { id: 1, user: { login: "github-actions[bot]", type: "Bot" }, body: `Done.\n\n${replyMarker("ic:0")}`, created_at: "2026-01-01T00:00:00Z", html_url: "https://x/1" };
      return new Response(JSON.stringify([c]), { status: 200 });
    }
    return new Response("[]", { status: 200 });
  }) as typeof fetch;
}

describe("GitHubForge: which account the token posts as", () => {
  beforeEach(() => {
    process.env.GITHUB_REPOSITORY = "o/r";
    process.env.GITHUB_TOKEN = "test-token";
    process.env.GITHUB_API_URL = "https://api.test";
    config.agentLogins = [];
    userCalls = 0;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    config.agentLogins = realLogins;
  });

  it("treats the integration 403 as an Actions or App token, so its bot's comments count", async () => {
    mockFetch(403, '{"message":"Resource not accessible by integration"}');
    assert.deepEqual((await new GitHubForge(1).listAgentComments()).map((c) => c.id), ["ic:1"]);
  });

  it("fails on a rate-limit 403 instead of guessing an Actions token", async () => {
    mockFetch(403, '{"message":"API rate limit exceeded for user ID 1."}');
    await assert.rejects(new GitHubForge(1).listAgentComments(), /AGENT_LOGIN/);
  });

  it("fails on a 401 (bad token)", async () => {
    mockFetch(401, '{"message":"Bad credentials"}');
    await assert.rejects(new GitHubForge(1).listAgentComments(), /AGENT_LOGIN/);
  });

  it("skips the lookup when AGENT_LOGIN is set", async () => {
    config.agentLogins = ["github-actions[bot]"];
    mockFetch(500, "should not be called");
    assert.deepEqual((await new GitHubForge(1).listAgentComments()).map((c) => c.id), ["ic:1"]);
    assert.equal(userCalls, 0);
  });
});
