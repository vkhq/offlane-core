// SPDX-License-Identifier: GPL-3.0-or-later
// History in the Offlane folder, with a real temporary folder, a real
// History database and the folder's real owner: one locked file for each
// day, paths as places, what is never saved, removing and clearing, and a
// folder taken in on a Mac with another user name. A stop is made by
// leaving a run where it is: its clock never moves again, and a new run
// opens the same database, notes and folder. The folder's path is always
// given, so no test can reach a real one.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  symlink,
  truncate,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, test } from 'node:test';

import type { Fields } from '../../../shared/folder/envelope';
import {
  CLEARED_IN_FOLDER,
  dayOf,
  dayToSave,
} from '../../../shared/folder/history';
import { KEY_LOCK, QUIT_SAVE_MS } from '../../../shared/folder/saving';
import { FolderCatalogue } from '../../../src/folder/catalogue';
import { FolderError } from '../../../src/folder/disk';
import { HistoryInFolder } from '../../../src/folder/history';
import { FolderInStep, REMOVING_FILE } from '../../../src/folder/inStep';
import { FOLDER_KEY_BYTES, lockFolderKey } from '../../../src/folder/key';
import { makeFolder } from '../../../src/folder/place';
import { FolderSaver, filePath } from '../../../src/folder/saver';
import { type FolderWriter, folderOps } from '../../../src/folder/writer';
import type { KeySealer } from '../../../src/launcher/db';
import type { Clock } from '../../../src/launcher/scheduler';
import { sessionMethods } from '../../../src/methods/sessions';
import {
  addStorageMethods,
  FOLDER_LET_GO_KEPT,
  FOLDER_LET_GO_TRASHED,
} from '../../../src/methods/storage';
import { Registry } from '../../../src/api/registry';
import { OfflaneFolderInUse } from '../../../src/folder/inUse';
import { StorageInventory } from '../../../src/storage/inventory';
import { localOwner } from '../../../shared/core/owner';
import { scopesFor } from '../../../shared/core/principal';
import { SessionStore } from '../../../src/storage/sessions';
import { refreshThumbnails } from '../../../src/thumbnails';
import type { SessionInput } from '../../../shared/types';

const MAC = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const PASSWORD = 'correct horse battery';

/** A clock that moves only when told. */
class FakeClock implements Clock {
  at = Date.UTC(2026, 11, 15, 9, 0, 0);
  readonly timers = new Set<{ due: number; run: () => void }>();
  now = () => this.at;
  wait = (ms: number, then: () => void) => {
    const timer = { due: this.at + ms, run: then };
    this.timers.add(timer);
    return () => {
      this.timers.delete(timer);
    };
  };
  advance(ms: number) {
    this.at += ms;
    for (const timer of Array.from(this.timers)) {
      if (timer.due > this.at) continue;
      this.timers.delete(timer);
      timer.run();
    }
  }
}

const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(`sealed:${text}`, 'utf8'),
  decrypt: async (data) => data.toString('utf8').slice(7),
};

let base: string;
let root: string;
let notes: string;
let home: string;
let folderId: string;
let key: Buffer;
let runs: { saver: FolderSaver; clock: FakeClock; store: SessionStore }[] = [];

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'offlane-hist-')));
  root = path.join(base, 'Offlane');
  notes = path.join(base, 'notes');
  home = path.join(base, 'home');
  await mkdir(home);
  folderId = (await makeFolder(root, { writtenBy: '1.0.0' })).id;
  // The folder has a password, and this Mac keeps its key: History is
  // locked, and saved only then.
  key = randomBytes(FOLDER_KEY_BYTES);
  const lock = await lockFolderKey(key, PASSWORD, folderId, 10);
  const own = path.join(root, 'support', 'folder.json');
  const fields = JSON.parse(await readFile(own, 'utf8')) as Fields;
  await writeFile(own, JSON.stringify({ ...fields, [KEY_LOCK]: lock }));
});

afterEach(async () => {
  for (const { saver, clock } of runs) {
    const stopping = saver.stop();
    clock.advance(QUIT_SAVE_MS);
    await stopping;
  }
  for (const { store } of runs) {
    try {
      store.close();
    } catch {
      // Closed by the test already.
    }
  }
  runs = [];
  await rm(base, { recursive: true, force: true });
});

const dbFile = () => path.join(base, 'sessions.db');

/** One run of the core: its own clock, owner, catalogue and History. */
function run(
  more: {
    db?: string;
    home?: string;
    keyHere?: boolean;
    join?: boolean;
    wrap?: (writer: FolderWriter) => FolderWriter;
    /** History's database as the adapter sees it, to stop part way. */
    over?: (store: SessionStore) => SessionStore;
  } = {},
) {
  const clock = new FakeClock();
  const catalogue = new FolderCatalogue(notes);
  const ops = folderOps(root);
  // Each day's file opened, by its path.
  const opened: string[] = [];
  const counted: FolderWriter = {
    ...ops,
    load: (relative, sealing) => {
      if (relative.includes('/history/')) opened.push(relative);
      return ops.load(relative, sealing);
    },
  };
  const saver = new FolderSaver({
    root,
    notes,
    writer: more.wrap ? more.wrap(counted) : counted,
    macId: async () => MAC,
    macKey: {
      read: async (id) =>
        id === folderId && more.keyHere !== false ? key : null,
    },
    sealer,
    clock,
    inStep: catalogue,
  });
  const inStep = new FolderInStep({ saver, catalogue, notes });
  const store = new SessionStore(more.db ?? dbFile(), {
    secretKeys: (toolId) => (toolId === 'unzip' ? ['password'] : []),
    now: tick,
  });
  runs.push({ saver, clock, store });
  const told = { pages: 0 };
  const history = new HistoryInFolder({
    store: more.over ? more.over(store) : store,
    home: more.home ?? home,
    changed: () => {
      told.pages += 1;
    },
  });
  if (more.join !== false) {
    history.join({
      inStep,
      folder: root,
      folderId,
      runEnded: () => saver.runEnded('history'),
    });
  }
  return { clock, saver, inStep, store, history, told, opened };
}

/** Lets the owner write what waits, and settles. */
async function settle(each: ReturnType<typeof run>) {
  await each.history.idle();
  await each.inStep.idle();
  each.clock.advance(60_000);
  await each.saver.idle();
  await each.inStep.idle();
  // A day found empty as it was saved is deleted after, by History, at
  // the owner's pace.
  await each.history.idle();
  await each.inStep.idle();
  each.clock.advance(60_000);
  await each.saver.idle();
  await each.inStep.idle();
}

const fileOf = (day: string) =>
  path.join(root, ...filePath('history', day)!.split('/'));

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

/** A day's file, opened with the folder's key. */
async function dayIn(day: string): Promise<Fields | null> {
  const loaded = await folderOps(root).load(filePath('history', day)!, {
    key,
    kind: 'history',
    id: day,
  });
  if (loaded.status === 'missing') return null;
  assert.equal(loaded.status, 'ok', `${day} opens`);
  if (loaded.status !== 'ok') return null;
  return (JSON.parse(loaded.text) as Fields).value as Fields;
}

const idsIn = async (day: string) =>
  ((await dayIn(day))?.sessions as Fields[] | undefined)?.map(
    (each) => each.id,
  ) ?? null;

/** A day's file as another Mac would have written it. */
async function plant(day: string, value: Fields) {
  const fields = {
    kind: 'history',
    id: day,
    format: 1,
    needs: 1,
    changed: 5,
    value,
  };
  await folderOps(root).save(
    filePath('history', day)!,
    JSON.stringify(fields),
    { key, kind: 'history', id: day, format: 1, needs: 1 },
  );
}

function input(over: Partial<SessionInput> = {}): SessionInput {
  return {
    id: randomUUID(),
    toolId: 'compress-video',
    title: 'film.mp4',
    summary: 'Smaller',
    meta: {},
    state: '{}',
    ...over,
  };
}

/** History's time: noon on one day, a ms further at each look, so tests
 *  never cross midnight. */
const NOON = Date.UTC(2026, 11, 15, 12);
let ticks = 0;
const tick = () => NOON + (ticks += 1);
const today = () => dayOf(NOON);

describe('a day of History in the folder', () => {
  test('one locked file for the day, written a minute after a change', async () => {
    const each = run();
    await each.inStep.start();
    const id = randomUUID();
    each.store.save(input({ id, title: 'Holiday film' }));
    await each.inStep.idle();
    each.clock.advance(30_000);
    await each.saver.idle();
    assert.equal(await exists(fileOf(today())), false, 'waits a minute');
    await settle(each);
    assert.deepEqual(await idsIn(today()), [id]);
    // Locked: nothing in it can be read without the key.
    const raw = await readFile(fileOf(today()));
    assert.equal(raw.includes('Holiday film'), false);
    assert.equal(raw.includes(id), false);
  });

  test('the files a session names, and its results, are saved as places', async () => {
    const each = run();
    await each.inStep.start();
    const dropped = path.join(home, 'Movies', 'film.mp4');
    const saved = each.store.addFile(dropped, {
      name: 'film.mp4',
      size: 10,
      type: 'video/mp4',
    });
    const id = randomUUID();
    each.store.save(
      input({
        id,
        meta: { jobs: { j1: 'running' } },
        state: JSON.stringify({ items: [saved] }),
      }),
    );
    each.store.setResults('j1', [path.join(root, 'data', 'film small.mp4')]);
    each.store.setJobStatus('j1', 'done');
    await settle(each);
    const day = (await dayIn(today()))!;
    const [one] = day.sessions as Fields[];
    assert.deepEqual(one!.results, { j1: ['offlane:/data/film small.mp4'] });
    assert.deepEqual((one!.meta as Fields).jobs, { j1: 'done' });
    assert.deepEqual(day.files, [
      {
        token: saved.token,
        path: 'home:/Movies/film.mp4',
        name: 'film.mp4',
        size: 10,
        type: 'video/mp4',
      },
    ]);
  });

  test('saved at once when a run ends, not after its wait', async () => {
    const each = run();
    await each.inStep.start();
    each.store.save(input({ meta: { jobs: { j9: 'running' } } }));
    await each.inStep.idle();
    each.store.setJobStatus('j9', 'done');
    await each.inStep.idle();
    each.clock.advance(0);
    await each.saver.idle();
    assert.equal(await exists(fileOf(today())), true);
  });

  test('never saved: a password typed in a tool, or work under way', async () => {
    const each = run();
    await each.inStep.start();
    each.store.save(
      input({
        toolId: 'unzip',
        meta: { jobs: { a: 'running', b: 'paused', c: 'done' } },
        state: JSON.stringify({ values: { password: 'hunter2', keep: 1 } }),
      }),
    );
    await settle(each);
    const raw = JSON.stringify(await dayIn(today()));
    assert.equal(raw.includes('hunter2'), false);
    const [one] = (await dayIn(today()))!.sessions as Fields[];
    assert.deepEqual((one!.meta as Fields).jobs, { c: 'done' });
    assert.deepEqual(JSON.parse(one!.state as string), { values: { keep: 1 } });
  });

  test('nothing private is written while the folder’s key isn’t here', async () => {
    const each = run({ keyHere: false });
    await each.inStep.start();
    each.store.save(input());
    await settle(each);
    assert.equal(await exists(fileOf(today())), false);
    assert.equal(each.saver.status().private, 'locked');
  });

  test('no file is written again when nothing changed', async () => {
    const each = run();
    await each.inStep.start();
    const one = input();
    each.store.save(one);
    await settle(each);
    const before = (await stat(fileOf(today()))).mtimeMs;
    const bytes = await readFile(fileOf(today()));
    // The page saves what it was opened with.
    each.store.save(one);
    await settle(each);
    assert.deepEqual(await readFile(fileOf(today())), bytes);
    assert.equal((await stat(fileOf(today()))).mtimeMs, before);
  });
});

describe('removing from History', () => {
  test('stopped after the day’s deletion is noted: the next start finishes it, and the session doesn’t come back', async () => {
    const first = run();
    await first.inStep.start();
    const a = input();
    first.store.save(a);
    await settle(first);
    // The run stops just before the database deletes the day: its store
    // refuses, as a stopped core would never get there.
    const stopping = run({
      over: (store) => {
        const stopped = Object.create(store) as SessionStore;
        stopped.removeInDay = () => {
          throw new Error('Stopped.');
        };
        return stopped;
      },
    });
    await stopping.inStep.start();
    await settle(stopping);
    await stopping.history.removeSession(a.id);
    assert.equal(stopping.store.get(a.id), null, 'gone from History at once');
    await settle(stopping);
    const note = JSON.parse(
      await readFile(path.join(notes, REMOVING_FILE), 'utf8'),
    ) as { items: Record<string, string[]> };
    assert.deepEqual(note.items, { history: [today()] });
    assert.equal(await exists(fileOf(today())), true);

    const next = run();
    await next.inStep.start();
    await settle(next);
    assert.equal(next.store.get(a.id), null);
    assert.equal(await exists(fileOf(today())), false);
    const after = run();
    await after.inStep.start();
    await settle(after);
    assert.equal(after.store.get(a.id), null, 'and it doesn’t come back');
  });

  test('a removal that isn’t the day’s last, stopped before the day is saved, doesn’t come back', async () => {
    const first = run();
    await first.inStep.start();
    const a = input();
    const b = input();
    first.store.save(a);
    first.store.save(b);
    await settle(first);
    await first.history.removeSession(a.id);
    // Left here, before the owner's wait is over: A began first.
    assert.deepEqual(await idsIn(today()), [a.id, b.id]);

    const second = run();
    await second.inStep.start();
    await settle(second);
    assert.equal(second.store.get(a.id), null);
    assert.deepEqual(await idsIn(today()), [b.id]);
    // The note goes once the folder's copy no longer holds it.
    await second.inStep.check();
    assert.deepEqual(second.store.removedIn(today()), []);
  });

  test('one of a day’s sessions: the day is saved again without it', async () => {
    const each = run();
    await each.inStep.start();
    const a = input();
    const b = input();
    each.store.save(a);
    each.store.save(b);
    await settle(each);
    await each.history.removeSession(a.id);
    await settle(each);
    assert.deepEqual(await idsIn(today()), [b.id]);
    assert.equal(each.store.get(a.id), null);
  });

  test('a day’s last session: its file goes, and a new start doesn’t bring it back', async () => {
    const first = run();
    await first.inStep.start();
    const a = input();
    first.store.save(a);
    await settle(first);
    assert.equal(await exists(fileOf(today())), true);
    await first.history.removeSession(a.id);
    assert.equal(first.store.get(a.id), null);
    await settle(first);
    assert.equal(await exists(fileOf(today())), false);

    const second = run();
    await second.inStep.start();
    await settle(second);
    assert.equal(second.store.get(a.id), null);
    assert.equal(await exists(fileOf(today())), false);
  });

  test('stopped before the file is deleted: the next start finishes it', async () => {
    const first = run();
    await first.inStep.start();
    const a = input();
    first.store.save(a);
    await settle(first);
    await first.history.removeSession(a.id);
    // Left here, before the owner's wait is over.
    assert.equal(await exists(fileOf(today())), true);

    const second = run();
    await second.inStep.start();
    await settle(second);
    assert.equal(second.store.get(a.id), null, 'not taken back in');
    assert.equal(await exists(fileOf(today())), false);
  });

  test('removed before its day was ever written: no file, and no note left behind', async () => {
    const each = run();
    await each.inStep.start();
    const a = input();
    each.store.save(a);
    await each.history.removeSession(a.id);
    await settle(each);
    assert.equal(await exists(fileOf(today())), false);
    assert.deepEqual(each.store.removedIn(today()), []);
  });

  test('let go of with the folder: a different folder keeps what was removed here', async () => {
    const each = run();
    await each.inStep.start();
    const a = input();
    const b = input();
    each.store.save(a);
    each.store.save(b);
    await settle(each);
    await each.history.removeSession(a.id);
    assert.deepEqual(each.store.removedIn(today()), [a.id]);
    each.history.leave();
    assert.deepEqual(each.store.removedIn(today()), []);
  });

  test('without a folder, removing and clearing work as before', async () => {
    const each = run({ join: false });
    const a = input();
    each.store.save(a);
    await each.history.removeSession(a.id);
    assert.equal(each.store.get(a.id), null);
    each.store.save(input());
    assert.deepEqual(each.history.clear(), {});
    assert.deepEqual(each.store.list(), []);
  });
});

describe('a day compared as a whole', () => {
  test('a new database saving a session before the comparison: the folder’s day keeps every session', async () => {
    const first = run();
    await first.inStep.start();
    const a = input();
    const b = input();
    first.store.save(a);
    first.store.save(b);
    await settle(first);

    const second = run({ db: path.join(base, 'fresh.db') });
    const c = input();
    second.store.save(c);
    await second.inStep.start();
    await settle(second);
    await settle(second);
    assert.deepEqual(
      [...((await idsIn(today())) ?? [])].sort(),
      [a.id, b.id, c.id].sort(),
    );
    assert.ok(second.store.get(a.id), 'taken in here too');
    assert.ok(second.store.get(b.id));
  });
  test('removing this Mac’s only session of a day before the comparison: the folder’s other sessions of it stay', async () => {
    const first = run();
    await first.inStep.start();
    const a = input();
    const b = input();
    first.store.save(a);
    first.store.save(b);
    await settle(first);

    const second = run({ db: path.join(base, 'fresh.db') });
    const c = input();
    second.store.save(c);
    await second.history.removeSession(c.id);
    await second.inStep.start();
    await settle(second);
    await settle(second);
    assert.deepEqual(
      [...((await idsIn(today())) ?? [])].sort(),
      [a.id, b.id].sort(),
    );
    assert.ok(second.store.get(a.id), 'taken in here');
    assert.equal(second.store.get(c.id), null);
  });

  test('removing this Mac’s only session of a day once started: the folder’s other sessions stay, and the day goes once all are removed', async () => {
    const first = run();
    await first.inStep.start();
    const a = input();
    first.store.save(a);
    await settle(first);

    // A second Mac whose database lacks A until its first comparison.
    const second = run({ db: path.join(base, 'fresh.db') });
    const c = input();
    second.store.save(c);
    await second.inStep.start();
    await settle(second);
    await second.history.removeSession(c.id);
    await settle(second);
    await settle(second);
    assert.deepEqual(await idsIn(today()), [a.id]);
    assert.ok(second.store.get(a.id), 'taken in here');
    assert.equal(second.store.get(c.id), null);

    await second.history.removeSession(a.id);
    await settle(second);
    await settle(second);
    assert.equal(await exists(fileOf(today())), false);
    assert.equal(second.store.get(a.id), null);
  });
});

describe('clearing History', () => {
  test('clears the folder’s too, and says so', async () => {
    const each = run();
    await each.inStep.start();
    const old = Date.UTC(2026, 10, 2, 12);
    // A session of an earlier day, as one taken in would be.
    each.store.takeIn(
      [
        {
          ...input(),
          meta: {},
          createdAt: old,
          updatedAt: old,
          results: {},
        },
      ],
      [],
    );
    each.store.save(input());
    await each.inStep.start();
    await settle(each);
    assert.equal(await exists(fileOf('2026-11-02')), true);
    assert.equal(await exists(fileOf(today())), true);
    assert.deepEqual(each.history.clear(), { note: CLEARED_IN_FOLDER });
    assert.deepEqual(each.store.list(), []);
    await settle(each);
    assert.equal(await exists(fileOf('2026-11-02')), false);
    assert.equal(await exists(fileOf(today())), false);
  });

  test('the method says so too', async () => {
    const each = run();
    await each.inStep.start();
    const methods = sessionMethods({
      sessions: each.store,
      previewFile: async () => ({ thumbnail: null, duration: null }),
      changed: () => {},
      history: each.history,
    });
    const clear = methods.find((method) => method.name === 'sessions.clear')!;
    const answer = await clear.run({} as never, undefined as never);
    assert.deepEqual(answer, { note: CLEARED_IN_FOLDER });
  });

  /** Settings › Storage over a real inventory, with History's folder in
   *  use as the core sets it up: letting go of it tells History. */
  async function storageOver(each: ReturnType<typeof run>) {
    const inUse = new OfflaneFolderInUse();
    await inUse.use(root, () => each.inStep.stop());
    const trashed: string[] = [];
    const registry = new Registry({ hidden: [base] });
    addStorageMethods(registry, {
      storage: new StorageInventory({
        userData: base,
        home: base,
        saveFolder: () => base,
        savedFiles: () => [],
        systemFiles: [],
        actions: { history: () => each.history.clear() },
      }),
      offlaneFolder: {
        now: () => inUse.now(),
        stopUsing: async () => {
          await inUse.stopUsing();
          if (!inUse.now()) each.history.leave();
        },
        trash: async (dir) => void trashed.push(dir),
      },
    });
    const clear = async (folder?: 'keep' | 'too') => {
      const outcome = await registry.call(
        'storage.clear',
        {
          principal: { kind: 'app' },
          scopes: scopesFor({ kind: 'app' }),
          owner: localOwner(1),
          signal: new AbortController().signal,
          audit: () => {},
        },
        folder ? { id: 'history', folder } : { id: 'history' },
      );
      assert.ok('result' in outcome, JSON.stringify(outcome));
      return outcome.result as { note?: string };
    };
    return { inUse, trashed, clear };
  }

  test('from Settings › Storage, kept by default: the folder is let go of first, keeps its copy, and is said to', async () => {
    const each = run();
    await each.inStep.start();
    const a = input();
    each.store.save(a);
    await settle(each);
    const storage = await storageOver(each);
    const answer = await storage.clear();
    assert.equal(answer.note, FOLDER_LET_GO_KEPT);
    assert.equal(storage.inUse.now(), null);
    assert.deepEqual(storage.trashed, []);
    assert.deepEqual(each.store.list(), []);
    await settle(each);
    assert.deepEqual(await idsIn(today()), [a.id], 'the folder’s copy stays');
    // Let go of, History no longer says the folder's copy goes.
    assert.deepEqual(each.history.clear(), {});
  });

  test('from Settings › Storage, with the folder too: its support folder goes to the Trash, and is said to', async () => {
    const each = run();
    await each.inStep.start();
    each.store.save(input());
    await settle(each);
    const storage = await storageOver(each);
    const answer = await storage.clear('too');
    assert.equal(answer.note, FOLDER_LET_GO_TRASHED);
    assert.deepEqual(storage.trashed, [path.join(root, 'support')]);
    assert.equal(storage.inUse.now(), null);
    assert.deepEqual(each.store.list(), []);
  });

  test('cleared with the folder kept, then the same folder used again: its copy is kept', async () => {
    const first = run();
    await first.inStep.start();
    const a = input();
    first.store.save(a);
    await settle(first);
    first.history.leave();
    await first.saver.stop();
    first.history.clear();
    const again = run();
    await again.inStep.start();
    await settle(again);
    await settle(again);
    assert.deepEqual(await idsIn(today()), [a.id]);
    assert.ok(again.store.get(a.id), 'and is History here again');
  });

  test('cleared with another folder in use: this folder keeps its days', async () => {
    const day = '2026-11-02';
    const at = Date.UTC(2026, 10, 2, 8);
    const id = randomUUID();
    await plant(
      day,
      dayToSave(
        [
          {
            ...input({ id }),
            meta: {},
            createdAt: at,
            updatedAt: at,
            results: {},
          },
        ],
        [],
        { home, folder: root },
      )!.value,
    );
    const each = run({ db: path.join(base, 'cleared-elsewhere.db') });
    // Cleared after the day began, with someone else's folder in use.
    each.store.clear('5f0c8a52-2d5e-4a8b-9a43-6d2b7c1e9f00');
    await each.inStep.start();
    await settle(each);
    await settle(each);
    assert.ok(each.store.get(id), 'taken in');
    assert.deepEqual(await idsIn(day), [id], 'and left in the folder');
  });

  test('the time of clearing is let go of once the folder’s days are cleared', async () => {
    const each = run();
    await each.inStep.start();
    each.store.save(input());
    await settle(each);
    each.history.clear();
    assert.ok(each.store.clearedAt(folderId) !== null);
    assert.deepEqual(each.store.clearedDays(folderId), [today()]);
    await settle(each);
    assert.equal(await exists(fileOf(today())), false);
    // Seen gone at the next comparison.
    await each.inStep.check();
    assert.deepEqual(each.store.clearedDays(folderId), []);
    assert.equal(each.store.clearedAt(folderId), null);
  });

  test('stopped before the folder’s copy is cleared: nothing comes back, and it is cleared', async () => {
    const first = run();
    await first.inStep.start();
    const a = input();
    first.store.save(a);
    await settle(first);
    // Cleared while the folder couldn't be told: as after a stop.
    first.store.clear(folderId);
    assert.equal(await exists(fileOf(today())), true);

    const second = run();
    await second.inStep.start();
    await settle(second);
    await settle(second);
    assert.equal(second.store.get(a.id), null, 'not taken back in');
    assert.equal(await exists(fileOf(today())), false);
  });

  test('the folder out of reach meanwhile: its days aren’t taken for cleared, and nothing comes back', async () => {
    const first = run();
    await first.inStep.start();
    const a = input();
    first.store.save(a);
    await settle(first);
    // Cleared while the folder couldn't be told: as after a stop.
    first.store.clear(folderId);
    const stopping = first.saver.stop();
    first.clock.advance(QUIT_SAVE_MS);
    await stopping;
    // Its disk unplugged, and History listed meanwhile.
    const away = `${root}-away`;
    await rename(root, away);
    await first.history.list();
    assert.notEqual(first.store.clearedAt(folderId), null, 'still kept');
    await rename(away, root);

    const second = run();
    await second.inStep.start();
    await settle(second);
    await settle(second);
    assert.equal(second.store.get(a.id), null, 'not taken back in');
    assert.equal(await exists(fileOf(today())), false);
  });

  test('what is left out as cleared leaves no file it named behind', () => {
    const store = new SessionStore(path.join(base, 'traces.db'), {
      now: tick,
    });
    try {
      store.clear('a-folder');
      const at = Date.UTC(2026, 0, 2);
      const token = randomUUID();
      const result = store.takeIn(
        [
          {
            ...input({
              state: JSON.stringify({
                items: [{ kind: 'saved-file', token }],
              }),
            }),
            createdAt: at,
            updatedAt: at,
            results: {},
          },
        ],
        [{ token, path: '/Users/ann/a.mp4', name: 'a', size: 1, type: '' }],
        'a-folder',
      );
      assert.deepEqual(result, { added: 0, removed: 1 });
      assert.equal(store.filePath(token), null);
      assert.deepEqual(store.list(), []);
    } finally {
      store.close();
    }
  });

  test('a session made after clearing is kept, here and in the folder', async () => {
    const each = run();
    await each.inStep.start();
    each.store.save(input());
    await settle(each);
    each.history.clear();
    const after = input();
    each.store.save(after);
    await settle(each);
    await settle(each);
    assert.deepEqual(await idsIn(today()), [after.id]);
    assert.ok(each.store.get(after.id));
  });
});

describe('a folder taken in on another Mac', () => {
  test('sessions come back, with paths found under another user name', async () => {
    const day = '2026-11-02';
    const at = Date.UTC(2026, 10, 2, 8);
    const token = randomUUID();
    const id = randomUUID();
    const oldHome = '/Users/ann';
    const sessions = [
      {
        id,
        toolId: 'compress-video',
        title: 'film.mp4',
        summary: 'Smaller',
        meta: { jobs: { j1: 'done' } },
        state: JSON.stringify({
          items: [{ kind: 'saved-file', token, name: 'film.mp4' }],
        }),
        createdAt: at,
        updatedAt: at,
        results: { j1: [path.join(root, 'data', 'small.mp4')] },
      },
    ];
    const files = [
      {
        token,
        path: `${oldHome}/Movies/film.mp4`,
        name: 'film.mp4',
        size: 5,
        type: 'video/mp4',
      },
    ];
    const value = dayToSave(sessions, files, {
      home: oldHome,
      folder: root,
    })!.value;
    await plant(day, value);

    const each = run({ db: path.join(base, 'new-mac.db') });
    await each.inStep.start();
    await settle(each);
    const record = each.store.get(id)!;
    assert.equal(record.title, 'film.mp4');
    assert.deepEqual(record.results, {
      j1: [path.join(root, 'data', 'small.mp4')],
    });
    assert.equal(
      each.store.filePath(token),
      path.join(home, 'Movies', 'film.mp4'),
    );
    // The pages were told once the day was in.
    assert.ok(each.told.pages > 0);
    // Taken in, not made here: not counted as a change.
    assert.equal(each.store.changeCount(), 0);
    // And the file is left as it was: nothing here differs from it.
    assert.deepEqual(await dayIn(day), value);
  });

  test('a file this Mac knows by another token keeps its own', async () => {
    const day = '2026-11-03';
    const at = Date.UTC(2026, 10, 3, 8);
    const each = run({ db: path.join(base, 'mac2.db') });
    const mine = each.store.addFile(path.join(home, 'a.mp4'), {
      name: 'a.mp4',
      size: 1,
      type: '',
    });
    const theirs = randomUUID();
    const id = randomUUID();
    await plant(day, {
      sessions: [
        {
          id,
          toolId: 'compress-video',
          title: 'a.mp4',
          summary: '',
          meta: {},
          state: JSON.stringify({
            items: [{ kind: 'saved-file', token: theirs }],
          }),
          createdAt: at,
          updatedAt: at,
        },
      ],
      files: [
        {
          token: theirs,
          path: 'home:/a.mp4',
          name: 'a.mp4',
          size: 1,
          type: '',
        },
      ],
    });
    await each.inStep.start();
    await settle(each);
    const state = JSON.parse(each.store.get(id)!.state) as Fields;
    assert.deepEqual(state, {
      items: [{ kind: 'saved-file', token: mine.token }],
    });
  });

  test('a hidden path, or one leaving its place, names no file here', async () => {
    const day = '2026-11-04';
    const at = Date.UTC(2026, 10, 4, 8);
    const each = run({ db: path.join(base, 'mac3.db') });
    const hidden = randomUUID();
    const id = randomUUID();
    await plant(day, {
      sessions: [
        {
          id,
          toolId: 'compress-video',
          title: 'x',
          summary: '',
          meta: {},
          state: JSON.stringify({
            items: [{ kind: 'saved-file', token: hidden }],
          }),
          createdAt: at,
          updatedAt: at,
          results: { j: ['home:/../../etc/passwd'] },
        },
      ],
      files: [
        {
          token: hidden,
          path: 'home:/.ssh/id_ed25519',
          name: 'k',
          size: 1,
          type: '',
        },
      ],
    });
    await each.inStep.start();
    await settle(each);
    assert.ok(each.store.get(id), 'the session itself is taken in');
    assert.equal(each.store.filePath(hidden), null);
    assert.equal(each.store.get(id)!.results, undefined);
  });

  test('a session in another day’s file is not taken in', async () => {
    const each = run({ db: path.join(base, 'mac4.db') });
    const id = randomUUID();
    const at = Date.UTC(2026, 10, 9, 8);
    await plant('2026-11-05', {
      sessions: [
        {
          id,
          toolId: 'compress-video',
          title: 'x',
          summary: '',
          meta: {},
          state: '{}',
          createdAt: at,
          updatedAt: at,
        },
      ],
    });
    await each.inStep.start();
    await settle(each);
    assert.equal(each.store.get(id), null);
    assert.deepEqual(each.saver.status().damagedIn, ['history']);
  });

  test('a large picture left out is not made again here: the session shows none', async () => {
    const day = '2026-11-06';
    const at = Date.UTC(2026, 10, 6, 8);
    const each = run({ db: path.join(base, 'mac5.db') });
    const id = randomUUID();
    await plant(day, {
      sessions: [
        {
          id,
          toolId: 'compress-video',
          title: 'x',
          summary: '',
          meta: {},
          state: '{}',
          createdAt: at,
          updatedAt: at,
        },
      ],
    });
    await each.inStep.start();
    await settle(each);
    assert.ok(each.store.get(id), 'taken in');
    assert.deepEqual(each.store.staleThumbnails(), []);
    assert.equal(each.store.get(id)!.meta.thumbnail, undefined);
  });
});

describe('pictures of what a folder names', () => {
  test('a day file naming home:/… or disk:/… never leads to a preview being made or saved', async () => {
    const day = '2026-11-07';
    const at = Date.UTC(2026, 10, 7, 8);
    const inHome = randomUUID();
    const onDisk = randomUUID();
    const bare = randomUUID();
    const pictured = randomUUID();
    const picture = 'data:image/jpeg;base64,/9j/AAAA';
    const named = (token: string) =>
      JSON.stringify({ items: [{ kind: 'saved-file', token, name: 'x' }] });
    const value = dayToSave(
      [
        {
          ...input({ id: bare, state: named(inHome) }),
          meta: {},
          createdAt: at,
          updatedAt: at,
          results: {},
        },
        {
          ...input({ id: pictured, state: named(onDisk) }),
          meta: { thumbnail: picture },
          createdAt: at + 1,
          updatedAt: at + 1,
          results: {},
        },
      ],
      [
        {
          token: inHome,
          path: path.join(home, 'Pictures', 'private.jpg'),
          name: 'holiday.jpg',
          size: 5,
          type: 'image/jpeg',
        },
        {
          token: onDisk,
          path: '/Volumes/Other/private.mov',
          name: 'film.mov',
          size: 5,
          type: 'video/quicktime',
        },
      ],
      { home, folder: root },
    )!.value;
    const places = JSON.stringify(value);
    assert.ok(places.includes('home:/Pictures/private.jpg'));
    assert.ok(places.includes('disk:/Volumes/Other/private.mov'));
    await plant(day, value);

    const each = run({ db: path.join(base, 'pictures.db') });
    await each.inStep.start();
    await settle(each);
    assert.ok(each.store.get(bare), 'taken in');
    // The folder's own picture, or none.
    assert.equal(each.store.get(pictured)!.meta.thumbnail, picture);
    assert.equal(each.store.get(bare)!.meta.thumbnail, undefined);
    assert.deepEqual(each.store.staleThumbnails(), []);

    // Nothing makes a picture from the paths: not the refresh at start,
    // nor a page asking for a file's preview.
    const made: string[] = [];
    const previewFile = async (file: string) => {
      made.push(file);
      return { thumbnail: picture, duration: null };
    };
    await refreshThumbnails({
      sessions: each.store,
      preview: async (token) => {
        const file = each.store.previewPath(token);
        return file ? previewFile(file) : null;
      },
      fit: async (dataUrl) => {
        made.push(dataUrl);
        return dataUrl;
      },
      changed: () => {},
    });
    const methods = sessionMethods({
      sessions: each.store,
      previewFile,
      changed: () => {},
    });
    const preview = methods.find((one) => one.name === 'sessions.preview')!;
    for (const token of [inHome, onDisk]) {
      assert.ok(each.store.filePath(token), 'the file is known');
      const answer = (await preview.run(
        {} as never,
        preview.params({ token }) as never,
      )) as { thumbnail: string | null };
      assert.equal(answer.thumbnail, null);
      assert.equal(each.store.preview(token), null, 'and none is saved');
    }
    assert.deepEqual(made, []);
    await settle(each);
    const saved = ((await dayIn(day))?.sessions ?? []) as Fields[];
    assert.equal(
      (saved.find((one) => one.id === bare)?.meta as Fields | undefined)
        ?.thumbnail,
      undefined,
      'nor saved into the folder',
    );
  });

  test('a file the person picks here again is previewed as usual', async () => {
    const each = run({ db: path.join(base, 'picked.db') });
    const token = randomUUID();
    const file = path.join(home, 'Pictures', 'mine.jpg');
    each.store.takeIn(
      [
        {
          ...input({
            state: JSON.stringify({ items: [{ kind: 'saved-file', token }] }),
          }),
          meta: {},
          createdAt: NOON - 1000,
          updatedAt: NOON - 1000,
          results: {},
        },
      ],
      [{ token, path: file, name: 'mine.jpg', size: 1, type: 'image/jpeg' }],
      folderId,
    );
    assert.equal(each.store.previewPath(token), null);
    const picked = each.store.addFile(file, {
      name: 'mine.jpg',
      size: 1,
      type: 'image/jpeg',
    });
    assert.equal(picked.token, token);
    assert.equal(each.store.previewPath(token), file);
  });
});

describe('the count of changes', () => {
  test('raised by every change made here, and not by what is taken in', () => {
    const store = new SessionStore(path.join(base, 'count.db'), {
      now: tick,
    });
    try {
      assert.equal(store.changeCount(), 0);
      const a = input({ meta: { jobs: { j: 'running' } } });
      store.save(a);
      assert.equal(store.changeCount(), 1);
      store.setJobStatus('j', 'done');
      assert.equal(store.changeCount(), 2);
      store.setJobStatus('j', 'done');
      assert.equal(store.changeCount(), 2, 'nothing changed');
      store.setResults('j', ['/x']);
      assert.equal(store.changeCount(), 3);
      store.setResults('j', ['/x']);
      assert.equal(store.changeCount(), 3, 'nothing changed');
      store.remove(a.id);
      assert.equal(store.changeCount(), 4);
      store.remove(a.id);
      assert.equal(store.changeCount(), 4, 'nothing to remove');
      const at = Date.UTC(2026, 10, 2);
      store.takeIn(
        [{ ...input(), meta: {}, createdAt: at, updatedAt: at, results: {} }],
        [],
      );
      assert.equal(store.changeCount(), 4);
      store.clear('a-folder');
      assert.equal(store.changeCount(), 5);
      assert.ok(store.clearedAt('a-folder')! > NOON);
      assert.equal(store.clearedAt('another-folder'), null);
      assert.equal(store.clearedAt(null), null);
    } finally {
      store.close();
    }
  });

  test('a file noted as version 3 with the folder’s columns made opens again', () => {
    // As a second core finds it, opening while the first writes the file
    // anew after its upgrade.
    const file = path.join(base, 'twice.db');
    new SessionStore(file).close();
    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA user_version = 3');
    raw.close();
    const again = new SessionStore(file);
    try {
      again.save(input());
      assert.equal(again.list().length, 1);
    } finally {
      again.close();
    }
  });

  test('a start with nothing changed since the last opens no day', async () => {
    const first = run();
    await first.inStep.start();
    first.store.save(input());
    await settle(first);
    // A start after the change notes History as in step.
    const second = run();
    await second.inStep.start();
    await settle(second);
    assert.ok(second.opened.length > 0, 'compared, as its count differed');
    const third = run();
    await third.inStep.start();
    await settle(third);
    assert.deepEqual(third.opened, []);
    const files = await readdir(path.join(root, 'support', 'history'), {
      recursive: true,
    });
    assert.equal(files.filter((name) => name.endsWith('.locked')).length, 1);
  });
});

/** A session of `day` as another Mac's file would hold it. */
const sessionOn = (day: string, id = randomUUID()) => {
  const at = Date.parse(`${day}T08:00:00Z`);
  return {
    id,
    toolId: 'compress-video',
    title: 'x',
    summary: '',
    meta: {},
    state: '{}',
    createdAt: at,
    updatedAt: at,
  };
};

describe('what can go wrong', () => {
  test('a comparison that fails leaves the day’s file as it is, without the folder’s sessions lost', async () => {
    const first = run();
    await first.inStep.start();
    const a = input();
    first.store.save(a);
    await settle(first);
    // A second Mac whose database refuses to take anything in: a full
    // disk, say.
    const second = run({
      db: path.join(base, 'fresh.db'),
      over: (store) => {
        const full = Object.create(store) as SessionStore;
        full.takeIn = () => {
          throw new Error('database or disk is full');
        };
        return full;
      },
    });
    const c = input();
    second.store.save(c);
    await second.inStep.start();
    await settle(second);
    await settle(second);
    assert.deepEqual(await idsIn(today()), [a.id], 'left as it was');

    // Once it can take them in, the day holds both.
    const third = run({ db: path.join(base, 'fresh.db') });
    await third.inStep.start();
    await settle(third);
    await settle(third);
    assert.deepEqual(
      [...((await idsIn(today())) ?? [])].sort(),
      [a.id, c.id].sort(),
    );
  });

  test('a day cut short is left as it is, and nothing of it taken in', async () => {
    const day = '2026-11-07';
    const id = randomUUID();
    await plant(day, { sessions: [sessionOn(day, id)] });
    const size = (await stat(fileOf(day))).size;
    await truncate(fileOf(day), size - 9);
    const each = run({ db: path.join(base, 'cut.db') });
    await each.inStep.start();
    await settle(each);
    assert.equal(each.store.get(id), null);
    assert.equal((await stat(fileOf(day))).size, size - 9);
    assert.deepEqual(each.saver.status().damagedIn, ['history']);
  });

  test('a day sealed with another key is left as it is', async () => {
    const day = '2026-11-08';
    const id = randomUUID();
    const fields = {
      kind: 'history',
      id: day,
      format: 1,
      needs: 1,
      changed: 5,
      value: { sessions: [sessionOn(day, id)] },
    };
    await folderOps(root).save(
      filePath('history', day)!,
      JSON.stringify(fields),
      {
        key: randomBytes(FOLDER_KEY_BYTES),
        kind: 'history',
        id: day,
        format: 1,
        needs: 1,
      },
    );
    const bytes = await readFile(fileOf(day));
    const each = run({ db: path.join(base, 'other-key.db') });
    await each.inStep.start();
    await settle(each);
    assert.equal(each.store.get(id), null);
    assert.deepEqual(await readFile(fileOf(day)), bytes);
  });

  test('a day in a newer form is left whole, and counted', async () => {
    const day = '2026-11-09';
    const id = randomUUID();
    const fields = {
      kind: 'history',
      id: day,
      format: 3,
      needs: 2,
      changed: 5,
      value: { sessions: [sessionOn(day, id)] },
    };
    await folderOps(root).save(
      filePath('history', day)!,
      JSON.stringify(fields),
      {
        key,
        kind: 'history',
        id: day,
        format: 3,
        needs: 2,
      },
    );
    const bytes = await readFile(fileOf(day));
    const each = run({ db: path.join(base, 'newer.db') });
    await each.inStep.start();
    await settle(each);
    assert.equal(each.store.get(id), null);
    assert.deepEqual(await readFile(fileOf(day)), bytes);
    assert.deepEqual(each.saver.status().newerIn, ['history']);
    // Cleared here: a later Offlane's file is still never deleted.
    each.history.clear();
    await settle(each);
    assert.deepEqual(await readFile(fileOf(day)), bytes);
  });

  test('a link in place of a day’s file is never followed', async () => {
    const day = '2026-11-10';
    const elsewhere = path.join(base, 'elsewhere.locked');
    await plant(day, { sessions: [sessionOn(day)] });
    await writeFile(elsewhere, await readFile(fileOf(day)));
    await rm(fileOf(day));
    await symlink(elsewhere, fileOf(day));
    const each = run({ db: path.join(base, 'link.db') });
    await each.inStep.start();
    await settle(each);
    assert.deepEqual(each.store.list(), []);
  });

  test('a full disk: History stays here whole, and is saved once there is room', async () => {
    let full = true;
    const each = run({
      wrap: (writer) => ({
        ...writer,
        save: (relative, text, sealing) =>
          full && relative.includes('/history/')
            ? Promise.reject(new FolderError('full'))
            : writer.save(relative, text, sealing),
      }),
    });
    await each.inStep.start();
    const a = input();
    each.store.save(a);
    await settle(each);
    assert.equal(each.saver.status().state, 'full');
    assert.ok(each.store.get(a.id));
    assert.equal(await exists(fileOf(today())), false);
    full = false;
    await each.inStep.start();
    await settle(each);
    assert.deepEqual(await idsIn(today()), [a.id]);
  });

  test('10,000 sessions over a year and more: every day saved, then taken in whole', async () => {
    const first = run({ db: path.join(base, 'many.db') });
    const sessions = [];
    for (let n = 0; n < 10_000; n += 1) {
      const at = Date.UTC(2025, 0, 1) + Math.floor(n / 25) * 86_400_000 + n;
      sessions.push({
        ...input(),
        meta: {},
        createdAt: at,
        updatedAt: at,
        results: {},
      });
    }
    first.store.takeIn(sessions, []);
    await first.inStep.start();
    await settle(first);
    const days = await readdir(path.join(root, 'support', 'history'), {
      recursive: true,
    });
    assert.equal(days.filter((name) => name.endsWith('.locked')).length, 400);

    const second = run({ db: path.join(base, 'many-new-mac.db') });
    await second.inStep.start();
    await settle(second);
    assert.equal(second.store.list(20_000).length, 10_000);
    assert.equal(second.store.days().length, 400);
  });
});
