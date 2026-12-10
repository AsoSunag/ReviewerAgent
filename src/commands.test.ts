import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCommand, runCommands, type ProposalContext } from "./commands.js";
import type { Forge, PullRequestInfo, ReviewComment } from "./forge/types.js";
import type { Git } from "./git.js";
import { parseProposals, type Proposal } from "./proposals.js";

describe("parseCommand", () => {
  const ids = (body: string) => parseCommand(body)?.proposalIds;

  it("parses a single proposal", () => {
    assert.deepEqual(parseCommand("/agent apply P3"), { action: "apply", proposalIds: ["P3"], rest: "" });
  });

  it("parses several proposals separated by spaces, commas or 'and'", () => {
    assert.deepEqual(ids("/agent apply P1 P2 P4"), ["P1", "P2", "P4"]);
    assert.deepEqual(ids("/agent apply P1,P2"), ["P1", "P2"]);
    assert.deepEqual(ids("/agent apply p1, p3 and P4"), ["P1", "P3", "P4"]);
  });

  it("keeps the order given and drops repeated ids", () => {
    assert.deepEqual(ids("/agent apply P2 P2 P1"), ["P2", "P1"]);
  });

  it("takes the text after the ids as the reason", () => {
    assert.deepEqual(parseCommand("/agent discard P2 P5 too risky"), { action: "discard", proposalIds: ["P2", "P5"], rest: "too risky" });
    assert.deepEqual(parseCommand("/agent discard P1 and P2 because tests cover it")?.rest, "because tests cover it");
    assert.deepEqual(parseCommand("/agent discard P1 Please rethink")?.proposalIds, ["P1"]);
  });

  it("reads an id at the start of the reason as another id (documented: start the reason with a word)", () => {
    assert.deepEqual(ids("/agent discard P2 P3 already covers this"), ["P2", "P3"]);
    assert.deepEqual(parseCommand("/agent discard P2 because P3 already covers this"), {
      action: "discard",
      proposalIds: ["P2"],
      rest: "because P3 already covers this",
    });
  });

  it("parses revise with its instructions", () => {
    assert.deepEqual(parseCommand("/agent revise P3 use a map instead"), { action: "revise", proposalIds: ["P3"], rest: "use a map instead" });
  });

  it("finds the command on any line of the comment", () => {
    assert.deepEqual(ids("Looks good.\n/agent apply P1 P2\nthanks"), ["P1", "P2"]);
  });

  it("rejects malformed commands and commands not at the start of a line", () => {
    for (const body of ["/agent apply P12abc", "/agent apply", "/agent merge P1", "please /agent apply P1", "apply P1"]) {
      assert.equal(parseCommand(body), undefined, body);
    }
  });
});

// --- runCommands, with a fake git and forge -------------------------------------------------------------

function proposal(id: string, status: Proposal["status"] = "open"): Proposal {
  const body = [
    `### Proposed fix ${id}: fix ${id}`,
    `**Status:** ${status}`,
    `**Your decision.** Reply with /agent apply ${id}`,
    `<!-- reviewer-agent proposal id=${id} branch=reviewer-agent/pr-7/${id} base=aaaa head=bbbb status=${status} rev=1 -->`,
  ].join("\n");
  return parseProposals([{ id: `pc-${id}`, body, createdAt: "2026-01-01T00:00:00Z" }])[0]!;
}

function comment(id: string, body: string): ReviewComment {
  return { id, kind: "conversation", author: "alice", body, createdAt: "2026-01-01T00:00:00Z", thread: [] };
}

function fakeContext(proposals: Proposal[], conflicts: string[] = []) {
  const landed: string[] = [];
  const deleted: string[] = [];
  const replies: { id: string; body: string }[] = [];
  const updates = new Map<string, string>();
  const git = {
    async landProposal(_source: string, branch: string) {
      const id = branch.split("/").pop()!;
      if (conflicts.includes(id)) throw new Error("It conflicts with commits pushed to the branch since it was proposed.");
      landed.push(id);
      return `${landed.length}`.repeat(40);
    },
    async deleteBranch(branch: string) {
      deleted.push(branch);
    },
  };
  const forge = {
    async replyToComment(id: string, body: string) {
      replies.push({ id, body });
      return "reply";
    },
    async updateComment(id: string, body: string) {
      updates.set(id, body);
    },
  };
  const ctx: ProposalContext = {
    forge: forge as unknown as Forge,
    git: git as unknown as Git,
    pr: { sourceBranch: "feature" } as PullRequestInfo,
    proposals,
    dryRun: false,
  };
  return { ctx, landed, deleted, replies, updates };
}

describe("runCommands", () => {
  it("applies several proposals in the order given and posts one reply", async () => {
    const f = fakeContext([proposal("P1"), proposal("P2"), proposal("P3")]);
    const r = await runCommands(f.ctx, [comment("c1", "/agent apply P3 P1")]);
    assert.deepEqual(f.landed, ["P3", "P1"]);
    assert.equal(r.applied, true);
    assert.deepEqual([...r.handled], ["c1"]);
    assert.equal(f.replies.length, 1);
    assert.match(f.replies[0]!.body, /^- Applied P3 to `feature` as `11111111`\.\n- Applied P1 to `feature` as `22222222`\.$/);
    assert.equal(f.ctx.proposals.find((p) => p.id === "P2")!.status, "open");
  });

  it("keeps going after a conflict and suggests a revision only for that proposal", async () => {
    const f = fakeContext([proposal("P1"), proposal("P2"), proposal("P3")], ["P2"]);
    await runCommands(f.ctx, [comment("c1", "/agent apply P1 P2 P3")]);
    assert.deepEqual(f.landed, ["P1", "P3"]);
    const lines = f.replies[0]!.body.split("\n");
    assert.equal(lines.length, 3);
    assert.match(lines[1]!, /^- Could not apply P2: It conflicts .* Comment `\/agent revise P2 rebase onto the latest branch`/);
    assert.equal(f.ctx.proposals.find((p) => p.id === "P2")!.status, "open");
  });

  it("reports unknown and closed proposals without a revise hint", async () => {
    const f = fakeContext([proposal("P1", "applied")]);
    const r = await runCommands(f.ctx, [comment("c1", "/agent apply P1 P9")]);
    assert.equal(r.applied, false);
    assert.equal(
      f.replies[0]!.body,
      "- Could not apply P1: Proposal P1 is already applied.\n- Could not apply P9: There is no proposal P9 on this pull request.",
    );
  });

  it("does not apply the same proposal twice when two comments approve it", async () => {
    const f = fakeContext([proposal("P1")]);
    await runCommands(f.ctx, [comment("c1", "/agent apply P1"), comment("c2", "/agent apply P1")]);
    assert.deepEqual(f.landed, ["P1"]);
    assert.equal(f.replies[1]!.body, "Could not apply P1: Proposal P1 is already applied.");
  });

  it("marks an applied proposal's comment as applied and deletes its branch", async () => {
    const f = fakeContext([proposal("P1")]);
    await runCommands(f.ctx, [comment("c1", "/agent apply P1")]);
    const body = f.updates.get("pc-P1")!;
    assert.match(body, /status=applied/);
    assert.match(body, /^\*\*Status:\*\* applied: as `11111111` \(approved by @alice\)$/m);
    assert.doesNotMatch(body, /Your decision/);
    assert.deepEqual(f.deleted, ["reviewer-agent/pr-7/P1"]);
  });

  it("discards several proposals with the reason on each", async () => {
    const f = fakeContext([proposal("P1"), proposal("P2")]);
    const r = await runCommands(f.ctx, [comment("c1", "/agent discard P1 P2 not needed")]);
    assert.equal(r.applied, false);
    assert.deepEqual(f.landed, []);
    for (const id of ["P1", "P2"]) {
      assert.match(f.updates.get(`pc-${id}`)!, /^\*\*Status:\*\* discarded: by @alice: not needed$/m);
      assert.equal(f.ctx.proposals.find((p) => p.id === id)!.status, "discarded");
    }
    assert.equal(f.replies[0]!.body, "- Discarded P1.\n- Discarded P2.");
  });

  it("leaves revise and ordinary comments to the model", async () => {
    const f = fakeContext([proposal("P1")]);
    const r = await runCommands(f.ctx, [comment("c1", "/agent revise P1 use a map"), comment("c2", "Why this change?")]);
    assert.equal(r.handled.size, 0);
    assert.equal(f.replies.length, 0);
  });

  it("changes nothing in a dry run", async () => {
    const f = fakeContext([proposal("P1")]);
    f.ctx.dryRun = true;
    const r = await runCommands(f.ctx, [comment("c1", "/agent apply P1")]);
    assert.deepEqual(f.landed, []);
    assert.equal(f.replies.length, 0);
    assert.equal(f.updates.size, 0);
    assert.deepEqual([...r.handled], ["c1"]);
  });
});
