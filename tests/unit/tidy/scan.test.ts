import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { KeptApp } from '../../../shared/tidy/rules';
import { OfflaneFolderInUse } from '../../../src/folder/inUse';
import { DiskTidy, type DiskTidyDeps } from '../../../src/tidy/scan';

const DAY = 24 * 60 * 60 * 1000;
const OWN: KeptApp = {
  bundleId: 'app.offlane.desktop',
  path: '/Applications/Offlane.app',
};
const NOTES: KeptApp = {
  bundleId: 'com.maker.notes',
  path: '/Applications/Maker Notes.app',
};
const XCODE: KeptApp = {
  bundleId: 'com.apple.dt.Xcode',
  path: '/Applications/Xcode.app',
};

// The temporary folder is reached through a link on macOS: resolved, so
// paths compare as the scanner sees them.
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), 'tidy-')));
after(() => rmSync(ROOT, { recursive: true, force: true }));

let homes = 0;

function put(file: string, bytes = 1_000) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, Buffer.alloc(bytes));
}

/** A home folder with something in each place the rules look in, and a
 *  folder outside it that links point to. */
function fixture() {
  const home = path.join(ROOT, `home-${(homes += 1)}`);
  const outside = path.join(ROOT, `outside-${homes}`);
  put(path.join(outside, 'big.bin'), 50_000);
  const at = (...parts: string[]) => path.join(home, ...parts);
  put(at('Library/Caches/com.maker.notes/a.db'), 4_000);
  put(at('Library/Caches/com.maker.notes/b/c.db'), 6_000);
  put(at('Library/Caches/com.other.app/x'), 2_000);
  put(at('Library/Caches/Offlane/own'), 3_000);
  put(at('Library/Caches/.DS_Store'), 10);
  symlinkSync(outside, at('Library/Caches/linked'));
  put(at('Library/Logs/com.maker.notes.log'), 500);
  put(at('Library/Logs/Other/old.log'), 700);
  put(at('Library/Developer/Xcode/DerivedData/Proj-abc/Build/x.o'), 9_000);
  put(at('Library/Developer/Xcode/Archives/2026-01-01/App.xcarchive'), 1_000);
  put(at('.npm/_cacache/content/a'), 1_500);
  put(
    at('Library/Application Support/MobileSync/Backup/abc123/Manifest.db'),
    8_000,
  );
  put(at('Downloads/old.zip'), 1_200);
  put(at('Downloads/new.dmg'), 1_300);
  put(at('.Trash/thrown.txt'), 900);
  mkdirSync(at('.gradle'), { recursive: true });
  // A place that is a link to outside the home folder is never read.
  symlinkSync(outside, at('.gradle/caches'));
  return { home, outside, at };
}

/** A clock 400 days on: everything made now is that old, unless its time
 *  is set later. */
const NOW = Date.now() + 400 * DAY;

function makeTidy(home: string, patch: Partial<DiskTidyDeps> = {}) {
  const trashed: string[] = [];
  let emptied = 0;
  const deps: DiskTidyDeps = {
    home,
    running: () => [],
    own: OWN,
    appName: 'Offlane',
    trash: async (file) => {
      trashed.push(file);
      rmSync(file, { recursive: true, force: true });
    },
    emptyTrash: async () => {
      emptied += 1;
    },
    now: () => NOW,
    ...patch,
  };
  return { tidy: new DiskTidy(deps), trashed, emptied: () => emptied };
}

/** Every thing found, all pages read. */
function everything(tidy: DiskTidy) {
  const all = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const page = tidy.items({ offset, limit: 3 });
    all.push(...page.items);
    offset = page.next;
  }
  return all;
}

const byLabel = (tidy: DiskTidy, label: string) => {
  const found = everything(tidy).find((item) => item.label === label);
  assert.ok(found, label);
  return found;
};

describe('the scan', () => {
  test('finds each rule’s things, with their sizes', async () => {
    const { home, at } = fixture();
    // Downloads: one made recently, by the 400-day clock.
    utimesSync(at('Downloads/new.dmg'), NOW / 1000, (NOW - 10 * DAY) / 1000);
    const { tidy } = makeTidy(home);
    const report = await tidy.scan();
    const group = (rule: string) =>
      report.groups.find((one) => one.rule === rule);

    assert.equal(group('user-caches')?.count, 4);
    assert.equal(
      byLabel(tidy, '~/Library/Caches/com.maker.notes').bytes,
      10_000,
    );
    assert.equal(group('logs')?.count, 2);
    assert.equal(group('xcode-derived-data')?.bytes, 9_000);
    assert.equal(group('xcode-archives')?.count, 1);
    assert.equal(group('package-caches')?.count, 1);
    assert.equal(group('ios-backups')?.count, 1);
    assert.equal(group('ios-backups')?.movableBytes, 0);
    assert.equal(group('trash')?.count, 1);
    assert.equal(byLabel(tidy, '~/.Trash').bytes, 900);
    assert.equal(group('xcode-device-support')?.state, 'empty');
    assert.equal(report.fullDiskAccess, null);
    // Hidden entries aren't listed.
    assert.ok(
      !everything(tidy).some(({ label }) => label.endsWith('.DS_Store')),
    );
    assert.equal(report.count, everything(tidy).length);
  });

  test('Downloads older than the chosen age only', async () => {
    const { home, at } = fixture();
    utimesSync(at('Downloads/new.dmg'), NOW / 1000, (NOW - 10 * DAY) / 1000);
    const { tidy } = makeTidy(home);
    await tidy.scan({ downloadAge: 30 });
    const labels = tidy
      .items({ rule: 'old-downloads' })
      .items.map(({ label }) => label);
    assert.deepEqual(labels, ['~/Downloads/old.zip']);
    // An age not offered is the default.
    assert.equal((await tidy.scan({ downloadAge: 7 })).downloadAge, 90);
  });

  test('a link is counted as itself, never what it points to', async () => {
    const { home } = fixture();
    const { tidy } = makeTidy(home);
    await tidy.scan();
    assert.ok(byLabel(tidy, '~/Library/Caches/linked').bytes < 50_000);
  });

  test('a place that links outside the home folder isn’t read', async () => {
    const { home } = fixture();
    const { tidy } = makeTidy(home);
    const report = await tidy.scan();
    assert.equal(tidy.items({ rule: 'package-caches' }).total, 1);
    assert.ok(
      !everything(tidy).some(({ label }) => label.startsWith('~/.gradle')),
    );
    assert.ok(report.groups.every(({ bytes }) => bytes < 50_000));
  });

  test('what is ticked at first: only what we are sure of', async () => {
    const { home } = fixture();
    const { tidy } = makeTidy(home);
    await tidy.scan();
    assert.equal(byLabel(tidy, '~/Library/Caches/com.other.app').ticked, true);
    assert.equal(byLabel(tidy, '~/.npm/_cacache').ticked, false);
    assert.equal(byLabel(tidy, '~/.npm/_cacache').bytes, 1_500);
    assert.equal(byLabel(tidy, '~/Downloads/old.zip').ticked, false);
    assert.equal(byLabel(tidy, '~/.Trash').ticked, false);
    assert.equal(
      byLabel(tidy, '~/Library/Application Support/MobileSync/Backup/abc123')
        .ticked,
      false,
    );
  });

  test('running apps keep their caches, and Offlane always keeps its own', async () => {
    const { home } = fixture();
    const { tidy } = makeTidy(home, { running: () => [NOTES] });
    await tidy.scan();
    const notes = byLabel(tidy, '~/Library/Caches/com.maker.notes');
    assert.equal(notes.kept, 'running');
    assert.equal(notes.ticked, false);
    assert.equal(
      byLabel(tidy, '~/Library/Logs/com.maker.notes.log').kept,
      'running',
    );
    assert.equal(byLabel(tidy, '~/Library/Caches/Offlane').kept, 'running');
    assert.equal(byLabel(tidy, '~/Library/Caches/com.other.app').kept, null);
  });

  test('Xcode keeps its build output while it runs', async () => {
    const { home } = fixture();
    const { tidy } = makeTidy(home, { running: () => [XCODE] });
    const report = await tidy.scan();
    assert.equal(
      byLabel(tidy, '~/Library/Developer/Xcode/DerivedData/Proj-abc').kept,
      'running',
    );
    assert.equal(
      report.groups.find(({ rule }) => rule === 'xcode-derived-data')
        ?.movableBytes,
      0,
    );
  });

  test('where the running apps can’t be read, no app’s things are ticked', async () => {
    const { home } = fixture();
    for (const running of [
      () => null,
      () => {
        throw new Error('no native part');
      },
    ]) {
      const { tidy } = makeTidy(home, { running });
      await tidy.scan();
      assert.equal(
        byLabel(tidy, '~/Library/Caches/com.other.app').kept,
        'apps-unknown',
      );
      assert.equal(byLabel(tidy, '~/Downloads/old.zip').kept, null);
    }
  });

  test('one scan at a time', async () => {
    const { home } = fixture();
    const { tidy } = makeTidy(home);
    const first = tidy.scan();
    assert.equal(tidy.scan(), first);
    await first;
    assert.notEqual(tidy.scan(), first);
  });

  test('a home folder that isn’t there, or is the whole disk, has nothing', async () => {
    for (const home of [path.join(ROOT, 'missing'), '/', 'relative/home']) {
      const { tidy } = makeTidy(home);
      const report = await tidy.scan();
      assert.equal(report.count, 0, home);
      assert.ok(report.groups.every(({ state }) => state === 'empty'));
    }
  });

  test(
    'private places macOS won’t let be read ask for Full Disk Access',
    // Root reads every folder, whatever its mode.
    { skip: process.getuid?.() === 0 },
    async () => {
      const { home, at } = fixture();
      chmodSync(at('.Trash'), 0o000);
      try {
        const { tidy } = makeTidy(home);
        const report = await tidy.scan();
        assert.equal(
          report.groups.find(({ rule }) => rule === 'trash')?.state,
          'blocked',
        );
        assert.match(report.fullDiskAccess ?? '', /Full Disk Access/);
      } finally {
        chmodSync(at('.Trash'), 0o700);
      }
    },
  );

  test('paging is checked, and an unknown section is refused', async () => {
    const { home } = fixture();
    const { tidy } = makeTidy(home);
    assert.throws(() => tidy.items(), /Nothing has been looked at/);
    await tidy.scan();
    const page = tidy.items({ rule: 'user-caches', limit: 3 });
    assert.equal(page.items.length, 3);
    assert.equal(page.total, 4);
    assert.equal(page.next, 3);
    assert.equal(tidy.items({ rule: 'user-caches', offset: 3 }).next, null);
    // Biggest first.
    assert.equal(page.items[0]?.label, '~/Library/Caches/com.maker.notes');
    for (const bad of [
      { rule: 'everything' },
      { rule: '__proto__' },
      { offset: -1 },
      { offset: 1.5 },
      { offset: '0' },
      { limit: 0 },
      { limit: 201 },
    ]) {
      assert.throws(() => tidy.items(bad), JSON.stringify(bad));
    }
  });

  test('no path is ever given out', async () => {
    const { home } = fixture();
    const { tidy } = makeTidy(home);
    const report = await tidy.scan();
    const said = JSON.stringify([report, everything(tidy)]);
    assert.ok(!said.includes(ROOT));
  });
});

describe('moving to the Trash', () => {
  test('moves what is named, and nothing outside the home folder', async () => {
    const { home, at, outside } = fixture();
    const { tidy, trashed } = makeTidy(home);
    await tidy.scan();
    const ids = everything(tidy)
      .filter(({ ticked }) => ticked)
      .map(({ id }) => id);
    // One not ticked at first, ticked by the person.
    ids.push(byLabel(tidy, '~/.npm/_cacache').id);
    const done = await tidy.moveToTrash(ids);
    assert.equal(done.moved, ids.length);
    assert.equal(done.left, 0);
    assert.match(done.text, /Empty the Trash/);
    assert.ok(trashed.length > 0);
    for (const file of trashed) assert.ok(file.startsWith(`${home}/`), file);
    assert.ok(!existsSync(at('Library/Caches/com.other.app')));
    // The link went, never what it points to.
    assert.ok(existsSync(path.join(outside, 'big.bin')));
    // Downloads weren't ticked, so they stay.
    assert.ok(existsSync(at('Downloads/old.zip')));
    // The report is as it is now.
    // Only Offlane's own cache is left.
    const caches = tidy
      .report()
      ?.groups.find(({ rule }) => rule === 'user-caches');
    assert.equal(caches?.count, 1);
    assert.equal(caches?.bytes, 3_000);
    assert.ok(existsSync(at('Library/Caches/Offlane/own')));
    assert.deepEqual(
      tidy.items({ rule: 'package-caches' }).items.map(({ label }) => label),
      [],
    );
    assert.ok(!existsSync(at('.npm/_cacache')));
  });

  test('backups and the Trash itself are never moved', async () => {
    const { home, at } = fixture();
    const { tidy, trashed } = makeTidy(home);
    await tidy.scan();
    const ids = [
      byLabel(tidy, '~/Library/Application Support/MobileSync/Backup/abc123')
        .id,
      byLabel(tidy, '~/.Trash').id,
    ];
    const done = await tidy.moveToTrash(ids);
    assert.deepEqual([done.moved, done.left], [0, 2]);
    assert.deepEqual(trashed, []);
    assert.ok(existsSync(at('.Trash/thrown.txt')));
  });

  test('an app opened since the scan keeps its cache', async () => {
    const { home, at } = fixture();
    let running: KeptApp[] = [];
    const { tidy, trashed } = makeTidy(home, { running: () => running });
    await tidy.scan();
    const id = byLabel(tidy, '~/Library/Caches/com.maker.notes').id;
    running = [NOTES];
    const done = await tidy.moveToTrash([id]);
    assert.deepEqual([done.moved, done.left], [0, 1]);
    assert.deepEqual(trashed, []);
    assert.ok(existsSync(at('Library/Caches/com.maker.notes')));
  });

  test('nothing an app uses is moved once the running apps can’t be read', async () => {
    const { home } = fixture();
    let running: KeptApp[] | null = [];
    const { tidy, trashed } = makeTidy(home, { running: () => running });
    await tidy.scan();
    const id = byLabel(tidy, '~/Library/Caches/com.other.app').id;
    running = null;
    assert.equal((await tidy.moveToTrash([id])).left, 1);
    assert.deepEqual(trashed, []);
  });

  test('a download changed since the scan stays', async () => {
    const { home, at } = fixture();
    const { tidy, trashed } = makeTidy(home);
    await tidy.scan();
    const id = byLabel(tidy, '~/Downloads/old.zip').id;
    utimesSync(at('Downloads/old.zip'), NOW / 1000, (NOW - DAY) / 1000);
    assert.equal((await tidy.moveToTrash([id])).left, 1);
    assert.deepEqual(trashed, []);
  });

  test('a folder swapped for a link since the scan is left alone', async () => {
    const { home, at, outside } = fixture();
    const { tidy, trashed } = makeTidy(home);
    await tidy.scan();
    const id = byLabel(tidy, '~/Library/Logs/Other').id;
    // The Logs folder now points outside, where an "Other" waits.
    put(path.join(outside, 'Other/keep.txt'));
    renameSync(at('Library/Logs'), at('Library/Logs-was'));
    symlinkSync(outside, at('Library/Logs'));
    assert.equal((await tidy.moveToTrash([id])).left, 1);
    assert.deepEqual(trashed, []);
    assert.ok(existsSync(path.join(outside, 'Other/keep.txt')));
  });

  test('something gone since the scan is passed over quietly', async () => {
    const { home, at } = fixture();
    const { tidy, trashed } = makeTidy(home);
    await tidy.scan();
    const id = byLabel(tidy, '~/Library/Caches/com.other.app').id;
    rmSync(at('Library/Caches/com.other.app'), { recursive: true });
    assert.deepEqual(
      [
        (await tidy.moveToTrash([id])).moved,
        (await tidy.moveToTrash([id])).left,
      ],
      [0, 1],
    );
    assert.deepEqual(trashed, []);
  });

  test('ids from another scan, unknown ids and bad arguments are refused', async () => {
    const { home } = fixture();
    const { tidy, trashed } = makeTidy(home);
    await assert.rejects(tidy.moveToTrash([]), /Nothing has been looked at/);
    await tidy.scan();
    const old = byLabel(tidy, '~/Library/Caches/com.other.app').id;
    await tidy.scan();
    assert.equal((await tidy.moveToTrash([old, 'nope', '../x'])).left, 3);
    assert.deepEqual(trashed, []);
    for (const bad of [
      'id',
      [1],
      [null],
      { 0: 'x' },
      null,
      Array.from({ length: 10_001 }, () => 'x'),
    ]) {
      await assert.rejects(tidy.moveToTrash(bad), /can’t be moved/);
    }
  });

  test('what the Trash wouldn’t take stays, and is counted', async () => {
    const { home } = fixture();
    const { tidy } = makeTidy(home, {
      trash: () => Promise.reject(new Error('no')),
    });
    await tidy.scan();
    const id = byLabel(tidy, '~/Library/Caches/com.other.app').id;
    const done = await tidy.moveToTrash([id]);
    assert.deepEqual([done.moved, done.left], [0, 1]);
    assert.equal(
      done.text,
      'Nothing was moved to the Trash. 1 couldn’t be moved.',
    );
  });

  test('Empty Trash is asked of the system, and the Trash then shows empty', async () => {
    const { home } = fixture();
    const { tidy, emptied } = makeTidy(home);
    await tidy.scan();
    await tidy.emptyTrash();
    assert.equal(emptied(), 1);
    const trash = tidy.report()?.groups.find(({ rule }) => rule === 'trash');
    assert.deepEqual([trash?.count, trash?.state], [0, 'empty']);
  });
});

describe('the Offlane folder', () => {
  test('is never listed, nor anything in it', async () => {
    const { home, at } = fixture();
    // An Offlane folder put in Downloads, with a result of the person's
    // in its data folder, beside an old download of theirs.
    put(at('Downloads/Offlane/support/settings.json'), 100);
    put(at('Downloads/Offlane/data/clip.mp4'), 100);
    const inUse = new OfflaneFolderInUse();
    await inUse.use(at('Downloads/Offlane'), async () => {});
    const { tidy, trashed } = makeTidy(home, { leftAlone: inUse.leftAlone });
    await tidy.scan();
    const labels = tidy
      .items({ rule: 'old-downloads' })
      .items.map(({ label }) => label);
    assert.deepEqual(labels.sort(), [
      '~/Downloads/new.dmg',
      '~/Downloads/old.zip',
    ]);

    assert.ok(
      !everything(tidy).some(({ label }) => label.includes('Offlane/')),
    );
    assert.deepEqual(trashed, []);
  });

  test('chosen between the scan and the move, it stays where it is', async () => {
    const { home, at } = fixture();
    put(at('Downloads/Offlane/support/settings.json'), 100);
    const inUse = new OfflaneFolderInUse();
    const { tidy, trashed } = makeTidy(home, { leftAlone: inUse.leftAlone });
    await tidy.scan();
    const offlane = byLabel(tidy, '~/Downloads/Offlane');
    const old = byLabel(tidy, '~/Downloads/old.zip');
    await inUse.use(at('Downloads/Offlane'), async () => {});
    const moved = await tidy.moveToTrash([offlane.id, old.id]);
    assert.equal(moved.moved, 1);
    assert.equal(moved.left, 1);
    assert.deepEqual(trashed, [at('Downloads/old.zip')]);
    assert.ok(existsSync(at('Downloads/Offlane/support/settings.json')));
  });
});
