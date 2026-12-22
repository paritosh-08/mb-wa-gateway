import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Tries a real write: a read-only mount, wrong owner or full disk can all pass a permission check.
export function storageCheck(directory: string): () => Promise<boolean> {
  async function check() {
    const file = join(directory, `.health-${randomUUID()}`);
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(file, 'ok', { mode: 0o600, flag: 'wx' });
      await rm(file, { force: true });
      return true;
    } catch {
      // A full disk can leave an empty file behind.
      await rm(file, { force: true }).catch(() => {});
      return false;
    }
  }
  // The health route is public, so simultaneous requests share one write.
  let running: Promise<boolean> | undefined;
  return () => running ??= check().finally(() => { running = undefined; });
}
