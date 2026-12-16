import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { StorageInventory } from '../../src/storage/inventory';

const dir = mkdtempSync(path.join(tmpdir(), 'launcher-storage-'));
after(() => rmSync(dir, { recursive: true, force: true }));
mkdirSync(path.join(dir, 'launcher', 'icons'), { recursive: true });
writeFileSync(path.join(dir, 'launcher.json'), 'x'.repeat(10));
writeFileSync(path.join(dir, 'launcher', 'apps-index.json'), 'x'.repeat(200));
writeFileSync(path.join(dir, 'launcher', 'icons', 'a-1.png'), 'x'.repeat(3000));
mkdirSync(path.join(dir, 'launcher', 'blobs'), { recursive: true });
writeFileSync(path.join(dir, 'launcher', 'launcher.db'), 'x'.repeat(4000));
writeFileSync(path.join(dir, 'launcher', 'launcher.db-wal'), 'x'.repeat(500));
writeFileSync(path.join(dir, 'launcher', 'blobs', 'b'), 'x'.repeat(20));

const inventory = (actions: object) =>
  new StorageInventory({
    userData: dir,
    home: dir,
    saveFolder: () => dir,
    savedFiles: () => [],
    systemFiles: [],
    actions,
  });

test('the launcher’s data is listed, whole, and none of it under Other', async () => {
  let resets = 0;
  const storage = inventory({ launcher: () => void (resets += 1) });
  const { items } = await storage.report();
  const launcher = items.find(({ id }) => id === 'launcher');
  assert.equal(launcher?.size, 3210);
  assert.equal(launcher?.group, 'App Data');
  assert.ok(launcher?.clear?.confirm);
  assert.equal(
    items.find(({ id }) => id === 'other'),
    undefined,
  );
  await storage.clear('launcher');
  await storage.eraseAll();
  assert.equal(resets, 2);
});

test('clipboard history is listed apart, and not counted twice', async () => {
  let clears = 0;
  const storage = inventory({
    launcher: () => {},
    'clipboard-history': () => void (clears += 1),
  });
  const { items, total } = await storage.report();
  const clips = items.find(({ id }) => id === 'clipboard-history');
  assert.equal(clips?.size, 4520);
  assert.equal(clips?.files, 3);
  assert.ok(clips?.clear?.confirm);
  assert.equal(items.find(({ id }) => id === 'launcher')?.size, 3210);
  assert.equal(
    items.find(({ id }) => id === 'other'),
    undefined,
  );
  assert.ok(total >= 3210 + 4520);
  await storage.clear('clipboard-history');
  assert.equal(clears, 1);
});

test('it isn’t listed where there is no launcher', async () => {
  const { items } = await inventory({}).report();
  assert.equal(
    items.find(({ id }) => id === 'launcher'),
    undefined,
  );
  assert.equal(
    items.find(({ id }) => id === 'clipboard-history'),
    undefined,
  );
});

test('scripts are listed only where their folder is, and never cleared', async () => {
  const before = await inventory({ launcher: () => {} }).report();
  assert.equal(
    before.items.find(({ id }) => id === 'scripts'),
    undefined,
  );
  mkdirSync(path.join(dir, 'Scripts'));
  writeFileSync(path.join(dir, 'Scripts', 'hello.sh'), 'x'.repeat(30));
  const storage = inventory({ launcher: () => {} });
  const { items } = await storage.report();
  const scripts = items.find(({ id }) => id === 'scripts');
  assert.equal(scripts?.size, 30);
  assert.equal(scripts?.clear, null);
  assert.equal(
    items.find(({ id }) => id === 'other'),
    undefined,
  );
  await assert.rejects(storage.clear('scripts'));
  rmSync(path.join(dir, 'Scripts'), { recursive: true });
});

test('what usage sharing keeps is listed where it is, not under Other, and never cleared from here', async () => {
  const storage = inventory({ usage: () => {} });
  const absent = await storage.report();
  assert.equal(
    absent.items.find(({ id }) => id === 'usage'),
    undefined,
  );
  mkdirSync(path.join(dir, 'usage'));
  writeFileSync(path.join(dir, 'usage', 'consent.json'), 'x'.repeat(25));
  writeFileSync(path.join(dir, 'usage', 'queue.jsonl'), 'x'.repeat(75));
  const { items } = await storage.report();
  const usage = items.find(({ id }) => id === 'usage');
  assert.equal(usage?.group, 'App Data');
  assert.equal(usage?.size, 100);
  assert.equal(usage?.files, 2);
  // Turned off in Settings › Privacy, by its owner, and nowhere else.
  assert.equal(usage?.clear, null);
  assert.equal(
    items.find(({ id }) => id === 'other'),
    undefined,
  );
  rmSync(path.join(dir, 'usage'), { recursive: true });
});

test('settings name the Download Folder as Settings does', async () => {
  const own = mkdtempSync(path.join(tmpdir(), 'settings-storage-'));
  after(() => rmSync(own, { recursive: true, force: true }));
  writeFileSync(path.join(own, 'settings.json'), '{}');
  const { items } = await new StorageInventory({
    userData: own,
    home: own,
    saveFolder: () => own,
    savedFiles: () => [],
    systemFiles: [],
    actions: {},
  }).report();
  const settings = items.find(({ id }) => id === 'settings');
  assert.match(
    settings?.description ?? '',
    /^Your preferences: Download Folder,/,
  );
});
