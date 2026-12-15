// SPDX-License-Identifier: GPL-3.0-or-later
// A file the core keeps is never read as empty and written over. One in a
// newer form is left byte for byte as it was, through a start, a change and
// a quit, and the person is told once; one cut short or empty is set aside
// as it was before anything takes its place. Each store is run as the core
// runs it, on a temporary folder.

import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';

import sharp from 'sharp';

import { AgendaStore } from '../../src/agenda/store';
import { EventAlerts } from '../../src/agenda/alerts';
import { BreakNudges } from '../../src/breaks/nudges';
import { CaptureStore } from '../../src/capture/store';
import { GrantStore } from '../../src/grants/store';
import { LauncherDatabase } from '../../src/launcher/database';
import {
  EDGE_TRAY_FILE,
  type KeySealer,
  SHELF_FILE,
} from '../../src/launcher/db';
import type { NoteWindow } from '../../src/launcher/notify';
import { LauncherStore } from '../../src/launcher/store';
import { NotesFolder } from '../../src/notes/folder';
import { ProjectStore } from '../../src/projects/store';
import { EdgeTrayFile } from '../../src/launcher/edgeTrayFile';
import { ShelfFile } from '../../src/launcher/shelfFile';
import { reencodePng, SignatureStore } from '../../src/pdf/signatures';
import { emptyState, RulesFile } from '../../src/rules/file';
import { Tweaks } from '../../src/tweaks';
import type { TweakModule } from '../../src/tweaks';
import { JsonFile } from '../../src/storage/json-file';
import {
  HELD_CHANGE,
  judgeSealed,
  judgeText,
  judgeValue,
  newerFiles,
  openKeptSync,
  sealedNewer,
} from '../../src/storage/kept';
import { SettingsStore } from '../../src/storage/settings';
import { ToolSettings } from '../../src/storage/tool-settings';
import { markUsageAsked, readConsent } from '../../src/usage/consent';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'offlane-kept-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const newDir = () => {
  const dir = path.join(root, String((dirs += 1)));
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** Each test starts with nobody told of anything, and notes who is. */
let told = 0;
beforeEach(() => {
  newerFiles.reset();
  told = 0;
  newerFiles.listen(() => {
    told += 1;
  });
});

describe('telling a kept file’s form', () => {
  test('a form it knows is read, a newer one is told apart', () => {
    assert.deepEqual(judgeValue({ v: 1, a: 2 }, { marker: 'v' }), {
      state: 'read',
      value: { v: 1, a: 2 },
    });
    assert.equal(judgeValue({ v: 2 }, { marker: 'v' }).state, 'newer');
    assert.equal(
      judgeValue({ version: 3 }, { marker: 'version' }).state,
      'newer',
    );
    assert.equal(judgeValue({ v: 2 }, { marker: 'v', known: 2 }).state, 'read');
    // Every file can say what a reader must know, numbered or not.
    assert.equal(judgeValue({ needs: 2 }).state, 'newer');
    assert.equal(
      judgeValue({ v: 1, needs: 2 }, { marker: 'v' }).state,
      'newer',
    );
    assert.equal(judgeValue({ needs: 1, a: 1 }).state, 'read');
  });

  test('what isn’t one of its forms can’t be read', () => {
    for (const value of [null, 3, 'text', [], { v: 0 }, { v: '2' }, {}]) {
      assert.equal(
        judgeValue(value, { marker: 'v' }).state,
        'unreadable',
        JSON.stringify(value),
      );
    }
    // Numbers that aren't whole counts say nothing of a form.
    assert.equal(judgeValue({ needs: 2.5 }).state, 'read');
    assert.equal(judgeValue({ needs: -1 }).state, 'read');
    for (const text of ['', ' ', '{"v":1', 'not json', '{"v":1}x']) {
      assert.equal(judgeText(text, { marker: 'v' }).state, 'unreadable', text);
    }
  });

  test('a list is a list, or an object that says it is newer', () => {
    assert.equal(judgeValue([1], { shape: 'list' }).state, 'read');
    assert.equal(judgeValue({ needs: 2 }, { shape: 'list' }).state, 'newer');
    assert.equal(judgeValue({ a: 1 }, { shape: 'list' }).state, 'unreadable');
  });

  test('a sealed file says its sealing in its first byte', () => {
    const unseal = (data: Uint8Array) => Buffer.from(data.subarray(1));
    const sealed = (first: number, text: string) =>
      Buffer.concat([Buffer.of(first), Buffer.from(text)]);
    assert.equal(sealedNewer(sealed(2, '')), true);
    assert.equal(sealedNewer(sealed(1, '')), false);
    // A byte no sealing of ours would start with is damage.
    assert.equal(sealedNewer(Buffer.from('not sealed')), false);
    assert.equal(sealedNewer(Buffer.alloc(0)), false);
    assert.equal(judgeSealed(sealed(2, 'x'), unseal).state, 'newer');
    assert.equal(
      judgeSealed(sealed(1, '{"v":2}'), unseal, { marker: 'v' }).state,
      'newer',
    );
    assert.equal(
      judgeSealed(sealed(1, '{"v":1}'), unseal, { marker: 'v' }).state,
      'read',
    );
    const refused = () => {
      throw new Error('Not sealed content');
    };
    assert.equal(judgeSealed(sealed(1, '{}'), refused).state, 'unreadable');
  });
});

describe('reading a kept file', () => {
  test('a newer one is left as it is, and told of once', () => {
    const dir = newDir();
    const a = path.join(dir, 'a.json');
    const b = path.join(dir, 'b.json');
    writeFileSync(a, '{"v":2}');
    writeFileSync(b, '{"needs":5}');
    assert.equal(openKeptSync(a, { marker: 'v' }).state, 'held');
    assert.equal(openKeptSync(b).state, 'held');
    assert.equal(openKeptSync(a, { marker: 'v' }).state, 'held');
    assert.equal(told, 1);
    assert.equal(newerFiles.list().length, 2);
    assert.deepEqual(readdirSync(dir).sort(), ['a.json', 'b.json']);
  });

  test('those found before anyone listens are told when someone does', () => {
    newerFiles.reset();
    const dir = newDir();
    writeFileSync(path.join(dir, 'a.json'), '{"needs":2}');
    openKeptSync(path.join(dir, 'a.json'));
    let later = 0;
    newerFiles.listen(() => {
      later += 1;
    });
    assert.equal(later, 1);
  });

  test('one that can’t be read is set aside as it was', () => {
    const dir = newDir();
    const file = path.join(dir, 'a.json');
    writeFileSync(file, '{"v":1,"cut');
    assert.equal(
      openKeptSync(file, { marker: 'v' }, () => 42).state,
      'setAside',
    );
    assert.deepEqual(readdirSync(dir), ['a.json.unreadable-42']);
    assert.equal(
      readFileSync(path.join(dir, 'a.json.unreadable-42'), 'utf8'),
      '{"v":1,"cut',
    );
    assert.equal(told, 0);
  });

  test('one that isn’t there is missing, and one in a file’s place too', () => {
    const dir = newDir();
    assert.equal(openKeptSync(path.join(dir, 'none.json')).state, 'missing');
    writeFileSync(path.join(dir, 'blocker'), 'x');
    assert.equal(
      openKeptSync(path.join(dir, 'blocker', 'a.json')).state,
      'missing',
    );
  });

  test('one the disk refuses is held, never written over', () => {
    const dir = newDir();
    // A folder where the file should be can't be read as one.
    mkdirSync(path.join(dir, 'a.json'));
    const file = new JsonFile<{ a: number }>(path.join(dir, 'a.json'), 0);
    assert.deepEqual(file.read({ a: 0 }), { a: 0 });
    assert.equal(file.held, true);
    file.write({ a: 1 });
    file.flush();
    assert.deepEqual(readdirSync(path.join(dir, 'a.json')), []);
  });
});

/** A sealer whose sealing is plain to see: tests need no Keychain. */
const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(text).reverse(),
  decrypt: async (data) => Buffer.from(data).reverse().toString(),
};

const noteWindow = (): NoteWindow =>
  ({
    on: () => {},
    show: () => {},
    close: () => {},
  }) as unknown as NoteWindow;

const never = () => ({ stop: () => {} });

/** A picture of a signature: a dark stroke on a clear sheet. */
const signaturePng = () =>
  sharp({
    create: {
      width: 300,
      height: 100,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([
      {
        input: {
          create: {
            width: 150,
            height: 10,
            channels: 4,
            background: { r: 10, g: 20, b: 120, alpha: 1 },
          },
        },
        top: 50,
        left: 75,
      },
    ])
    .png()
    .toBuffer();

/** A kept file, and how the core starts, changes and quits what keeps it. */
interface Kept {
  name: string;
  /** Where the file is, in a store's folder. */
  file: (dir: string) => string;
  /** Its contents as a newer Offlane would save them. */
  newer: string | Buffer;
  /** A start, a change and a quit, as the core does them. */
  cycle: (dir: string) => Promise<void>;
}

const KEPT: Kept[] = [
  {
    name: 'settings.json',
    file: (dir) => path.join(dir, 'settings.json'),
    newer: '{"needs":2,"maxConcurrent":5,"somethingNew":true}',
    cycle: async (dir) => {
      const store = new SettingsStore(path.join(dir, 'settings.json'), dir);
      store.update({ maxConcurrent: 4 });
      store.flush();
    },
  },
  {
    name: 'tool-settings.json',
    file: (dir) => path.join(dir, 'tool-settings.json'),
    newer: '{"v":2,"tools":{"trim-video":{"a":1}}}',
    cycle: async (dir) => {
      const store = new ToolSettings(path.join(dir, 'tool-settings.json'), {
        launchOf: () => undefined,
        optionsOf: () => undefined,
      });
      store.clear();
      store.flush();
    },
  },
  {
    name: 'launcher.json',
    file: (dir) => path.join(dir, 'launcher.json'),
    newer: '{"v":2,"quicklinks":[{"id":"x"}]}',
    cycle: async (dir) => {
      const store = new LauncherStore(path.join(dir, 'launcher.json'));
      store.recordUse('app:com.example.app', 'ex');
      store.flush();
    },
  },
  {
    name: 'core/grants.json',
    file: (dir) => path.join(dir, 'core', 'grants.json'),
    newer: '{"version":2,"grants":[{"id":"x"}]}',
    cycle: async (dir) => {
      const store = new GrantStore({
        file: path.join(dir, 'core', 'grants.json'),
        sweepMs: 0,
      });
      try {
        store.create({
          name: `App ${(dirs += 1)}`,
          scopes: ['catalog.read'],
          tools: [],
          folders: [],
          outputs: 'subfolder',
          expiresAt: null,
        });
      } finally {
        store.close();
      }
    },
  },
  {
    name: 'agenda.json',
    file: (dir) => path.join(dir, 'agenda.json'),
    newer: '{"v":2,"calendars":["A"]}',
    cycle: async (dir) => {
      const store = new AgendaStore(path.join(dir, 'agenda.json'));
      await store.choice();
      await store.setChoice(['B']);
    },
  },
  {
    name: 'agenda-alerts.json',
    file: (dir) => path.join(dir, 'agenda-alerts.json'),
    newer: '{"v":2,"on":true}',
    cycle: async (dir) => {
      const alerts = new EventAlerts({
        file: path.join(dir, 'agenda-alerts.json'),
        agenda: { week: async () => ({ access: 'allowed', events: [] }) },
        make: noteWindow,
        open: async () => {},
        record: () => {},
        every: never,
      } as unknown as ConstructorParameters<typeof EventAlerts>[0]);
      await alerts.start();
      await alerts.set({ on: false, menuBar: false });
      alerts.close();
    },
  },
  {
    name: 'breaks.json',
    file: (dir) => path.join(dir, 'breaks.json'),
    newer: '{"v":2,"on":true}',
    cycle: async (dir) => {
      const nudges = new BreakNudges({
        file: path.join(dir, 'breaks.json'),
        idleMs: () => 0,
        hold: async () => null,
        make: noteWindow,
        every: never,
      });
      await nudges.start();
      await nudges.set({ on: false });
      nudges.close();
    },
  },
  {
    name: 'notes.json',
    file: (dir) => path.join(dir, 'notes.json'),
    newer: '{"v":2,"folder":"/elsewhere"}',
    cycle: async (dir) => {
      const notes = path.join(dir, 'Notes');
      mkdirSync(notes, { recursive: true });
      const folder = new NotesFolder({
        file: path.join(dir, 'notes.json'),
        home: dir,
      });
      await folder.state();
      await folder.choose(notes, null);
    },
  },
  {
    name: 'captures/captures.json',
    file: (dir) => path.join(dir, 'captures', 'captures.json'),
    newer: '{"v":2,"captures":[{"id":"x","file":"x.png"}]}',
    cycle: async (dir) => {
      const store = new CaptureStore(path.join(dir, 'captures'));
      await store.load();
      await store.setLastArea({ display: 1, rect: [0, 0, 10, 10] });
      await store.sweep(Date.now(), new Set());
    },
  },
  {
    name: 'usage/consent.json',
    file: (dir) => path.join(dir, 'usage', 'consent.json'),
    newer: '{"needs":2,"on":true,"asked":true}',
    cycle: async (dir) => {
      const usage = path.join(dir, 'usage');
      await readConsent(usage);
      await markUsageAsked(usage);
    },
  },
  {
    name: 'tweaks.json',
    file: (dir) => path.join(dir, 'tweaks.json'),
    newer: '{"v":2,"tweaks":{"a":{"on":true}}}',
    cycle: async (dir) => {
      const tweaks = new Tweaks({
        file: path.join(dir, 'tweaks.json'),
        need: () => 'granted',
        macos: () => '15.0',
        log: () => {},
      });
      tweaks.add({
        spec: {
          id: 'a',
          group: 'everyday',
          title: 'A Tweak',
          detail: 'Does a thing.',
          needs: [],
        },
        start: () => {},
        stop: () => {},
      } as unknown as TweakModule);
      await tweaks.start();
      await tweaks.set({ id: 'a', on: true });
      await tweaks.stop();
    },
  },
  {
    name: 'launcher/edge-tray (sealed)',
    file: (dir) => path.join(dir, 'edge-tray'),
    newer: Buffer.concat([Buffer.of(2), Buffer.alloc(64, 5)]),
    cycle: async (dir) => {
      const database = new LauncherDatabase({ dir, sealer });
      const file = new EdgeTrayFile({ dir, database });
      const items = await file.read();
      await file.write([
        ...items,
        {
          id: `item${(dirs += 1)}`,
          path: '/Users/someone/a.txt',
          folder: false,
          added: 1_700_000_000_000,
          dev: '1',
          ino: String(dirs),
        },
      ]);
    },
  },
  {
    name: 'signatures/index (sealed)',
    file: (dir) => path.join(dir, 'signatures', 'index'),
    newer: Buffer.concat([Buffer.of(2), Buffer.alloc(64, 3)]),
    cycle: async (dir) => {
      const store = new SignatureStore({
        dir: path.join(dir, 'signatures'),
        sealer: {
          available: async () => true,
          encrypt: async (text) => Buffer.from(text).reverse(),
          decrypt: async (data) => Buffer.from(data).reverse().toString(),
        },
        reencode: reencodePng,
      });
      await store.list();
      await store.add({
        label: 'Me',
        kind: 'drawn',
        png: await signaturePng(),
        keep: true,
      });
    },
  },
  {
    name: 'launcher/folder-rules (sealed)',
    file: (dir) => path.join(dir, 'folder-rules'),
    newer: Buffer.concat([Buffer.of(2), Buffer.alloc(64, 7)]),
    cycle: async (dir) => {
      const database = new LauncherDatabase({ dir, sealer });
      const file = new RulesFile({ dir, database });
      await file.read();
      await file.write({ ...emptyState(), paused: true });
    },
  },
  {
    name: 'launcher/projects (sealed)',
    file: (dir) => path.join(dir, 'projects'),
    newer: Buffer.concat([Buffer.of(3), Buffer.alloc(64, 9)]),
    cycle: async (dir) => {
      const database = new LauncherDatabase({ dir, sealer });
      const store = new ProjectStore({ dir, database });
      await store.list();
      await store.save({ name: `Project ${(dirs += 1)}` });
    },
  },
];

/** The copies of `file` set aside beside it, by name. */
const asideOf = (file: string) =>
  readdirSync(path.dirname(file)).filter((name) =>
    name.startsWith(`${path.basename(file)}.unreadable-`),
  );

/** Runs a cycle where a change may be refused, as one is while a newer
 *  file is held: what is checked is the disk, not the answer. */
const cycleHeld = (kept: Kept, dir: string) =>
  kept.cycle(dir).catch((error: unknown) => {
    const message = (error as Error).message;
    // Refusals that say why in plain words; anything else is a failure.
    if (message !== HELD_CHANGE && !/connected apps/.test(message)) {
      throw error;
    }
  });

describe('every kept file, through a start, a change and a quit', () => {
  for (const kept of KEPT) {
    describe(kept.name, () => {
      test('a newer one is left byte for byte, and told of once', async () => {
        const dir = newDir();
        // A whole one first, as an earlier run of this Offlane left it.
        await kept.cycle(dir);
        const file = kept.file(dir);
        writeFileSync(file, kept.newer);
        const before = readFileSync(file);
        await cycleHeld(kept, dir);
        await cycleHeld(kept, dir);
        assert.deepEqual(readFileSync(file), before);
        assert.deepEqual(asideOf(file), []);
        assert.equal(told, 1);
      });

      for (const [damage, cut] of [
        ['cut short', (whole: Buffer) => whole.subarray(0, whole.length / 2)],
        ['empty', () => Buffer.alloc(0)],
      ] as const) {
        test(`one ${damage} is set aside as it was before it is written`, async () => {
          const dir = newDir();
          await kept.cycle(dir);
          const file = kept.file(dir);
          const broken = cut(readFileSync(file));
          writeFileSync(file, broken);
          await kept.cycle(dir);
          const aside = asideOf(file);
          assert.equal(aside.length, 1, aside.join());
          assert.deepEqual(
            readFileSync(path.join(path.dirname(file), aside[0])),
            broken,
          );
          assert.equal(told, 0);
        });
      }
    });
  }
});

describe('a kept list', () => {
  test('a newer one is left as it is; one cut short is set aside', () => {
    const dir = newDir();
    const file = path.join(dir, 'jobs.json');
    const cycle = () => {
      const kept = new JsonFile<number[]>(file, 0, { shape: 'list' });
      const list = kept.read([]);
      kept.write([...list, list.length]);
      kept.flush();
      return list;
    };
    cycle();
    assert.deepEqual(cycle(), [0]);
    writeFileSync(file, '{"needs":2,"jobs":[]}');
    assert.deepEqual(cycle(), []);
    assert.equal(readFileSync(file, 'utf8'), '{"needs":2,"jobs":[]}');
    assert.equal(told, 1);
    writeFileSync(file, '[0,');
    assert.deepEqual(cycle(), []);
    assert.deepEqual(asideOf(file).length, 1);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [0]);
  });
});

describe('saved signatures', () => {
  test('one sealed in a newer way keeps every one where it is', async () => {
    const dir = path.join(newDir(), 'signatures');
    const make = () =>
      new SignatureStore({
        dir,
        sealer: {
          available: async () => true,
          encrypt: async (text) => Buffer.from(text).reverse(),
          decrypt: async (data) => Buffer.from(data).reverse().toString(),
        },
        reencode: reencodePng,
      });
    const png = await signaturePng();
    for (const label of ['First', 'Second']) {
      await make().add({ label, kind: 'drawn', png, keep: true });
    }
    const sig = readdirSync(dir).find((name) => name.endsWith('.sig'));
    assert.ok(sig);
    const newer = Buffer.concat([Buffer.of(2), Buffer.alloc(80, 1)]);
    writeFileSync(path.join(dir, sig), newer);
    const before = new Map(
      readdirSync(dir).map((name) => [
        name,
        readFileSync(path.join(dir, name)),
      ]),
    );
    const store = make();
    const listed = await store.list();
    assert.equal(listed.keeps, false);
    await store.add({ label: 'Third', kind: 'drawn', png, keep: true });
    const later = new Map(
      readdirSync(dir).map((name) => [
        name,
        readFileSync(path.join(dir, name)),
      ]),
    );
    assert.deepEqual(later, before);
    assert.equal(told, 1);
  });
});

describe('a newer file the launcher’s reset deleted', () => {
  test('no longer holds back what is kept after it', async () => {
    const dir = newDir();
    const database = new LauncherDatabase({ dir, sealer });
    const shelf = new ShelfFile({ dir, database });
    const tray = new EdgeTrayFile({ dir, database });
    const newer = Buffer.concat([Buffer.of(2), Buffer.alloc(64, 5)]);
    writeFileSync(path.join(dir, SHELF_FILE), newer);
    writeFileSync(path.join(dir, EDGE_TRAY_FILE), newer);
    assert.equal(await shelf.read(), null);
    assert.deepEqual(await tray.read(), []);
    await assert.rejects(
      shelf.write({ v: 1, at: 1, front: '', apps: [] }),
      new RegExp(HELD_CHANGE),
    );
    // Resetting the launcher deletes both, so nothing newer is left to
    // keep: what is put on the shelf or in the tray after it is kept.
    await database.erase();
    await shelf.write({ v: 1, at: 1, front: '', apps: [] });
    // An empty shelf reads as none, so the disk is what says it was kept.
    assert.notDeepEqual(readFileSync(path.join(dir, SHELF_FILE)), newer);
    const item = {
      id: 'item1',
      path: '/Users/someone/a.txt',
      folder: false,
      added: 1_700_000_000_000,
      dev: '1',
      ino: '1',
    };
    await tray.write([item]);
    assert.deepEqual(
      (await tray.read()).map(({ id }) => id),
      ['item1'],
    );
  });
});
