import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { answeredIds, botRounds, ciAlreadyHandled, ciMarker, isAgentAuthor, replyMarker } from "./markers.js";

describe("loop-guard markers", () => {
  it("reads back the comment ids the agent replied to", () => {
    const bodies = [`Done.\n\n${replyMarker("rc:1")}`, `Thanks.\n\n${replyMarker("ic:2", "abc123")}`];
    assert.deepEqual([...answeredIds(bodies)], ["rc:1", "ic:2"]);
  });

  it("counts one bot round per head commit, not per reply", () => {
    const bodies = [replyMarker("rc:1", "aaa111"), replyMarker("rc:2", "aaa111"), replyMarker("rc:3", "bbb222"), replyMarker("rc:4")];
    assert.deepEqual([...botRounds(bodies)], ["aaa111", "bbb222"]);
  });

  it("ignores marker-like text in comments that are not the agent's", () => {
    assert.equal(answeredIds(["reply-to=rc:9 -->"]).size, 0);
    assert.equal(botRounds(["bot-round=abc123"]).size, 0);
  });

  it("recognises a CI failure it already reported, whatever the job order", () => {
    const bodies = [`CI analysis\n\n${ciMarker("sha1", ["lint", "test"])}`];
    assert.equal(ciAlreadyHandled(bodies, "sha1", ["test", "lint"]), true);
  });

  it("handles CI again for a new commit or a different set of failed jobs", () => {
    const bodies = [ciMarker("sha1", ["test"])];
    assert.equal(ciAlreadyHandled(bodies, "sha2", ["test"]), false);
    assert.equal(ciAlreadyHandled(bodies, "sha1", ["test", "lint"]), false);
  });
});

describe("whose comments count as the agent's", () => {
  const person = { login: "mallory", type: "User" };
  const actions = { login: "github-actions[bot]", type: "Bot" };
  const reviewer = { login: "claude[bot]", type: "Bot" };

  it("with known logins, only those accounts, whatever the case", () => {
    const me = { kind: "login" as const, logins: ["GitHub-Actions[bot]", "gautier"] };
    assert.equal(isAgentAuthor(me, { login: "Gautier", type: "User" }), true);
    assert.equal(isAgentAuthor(me, actions), true);
    assert.equal(isAgentAuthor(me, person), false);
    assert.equal(isAgentAuthor(me, { login: "other[bot]", type: "Bot" }), false);
    assert.equal(isAgentAuthor(me, null), false);
  });

  it("with an Actions or App token, any bot except the reviewer bots it answers", () => {
    const me = { kind: "bot" as const };
    assert.equal(isAgentAuthor(me, actions), true);
    assert.equal(isAgentAuthor(me, { login: "my-app[bot]", type: "Bot" }), true);
    assert.equal(isAgentAuthor(me, person), false);
    assert.equal(isAgentAuthor(me, reviewer), false);
  });

  it("when the lookup failed, everyone, as before", () => {
    assert.equal(isAgentAuthor({ kind: "unknown" }, person), true);
  });
});
