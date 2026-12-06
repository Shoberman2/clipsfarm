import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";

/**
 * Runs `fn` while holding a lock directory `<dir>/<name>.lock`, so two processes
 * (a scheduled run and the MCP server, say) never write the same file at once.
 * Locks older than 2 min are stale and taken over.
 */
export async function withLock<T>(dir: string, name: string, fn: () => Promise<T>): Promise<T> {
  await mkdir(dir, { recursive: true });
  const lock = path.join(dir, `${name}.lock`);
  for (let i = 0; ; i++) {
    try {
      await mkdir(lock);
      break;
    } catch {
      const { mtimeMs } = await stat(lock).catch(() => ({ mtimeMs: 0 }));
      if (Date.now() - mtimeMs > 120_000) await rm(lock, { recursive: true, force: true });
      else if (i > 200) throw new Error(`Timed out waiting for ${lock}`);
      else await new Promise((r) => setTimeout(r, 50));
    }
  }
  try {
    return await fn();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}
