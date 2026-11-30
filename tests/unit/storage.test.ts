import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { StorageInventory } from '../../main/storage/inventory';

const dir = mkdtempSync(path.join(tmpdir(), 'launcher-storage-'));
after(() => rmSync(dir, { recursive: true, force: true }));
mkdirSync(path.join(dir, 'launcher', 'icons'), { recursive: true });
writeFileSync(path.join(dir, 'launcher.json'), 'x'.repeat(10));
writeFileSync(path.join(dir, 'launcher', 'apps-index.json'), 'x'.repeat(200));
writeFileSync(path.join(dir, 'launcher', 'icons', 'a-1.png'), 'x'.repeat(3000));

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

test('it isn’t listed where there is no launcher', async () => {
  const { items } = await inventory({}).report();
  assert.equal(
    items.find(({ id }) => id === 'launcher'),
    undefined,
  );
});
