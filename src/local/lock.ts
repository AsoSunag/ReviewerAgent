import { unlinkSync } from "node:fs";
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { dirname } from "node:path";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err.code === "EPERM";
  }
}

/**
 * Cross-process lock on one PR, so a background watcher and a one-off terminal command
 * never work in the same worktree at the same time. Stale locks (dead pid) are taken over.
 */
export async function withLock<T>(file: string, fn: () => Promise<T>, timeoutMs = 30 * 60_000): Promise<T> {
  await mkdir(dirname(file), { recursive: true });
  const start = Date.now();
  let announced = false;
  for (;;) {
    try {
      const handle = await open(file, "wx");
      await handle.writeFile(String(process.pid));
      await handle.close();
      break;
    } catch (err: any) {
      if (err.code !== "EEXIST") throw err;
      const pid = Number(await readFile(file, "utf8").catch(() => "0"));
      if (!pid || !alive(pid)) {
        await unlink(file).catch(() => undefined);
        continue;
      }
      if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${file} (held by pid ${pid}).`);
      if (!announced) {
        console.log(`[reviewer-agent] Waiting for another reviewer-agent process (pid ${pid}) working on this PR…`);
        announced = true;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  // Release the lock even on Ctrl+C / process.exit.
  const release = () => {
    try {
      unlinkSync(file);
    } catch {
      /* already gone */
    }
  };
  process.once("exit", release);
  try {
    return await fn();
  } finally {
    process.removeListener("exit", release);
    await unlink(file).catch(() => undefined);
  }
}
