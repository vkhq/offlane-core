// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { migrateFolder } from '../../../src/folder/migrate';
import type { Migration } from '../../../src/folder/migrations';
import { makeFolder } from '../../../src/folder/place';

const NOW = Date.UTC(2027, 2, 2);
const exists = (at: string) =>
  lstat(at).then(
    () => true,
    () => false,
  );
const count = async (dir: string) =>
  (await exists(dir)) ? (await readdir(dir)).length : 0;
const toTwo: Migration = {
  to: 2,
  needs: 1,
  title: 'two',
  async run({ into }) {
    await rename(path.join(into, 'quicklinks'), path.join(into, 'links'));
  },
  async check({ from, into }) {
    return (
      (await count(path.join(from, 'quicklinks'))) ===
      (await count(path.join(into, 'links')))
    );
  },
};
const toThree: Migration = {
  to: 3,
  needs: 1,
  title: 'three',
  async run({ from, into }) {
    await writeFile(
      path.join(into, 'links-count'),
      String(await count(path.join(from, 'links'))),
    );
    await rename(path.join(into, 'links'), path.join(into, 'links-3'));
  },
};
async function folder() {
  const work = await realpath(
    await mkdtemp(path.join(tmpdir(), 'offlane-steps-')),
  );
  const root = path.join(work, 'Offlane');
  const notes = path.join(work, 'notes');
  await mkdir(notes);
  const id = (await makeFolder(root, { writtenBy: '1.0.0', now: () => NOW }))
    .id;
  await mkdir(path.join(root, 'support', 'quicklinks'));
  for (const n of [1, 2, 3])
    await writeFile(
      path.join(root, 'support', 'quicklinks', `q${n}.json`),
      '{}',
    );
  return { work, root, notes, id };
}
async function update(f: Awaited<ReturnType<typeof folder>>, to: number) {
  const raw = JSON.parse(
    await readFile(path.join(f.root, 'support', 'version.json'), 'utf8'),
  );
  return migrateFolder({
    root: f.root,
    notes: f.notes,
    folderId: f.id,
    from: raw.version,
    versionFile: raw,
    to,
    migrations: [toTwo, toThree],
    appVersion: '2.0.0',
    now: () => NOW,
    key: null,
    stopped: () => false,
  });
}
test('1 to 3 in one go is the same as one at a time', async () => {
  const a = await folder();
  const b = await folder();
  try {
    assert.deepEqual(await update(a, 2), { ok: true, version: 2 });
    assert.deepEqual(await update(a, 3), { ok: true, version: 3 });
    assert.deepEqual(await update(b, 3), { ok: true, version: 3 });
    assert.equal(
      await readFile(path.join(b.root, 'support', 'links-count'), 'utf8'),
      await readFile(path.join(a.root, 'support', 'links-count'), 'utf8'),
    );
  } finally {
    await rm(a.work, { recursive: true, force: true });
    await rm(b.work, { recursive: true, force: true });
  }
});
