import assert from 'node:assert/strict';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import {
  measureOfflaneFolder,
  StorageInventory,
} from '../../src/storage/inventory';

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

test('the Offlane folder is sized by its parts in one walk, links counted as themselves', async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'offlane-sizes-')));
  const elsewhere = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'offlane-sizes-else-')),
  );
  try {
    const put = (relative: string, bytes: number) => {
      const file = path.join(root, ...relative.split('/'));
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, 'x'.repeat(bytes));
    };
    put('data/Results/a.mp4', 1000);
    put('data/b.pdf', 500);
    put('support/version.json', 10);
    put('support/folder.json', 20);
    put('support/snippets/ab/ab-one.locked', 30);
    put('support/snippets/cd/cd-two.locked', 40);
    put('support/history/2027/2027-01-05.locked', 50);
    put('support/scripts/hello.sh', 60);
    // A kind a later Offlane added, and a file named like a known folder.
    put('support/gadgets/g1.json', 70);
    put('support/quicklinks', 5);
    // Not a part of the folder: left out.
    put('.DS_Store', 9000);
    put('notes.txt', 9000);
    // Links to a folder elsewhere, at the top of `support`, inside a kind's
    // folder and inside `data`, are each counted as themselves, by what
    // `lstat` says of the link, and never followed.
    writeFileSync(path.join(elsewhere, 'big'), 'x'.repeat(9000));
    const link = (relative: string) => {
      const at = path.join(root, ...relative.split('/'));
      symlinkSync(elsewhere, at);
      return lstatSync(at).size;
    };
    const rulesLink = link('support/rules');
    const snippetLink = link('support/snippets/ef');
    const dataLink = link('data/Elsewhere');
    // A file with a hole: what it holds is counted, not the blocks it takes,
    // so the figure is the same on any disk.
    const sparse = path.join(root, 'data', 'sparse.bin');
    writeFileSync(sparse, '');
    truncateSync(sparse, 1024 * 1024);

    const sizes = await measureOfflaneFolder(root);
    assert.deepEqual(sizes.data, {
      size: 1500 + dataLink + 1024 * 1024,
      files: 4,
    });
    assert.deepEqual(sizes.inSupport.snippets, {
      size: 70 + snippetLink,
      files: 3,
    });
    assert.deepEqual(sizes.inSupport.history, { size: 50, files: 1 });
    assert.deepEqual(sizes.inSupport.scripts, { size: 60, files: 1 });
    assert.equal(sizes.inSupport.gadgets, undefined);
    assert.equal(sizes.inSupport.quicklinks, undefined);
    assert.equal(sizes.inSupport.rules, undefined);
    // version.json, folder.json, gadgets, the file and the link.
    assert.deepEqual(sizes.inSupport.other, {
      size: 10 + 20 + 70 + 5 + rulesLink,
      files: 5,
    });
    const parts = Object.values(sizes.inSupport);
    assert.equal(
      parts.reduce((sum, part) => sum + part.size, 0),
      sizes.support.size,
    );
    assert.equal(
      parts.reduce((sum, part) => sum + part.files, 0),
      sizes.support.files,
    );
    assert.equal(sizes.support.files, 10);

    // A part that is a link is counted as itself, never followed.
    const linked = realpathSync(
      mkdtempSync(path.join(tmpdir(), 'offlane-sizes-link-')),
    );
    try {
      symlinkSync(elsewhere, path.join(linked, 'data'));
      mkdirSync(path.join(linked, 'support'));
      writeFileSync(path.join(linked, 'support', 'version.json'), 'x');
      const sizes = await measureOfflaneFolder(linked);
      assert.deepEqual(sizes.data, {
        size: lstatSync(path.join(linked, 'data')).size,
        files: 1,
      });
      assert.deepEqual(sizes.support, { size: 1, files: 1 });
    } finally {
      rmSync(linked, { recursive: true, force: true });
    }

    // A folder that isn't there takes nothing.
    assert.deepEqual(await measureOfflaneFolder(path.join(root, 'gone')), {
      data: { size: 0, files: 0 },
      support: { size: 0, files: 0 },
      inSupport: {},
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test('the Offlane folder’s item gives its parts, and its size is still its support', async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'offlane-item-')));
  try {
    mkdirSync(path.join(root, 'data'));
    mkdirSync(path.join(root, 'support', 'pad', 'ab'), { recursive: true });
    writeFileSync(path.join(root, 'data', 'a.mp4'), 'x'.repeat(800));
    writeFileSync(path.join(root, 'support', 'version.json'), 'x'.repeat(12));
    writeFileSync(
      path.join(root, 'support', 'pad', 'ab', 'ab-page.locked'),
      'x'.repeat(88),
    );
    const storage = new StorageInventory({
      userData: dir,
      home: dir,
      saveFolder: () => dir,
      savedFiles: () => [],
      systemFiles: [],
      actions: {},
      offlaneFolder: () => root,
    });
    const report = await storage.report();
    const item = report.items.find(({ id }) => id === 'offlane-folder');
    assert.equal(item?.size, 100);
    assert.equal(item?.files, 2);
    assert.deepEqual(item?.parts, {
      data: { size: 800, files: 1 },
      support: { size: 100, files: 2 },
      inSupport: {
        other: { size: 12, files: 1 },
        pad: { size: 88, files: 1 },
      },
    });
    // Results are counted once, as saved files, never in the total again.
    assert.equal(
      report.total,
      report.items.reduce((sum, each) => sum + each.size, 0),
    );
    // No other item says what its parts are.
    assert.ok(
      report.items.every(
        (each) => each.id === 'offlane-folder' || each.parts === undefined,
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
