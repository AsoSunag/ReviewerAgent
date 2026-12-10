import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { checkLinuxSandbox, decideScrub, type SandboxCheck } from "./sandbox.js";

const works: () => SandboxCheck = () => ({ ok: true, reason: "bubblewrap and socat available" });
const broken: () => SandboxCheck = () => ({ ok: false, reason: "socat not installed" });

const CI = { GITHUB_ACTIONS: "true" };
const noProbe = () => assert.fail("should not probe");

describe("decideScrub", () => {
  it("auto: on, with a working shell, where the Linux sandbox starts", () => {
    for (const env of [{}, CI]) {
      assert.deepEqual(decideScrub(env, "linux", works), {
        on: true,
        explicit: false,
        shellBlocked: false,
        reason: "auto: bubblewrap and socat available",
      });
    }
  });

  it("auto in CI: stays on when the sandbox cannot start, blocking the shell rather than exposing the credential", () => {
    for (const env of [CI, { GITLAB_CI: "true" }]) {
      assert.deepEqual(decideScrub({ ...env, AGENT_SCRUB_SUBPROCESS_ENV: "auto" }, "linux", broken), {
        on: true,
        explicit: false,
        shellBlocked: true,
        reason: "auto: socat not installed; kept on in CI, so the agent's shell is blocked",
      });
    }
  });

  it("auto outside CI: off when the sandbox cannot start, so local runs keep a working shell", () => {
    assert.deepEqual(decideScrub({}, "linux", broken), { on: false, explicit: false, shellBlocked: false, reason: "auto: socat not installed" });
  });

  it("auto outside Linux: on in CI, off locally, without probing", () => {
    for (const platform of ["darwin", "win32"] as const) {
      assert.equal(decideScrub(CI, platform, noProbe).on, true, platform);
      assert.equal(decideScrub({}, platform, noProbe).on, false, platform);
    }
  });

  it("1 forces it on and 0 off, without probing", () => {
    for (const v of ["1", "true", " TRUE "]) assert.equal(decideScrub({ AGENT_SCRUB_SUBPROCESS_ENV: v }, "linux", noProbe).on, true, v);
    for (const v of ["0", "false"]) assert.equal(decideScrub({ ...CI, AGENT_SCRUB_SUBPROCESS_ENV: v }, "linux", noProbe).on, false, v);
    assert.equal(decideScrub({ AGENT_SCRUB_SUBPROCESS_ENV: "0" }, "linux", noProbe).explicit, true);
  });

  it("treats an empty value as auto (unset action input)", () => {
    assert.equal(decideScrub({ ...CI, AGENT_SCRUB_SUBPROCESS_ENV: "" }, "linux", broken).on, true);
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
