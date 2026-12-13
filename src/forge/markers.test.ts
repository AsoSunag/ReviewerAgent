import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { answeredIds, botRounds, ciAlreadyHandled, ciMarker, handledElsewhere, replyMarker } from "./markers.js";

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

describe("work another run already did", () => {
  it("finds the comments another run answered, not the ones this run answered", () => {
    const bodies = [replyMarker("ic:1", "aaa111"), replyMarker("rc:2"), replyMarker("rc:3")];
    const got = handledElsewhere(bodies, { commentIds: ["ic:1", "rc:2", "rc:4"], mine: new Set(["rc:2"]) });
    assert.deepEqual([...got.commentIds], ["ic:1"]);
    assert.equal(got.ci, false);
  });

  it("sees a CI report another run posted for the same failure, unless this run posted it", () => {
    const bodies = [ciMarker("sha1", ["test"])];
    const ci = { sha: "sha1", failedJobIds: ["test"], reported: false };
    assert.equal(handledElsewhere(bodies, { commentIds: [], mine: new Set(), ci }).ci, true);
    assert.equal(handledElsewhere(bodies, { commentIds: [], mine: new Set(), ci: { ...ci, reported: true } }).ci, false);
    assert.equal(handledElsewhere(bodies, { commentIds: [], mine: new Set(), ci: { ...ci, sha: "sha2" } }).ci, false);
  });
});
