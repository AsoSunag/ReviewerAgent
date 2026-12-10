import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { checkLinuxSandbox, decideScrub, type SandboxCheck } from "./sandbox.js";

const works: () => SandboxCheck = () => ({ ok: true, reason: "bubblewrap and socat available" });
const broken: () => SandboxCheck = () => ({ ok: false, reason: "socat not installed" });

describe("decideScrub", () => {
  it("auto: on when the Linux sandbox can start", () => {
    assert.deepEqual(decideScrub({}, "linux", works), { on: true, explicit: false, reason: "auto: bubblewrap and socat available" });
  });

  it("auto: off when it cannot, so the agent keeps a working shell", () => {
    assert.deepEqual(decideScrub({ AGENT_SCRUB_SUBPROCESS_ENV: "auto" }, "linux", broken), {
      on: false,
      explicit: false,
      reason: "auto: socat not installed",
    });
  });

  it("auto: off outside Linux, without probing", () => {
    const probe = () => assert.fail("should not probe");
    assert.equal(decideScrub({}, "darwin", probe).on, false);
    assert.equal(decideScrub({}, "win32", probe).on, false);
  });

  it("1 forces it on and 0 off, without probing", () => {
    const probe = () => assert.fail("should not probe");
    for (const v of ["1", "true", " TRUE "]) assert.deepEqual(decideScrub({ AGENT_SCRUB_SUBPROCESS_ENV: v }, "linux", probe).on, true, v);
    for (const v of ["0", "false"]) assert.deepEqual(decideScrub({ AGENT_SCRUB_SUBPROCESS_ENV: v }, "linux", probe).on, false, v);
    assert.equal(decideScrub({ AGENT_SCRUB_SUBPROCESS_ENV: "0" }, "linux", probe).explicit, true);
  });

  it("treats an empty value as auto (unset action input)", () => {
    assert.equal(decideScrub({ AGENT_SCRUB_SUBPROCESS_ENV: "" }, "linux", works).on, true);
  });

  it("rejects anything else", () => {
    assert.throws(() => decideScrub({ AGENT_SCRUB_SUBPROCESS_ENV: "yes" }, "linux", works), /must be "auto", "1" or "0"/);
  });
});

describe("checkLinuxSandbox", () => {
  it("names the missing tools", () => {
    const empty = mkdtempSync(join(tmpdir(), "no-tools-"));
    try {
      assert.deepEqual(checkLinuxSandbox({ PATH: empty }), { ok: false, reason: "bwrap and socat not installed" });
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("reports a bwrap that cannot start instead of trusting that it is installed", { skip: process.platform === "win32" }, () => {
    const dir = mkdtempSync(join(tmpdir(), "fake-tools-"));
    try {
      writeFileSync(join(dir, "socat"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      writeFileSync(join(dir, "bwrap"), "#!/bin/sh\necho 'bwrap: No permissions to create new namespace' >&2\nexit 1\n", { mode: 0o755 });
      // execFileSync looks bwrap up on the real PATH, so put the fake first there too.
      const savedPath = process.env.PATH;
      process.env.PATH = `${dir}:${savedPath}`;
      try {
        assert.deepEqual(checkLinuxSandbox({ PATH: dir }), {
          ok: false,
          reason: "bubblewrap cannot start here (bwrap: No permissions to create new namespace)",
        });
      } finally {
        process.env.PATH = savedPath;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
