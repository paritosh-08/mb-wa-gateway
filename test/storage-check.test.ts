import { expect, test } from 'bun:test';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storageCheck } from '../src/storage-check.ts';

async function withDirectory(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'gateway-storage-'));
  try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test('writable storage passes, creates a private directory and leaves no files', () => withDirectory(async root => {
  const directory = join(root, 'data', 'wa-auth');
  const check = storageCheck(directory);
  expect(await Promise.all([check(), check(), check()])).toEqual([true, true, true]);
  expect(await check()).toBe(true);
  expect(await readdir(directory)).toEqual([]);
  expect((await stat(directory)).mode & 0o777).toBe(0o700);
}));

test('storage that cannot be written fails, then passes once fixed', () => withDirectory(async root => {
  // A file in place of the directory fails for every user, including root.
  const directory = join(root, 'wa-auth');
  await writeFile(directory, '');
  const check = storageCheck(directory);
  expect(await check()).toBe(false);
  await rm(directory);
  expect(await check()).toBe(true);
}));
