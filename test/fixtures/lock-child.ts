// Child process for the cross-process lock test: `node --import tsx lock-child.ts <dir> <times>`.
// Each turn takes the lock "counter", reads <dir>/counter.txt, waits a tick and writes it back plus one.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { withLock } from "../../src/lock.js";

const [dir, times] = process.argv.slice(2);
const file = path.join(dir, "counter.txt");
for (let i = 0; i < Number(times); i++) {
  await withLock(dir, "counter", async () => {
    const n = Number(await readFile(file, "utf8"));
    await new Promise((r) => setTimeout(r, 1));
    await writeFile(file, String(n + 1));
  });
}
