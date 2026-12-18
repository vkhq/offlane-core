// SPDX-License-Identifier: GPL-3.0-or-later
// The Offlane folder's service, on real temporary folders: choosing a folder,
// setting and typing its password, saving now, Check Folder, moving it,
// using it on this Mac when another named it, letting it go, and finding it
// again at the next start. Everything is in a temporary folder made for the
// test, which stands in for the home folder, so no test can reach a real
// Offlane folder. The Keychain and the Mac's hardware are faked, and the
// password's cost is the lowest a lock allows.
import assert from 'node:assert/strict';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import {
  FOLDER_REFUSALS,
  type FolderView,
  OLD_NOTES,
  RESULTS_NOTES,
} from '../../../shared/folder/api';
import type { Fields } from '../../../shared/folder/envelope';
import type { Kind } from '../../../shared/folder/kinds';
import { MIGRATION_WORDS } from '../../../shared/folder/migrating';
import {
  FOLDER_KEY_PROBLEMS,
  FORGOTTEN_PASSWORD_NOTE,
} from '../../../shared/folder/password';
import { PICK_REFUSALS, within } from '../../../shared/folder/pick';
import {
  KEY_LOCK,
  PRIVATE_WORDS,
  USED_BY,
} from '../../../shared/folder/saving';
import {
  catchUp,
  copyFolder,
  CopyFailed,
  folderBytes,
  MOVING,
  wasFull,
} from '../../../src/folder/copy';
import type { ListedKind } from '../../../src/folder/inStep';
import { OfflaneFolderInUse } from '../../../src/folder/inUse';
import { MAC_KEY_FILE, macFolderKey } from '../../../src/folder/macKey';
import { BEFORE_DIR } from '../../../src/folder/migrate';
import type { Migration } from '../../../src/folder/migrations';
import { macPlaces } from '../../../src/folder/place';
import {
  OPENING_FILE,
  PUT_BACK_FILE,
  type WorkingItem,
} from '../../../src/folder/saver';
import { openingNote } from '../../../shared/folder/opening';
import { ScriptsNotMoved } from '../../../src/folder/scripts';
import {
  CHOSEN_FILE,
  MOVING_FILE,
  OLD_FILE,
  OfflaneFolderService,
  RESULTS_BEFORE_FILE,
} from '../../../src/folder/service';
import {
  type FolderPart,
  type FolderSession,
  openSession,
} from '../../../src/folder/session';
import { thisMacId } from '../../../src/folder/thisMac';
import { folderOps } from '../../../src/folder/writer';
import type { KeySealer } from '../../../src/launcher/db';
import { StorageInventory } from '../../../src/storage/inventory';

const PASSWORD = 'correct horse battery';

/** The Keychain, faked: only it unwraps what it wrapped. */
const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(`sealed:${text}`, 'utf8'),
  decrypt: async (data) => {
    const text = data.toString('utf8');
    if (!text.startsWith('sealed:')) throw new Error('Not ours.');
    return text.slice(7);
  },
};

/** One kind, its working copy in memory, as it joins the in-step part. */
class MemoryKind implements ListedKind {
  readonly items = new Map<string, WorkingItem>();
  readonly search = {
    prepare: async () => () => {},
    drop: () => {},
    ids: () => new Set(this.items.keys()),
  };
  constructor(readonly kind: Kind) {}
  async list() {
    return [...this.items.keys()];
  }
  async read(id: string) {
    return this.items.get(id) ?? null;
  }
  check(_id: string, value: Readonly<Fields>): Fields | null {
    return typeof value.title === 'string' ? { title: value.title } : null;
  }
  async takeIn(id: string, value: Fields, changed: number) {
    this.items.set(id, { value, changed });
  }
  async remove(id: string) {
    this.items.delete(id);
  }
}

let base = '';
let home = '';
let notes = '';
let quicklinks: MemoryKind;
let snippets: MemoryKind;
let inUse: OfflaneFolderInUse;
let told: FolderView[] = [];
let changes = 0;
let sessions: { session: FolderSession; started: Promise<void> }[] = [];
/** Sessions that were ended. */
let ended = new Set<FolderSession>();
/** Sessions whose start was called. */
let begun = new Set<FolderSession>();
const services: OfflaneFolderService[] = [];

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'folder-svc-')));
  home = path.join(base, 'home');
  await mkdir(path.join(home, 'Library', 'Application Support', 'Offlane'), {
    recursive: true,
  });
  notes = path.join(base, 'notes');
  quicklinks = new MemoryKind('quicklink');
  snippets = new MemoryKind('snippet');
  inUse = new OfflaneFolderInUse();
  told = [];
  changes = 0;
  sessions = [];
  ended = new Set();
  begun = new Set();
});

afterEach(async () => {
  for (const service of services.splice(0)) await service.quit(0);
  await rm(base, { recursive: true, force: true });
});

/** A service on this test's folders; `notesDir` stands for another Mac
 *  when it is another folder. */
function made(
  options: {
    notesDir?: string;
    parts?: FolderPart[];
    inUseOf?: OfflaneFolderInUse;
    saveFolder?: {
      get: () => string;
      set: (dir: string) => void | Promise<void>;
      hold?: () => Promise<() => void>;
      follow?: (from: string, to: string) => void;
      watch?: (listener: () => void) => () => void;
      fallback?: string;
    };
    copying?: (entries: number) => void;
    space?: (dir: string) => Promise<number | null>;
    trash?: (dir: string) => Promise<void>;
    migrations?: readonly Migration[];
    supportVersion?: number;
  } = {},
) {
  const dir = options.notesDir ?? notes;
  const macKey = macFolderKey(dir, sealer);
  const parts: FolderPart[] = options.parts ?? [
    ({ inStep }) => {
      inStep.join(quicklinks);
      inStep.join(snippets);
      return () => {};
    },
  ];
  const service = new OfflaneFolderService({
    notes: dir,
    pick: { places: places(), uid: process.getuid?.() ?? 0 },
    writtenBy: '9.9.9',
    macKey,
    inUse: options.inUseOf ?? inUse,
    changed: () => {
      changes += 1;
    },
    tell: (view) => told.push(view),
    saveFolder: options.saveFolder,
    copying: options.copying,
    space: options.space,
    trash: options.trash,
    keyCost: 10,
    find: { skip: [], byNumber: async () => null },
    open: (root, folderId) => {
      const session = openSession({
        root,
        folderId,
        notes: dir,
        writer: folderOps(root),
        macId: () => thisMacId(dir, async () => `machine-${dir}`),
        macKey,
        sealer,
        parts,
        writtenBy: '9.9.9',
        ...(options.migrations && { migrations: options.migrations }),
        ...(options.supportVersion !== undefined && {
          supportVersion: options.supportVersion,
        }),
      });
      const stop = session.stop.bind(session);
      session.stop = (budget) => {
        ended.add(session);
        return stop(budget);
      };
      const start = session.start.bind(session);
      let started: Promise<void> = Promise.resolve();
      session.start = () => {
        begun.add(session);
        return (started = start());
      };
      const entry = {
        session,
        get started() {
          return started;
        },
      };
      sessions.push(entry);
      return session;
    },
  });
  services.push(service);
  return { service, macKey };
}

/** A Mac's places around this test's home folder. The temporary folder
 *  is the system's own on a Mac, so the system's folders that hold it are
 *  left out here, and only here. */
function places() {
  const mac = macPlaces(
    home,
    path.join(home, 'Library', 'Application Support', 'Offlane'),
  );
  return { ...mac, system: mac.system.filter((dir) => !within(base, dir)) };
}

/** Waits until the latest session's start is over. */
async function settled(): Promise<void> {
  // The start is begun just after the service says the folder is in use.
  await new Promise((resolve) => setImmediate(resolve));
  await sessions.at(-1)?.started;
}

const rejectsWith = (message: string) => (error: unknown) =>
  error instanceof Error && error.message === message;

const exists = (file: string) =>
  lstat(file).then(
    () => true,
    () => false,
  );

const readJson = async (file: string) =>
  JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;

/** Chooses a new folder at `~/Offlane`, and waits for it to be compared. */
async function chooseNew(service: OfflaneFolderService) {
  const root = path.join(home, 'Offlane');
  const chosen = await service.choose(root, 'make');
  assert.equal(chosen.done, true);
  await settled();
  return root;
}

describe('the Offlane folder’s service', () => {
  test('without a folder it says so, and every change is refused', async () => {
    const { service } = made();
    assert.equal(service.view().state, 'none');
    assert.equal(service.view().path, null);
    for (const call of [
      () => service.useHere(),
      () => service.setPassword(PASSWORD),
      () => service.unlock(PASSWORD),
      () => service.saveNow(),
      () => service.check(),
      () => service.move(path.join(home, 'Elsewhere')),
      () => service.stop(),
    ]) {
      await assert.rejects(call(), rejectsWith(FOLDER_REFUSALS.none));
    }
    // Starting with nothing noted uses nothing.
    await service.start();
    assert.equal(service.view().state, 'none');
    assert.equal(inUse.now(), null);
  });

  test('a folder is only judged until the person says what to do', async () => {
    const { service } = made();
    const root = path.join(home, 'Offlane');
    const asked = await service.choose(root);
    assert.deepEqual(asked, {
      done: false,
      pick: { use: 'make', path: root, notes: [] },
    });
    assert.equal(await exists(root), false);
    // What is done must be what would be done now.
    await assert.rejects(
      service.choose(root, 'open'),
      rejectsWith(FOLDER_REFUSALS.changed),
    );
    assert.equal(await exists(root), false);
    assert.equal(inUse.now(), null);
  });

  test('a folder that can’t be one is refused, in words without its path', async () => {
    const { service } = made();
    await assert.rejects(service.choose(home), rejectsWith(PICK_REFUSALS.home));
    await assert.rejects(
      service.choose(path.join(home, 'Library', 'Mine')),
      rejectsWith(PICK_REFUSALS.system),
    );
    await mkdir(path.join(base, 'real'));
    await symlink(path.join(base, 'real'), path.join(home, 'Linked'));
    await assert.rejects(
      service.choose(path.join(home, 'Linked'), 'make'),
      rejectsWith(PICK_REFUSALS.link),
    );
    assert.equal(inUse.now(), null);
  });

  test('a new folder is made, used, compared and kept in mind', async () => {
    quicklinks.items.set('q1', { value: { title: 'Mail' }, changed: 5 });
    const { service } = made();
    const root = path.join(home, 'Offlane');
    const chosen = await service.choose(root, 'make');
    assert.ok(chosen.done);
    // Answered before the folder is read: whether it has a password isn't
    // known yet, and is never said to be none.
    assert.equal(chosen.view.private, 'unknown');
    assert.equal(chosen.view.privateWords, PRIVATE_WORDS.unknown);
    await settled();
    const view = service.view();
    assert.equal(view.path, root);
    assert.equal(view.state, 'ready');
    assert.equal(view.private, 'no-password');
    assert.equal(inUse.now()?.root, root);
    assert.ok(changes >= 1);
    assert.equal(told.at(-1)?.state, 'ready');
    // The readable kind is saved; the locked one waits for a password.
    assert.ok(
      await exists(path.join(root, 'support', 'quicklinks', 'q1.json')),
    );
    const mark = await readJson(path.join(notes, CHOSEN_FILE));
    assert.equal((mark.mark as { path: string }).path, root);
    // Another can't be chosen while this one is in use.
    await assert.rejects(
      service.choose(path.join(home, 'Second'), 'make'),
      rejectsWith(FOLDER_REFUSALS.inUse),
    );
  });

  test('a picked folder holding other things gets one made inside it', async () => {
    const picked = path.join(home, 'Projects');
    await mkdir(picked);
    await writeFile(path.join(picked, 'notes.txt'), 'mine');
    const { service } = made();
    const asked = await service.choose(picked);
    assert.equal(asked.done, false);
    assert.equal(!asked.done && asked.pick.use, 'inside');
    const chosen = await service.choose(picked, 'inside');
    await settled();
    assert.equal(chosen.done && chosen.view.path, path.join(picked, 'Offlane'));
    assert.equal(
      await readFile(path.join(picked, 'notes.txt'), 'utf8'),
      'mine',
    );
  });

  test('a password locks what is private, keeping all else in folder.json', async () => {
    snippets.items.set('s1', { value: { title: 'Secret' }, changed: 3 });
    const { service, macKey } = made();
    const root = await chooseNew(service);
    const own = path.join(root, 'support', 'folder.json');
    // A key a later Offlane added is kept.
    const before = await readJson(own);
    await writeFile(own, JSON.stringify({ ...before, later: { kept: true } }));
    assert.equal(
      await exists(path.join(root, 'support', 'snippets', 's1', 's1.locked')),
      false,
    );

    await assert.rejects(
      service.setPassword('short'),
      (error: unknown) =>
        error instanceof Error && !error.message.includes(root),
    );
    const set = await service.setPassword(PASSWORD);
    assert.equal(set.note, FORGOTTEN_PASSWORD_NOTE);
    await settled();
    await service.saveNow();
    const after = await readJson(own);
    assert.deepEqual(after.later, { kept: true });
    assert.equal(after.id, before.id);
    assert.equal(typeof after[KEY_LOCK], 'object');
    assert.ok(await macKey.read(after.id as string));
    assert.equal(service.view().private, 'saved');
    const locked = await readFile(
      path.join(root, 'support', 'snippets', 's1', 's1.locked'),
    );
    assert.equal(locked.includes(Buffer.from('Secret')), false);

    // A new password locks the same key again: nothing else changes.
    const key = await macKey.read(after.id as string);
    await service.setPassword('another good password');
    const again = await readJson(own);
    assert.notDeepEqual(again[KEY_LOCK], after[KEY_LOCK]);
    assert.deepEqual(await macKey.read(after.id as string), key);
    assert.deepEqual(
      await readFile(path.join(root, 'support', 'snippets', 's1', 's1.locked')),
      locked,
    );
  });

  test('the password is typed to open what is private on this Mac', async () => {
    const { service, macKey } = made();
    const root = await chooseNew(service);
    await service.setPassword(PASSWORD);
    const id = (await readJson(path.join(root, 'support', 'folder.json')))
      .id as string;
    // As on a Mac that hasn't been given the key.
    await macKey.forget();
    await service.stop().catch(() => {});
    const second = made();
    await second.service.choose(root, 'open');
    await settled();
    assert.equal(second.service.view().private, 'locked');
    assert.equal(second.service.view().state, 'locked');
    // Without the key, a new password can't be set unless the one it has
    // now is typed.
    await assert.rejects(
      second.service.setPassword('a brand new password'),
      rejectsWith(FOLDER_REFUSALS.typeCurrent),
    );
    await assert.rejects(
      second.service.unlock('not the password'),
      rejectsWith(FOLDER_KEY_PROBLEMS.password),
    );
    assert.equal(await second.macKey.read(id), null);
    const view = await second.service.unlock(PASSWORD);
    assert.equal(view.private, 'saved');
    assert.ok(await second.macKey.read(id));
  });

  test('a folder with no password can’t be unlocked', async () => {
    const { service } = made();
    await chooseNew(service);
    await assert.rejects(
      service.unlock(PASSWORD),
      rejectsWith(FOLDER_KEY_PROBLEMS.none),
    );
  });

  test('a folder another Mac uses is written to only once used here', async () => {
    const { service } = made();
    const root = await chooseNew(service);
    await assert.rejects(
      service.useHere(),
      rejectsWith(FOLDER_REFUSALS.notElsewhere),
    );
    await service.quit(0);
    const own = path.join(root, 'support', 'folder.json');
    const file = await readJson(own);
    await writeFile(own, JSON.stringify({ ...file, [USED_BY]: 'another-mac' }));
    quicklinks.items.set('q2', { value: { title: 'New' }, changed: 9 });

    const again = made();
    await again.service.start();
    await settled();
    assert.equal(again.service.view().state, 'elsewhere');
    // Its own file isn't read for this Mac yet, so its password isn't known.
    assert.equal(again.service.view().private, 'unknown');
    await again.service.saveNow();
    assert.equal(
      await exists(path.join(root, 'support', 'quicklinks', 'q2.json')),
      false,
    );
    const view = await again.service.useHere();
    assert.equal(view.state, 'ready');
    assert.ok(
      await exists(path.join(root, 'support', 'quicklinks', 'q2.json')),
    );
  });

  test('saving now and Check Folder answer how the folder stands', async () => {
    const { service } = made();
    const root = await chooseNew(service);
    quicklinks.items.set('q3', { value: { title: 'Later' }, changed: 4 });
    const checked = await service.check();
    assert.equal(checked.view.state, 'ready');
    assert.equal(typeof checked.takenIn, 'number');
    assert.ok(
      await exists(path.join(root, 'support', 'quicklinks', 'q3.json')),
    );
    const view = await service.saveNow();
    assert.equal(view.waiting, 0);
  });

  test('the folder’s support version is told, and nothing is needed', async () => {
    const { service } = made();
    await chooseNew(service);
    const view = service.view();
    assert.equal(view.version, 1);
    assert.equal(view.needs, undefined);
    assert.equal(told.at(-1)?.version, 1);
  });

  test('an update that fails says so, and Try Again and Put Back are offered', async () => {
    let fail = true;
    const toTwo: Migration = {
      to: 2,
      needs: 1,
      title: 'A made-up update',
      async run({ into }) {
        if (fail) throw new Error('Not this time.');
        await writeFile(path.join(into, 'made-up.json'), '{}');
      },
    };
    const { service } = made({ migrations: [toTwo], supportVersion: 2 });
    await assert.rejects(service.putBack(), rejectsWith(FOLDER_REFUSALS.none));
    const root = await chooseNew(service);
    let view = service.view();
    assert.equal(view.state, 'migrating');
    assert.deepEqual(view.migration, {
      state: 'failed',
      from: 1,
      to: 2,
      words: MIGRATION_WORDS.failed,
    });
    assert.equal(view.before, undefined);
    await assert.rejects(
      service.putBack(),
      rejectsWith(FOLDER_REFUSALS.noCopy),
    );
    assert.equal(
      await exists(path.join(root, 'support', 'made-up.json')),
      false,
    );

    fail = false;
    view = await service.updateAgain();
    assert.equal(view.state, 'ready');
    assert.equal(view.version, 2);
    assert.equal(view.migration, undefined);
    assert.equal(view.before?.version, 1);
    assert.equal(
      await exists(path.join(root, 'support', 'made-up.json')),
      true,
    );
    await assert.rejects(
      service.updateAgain(),
      rejectsWith(FOLDER_REFUSALS.notUpdating),
    );

    view = await service.putBack();
    assert.equal(view.migration?.state, 'put-back');
    assert.equal(view.migration?.words, MIGRATION_WORDS['put-back']);
    assert.equal(view.version, 1);
    assert.equal(
      await exists(path.join(root, 'support', 'made-up.json')),
      false,
    );
    // Told as it changed, without a path in what is said.
    assert.equal(told.at(-1)?.migration?.state, 'put-back');
    assert.ok(!told.at(-1)?.migration?.words.includes('/'));

    view = await service.updateAgain();
    assert.equal(view.state, 'ready');
    assert.equal(view.version, 2);
  });

  test('things in a later form say how many need a newer Offlane, and which', async () => {
    quicklinks.items.set('q1', { value: { title: 'Mail' }, changed: 5 });
    quicklinks.items.set('q2', { value: { title: 'News' }, changed: 5 });
    const { service } = made();
    const root = await chooseNew(service);
    const version = path.join(root, 'support', 'version.json');
    // A later support version this Offlane may still write, which names
    // the Offlane it needs.
    await writeFile(
      version,
      JSON.stringify({
        ...(await readJson(version)),
        version: 2,
        writtenBy: '10.0.0',
        needsOfflane: '10.2.0',
      }),
    );
    const q1 = path.join(root, 'support', 'quicklinks', 'q1.json');
    await writeFile(
      q1,
      JSON.stringify({ ...(await readJson(q1)), format: 99, needs: 99 }),
    );
    const { view } = await service.check();
    assert.equal(view.state, 'ready');
    assert.equal(view.version, 2);
    assert.deepEqual(view.needs, { offlane: '10.2.0', things: 1 });
    assert.equal(view.newer, 1);

    // One that names an Offlane this one already passes says only how many.
    await writeFile(
      version,
      JSON.stringify({ ...(await readJson(version)), needsOfflane: '9.0.0' }),
    );
    assert.deepEqual((await service.check()).view.needs, { things: 1 });
  });

  test('a folder only a newer Offlane may write says which, and no count', async () => {
    const { service } = made();
    const root = await chooseNew(service);
    const version = path.join(root, 'support', 'version.json');
    await writeFile(
      version,
      JSON.stringify({
        ...(await readJson(version)),
        version: 3,
        needs: 3,
        writtenBy: '10.0.0',
        needsOfflane: '10.4.1',
      }),
    );
    const { view } = await service.check();
    assert.equal(view.state, 'newer');
    assert.equal(view.version, 3);
    assert.deepEqual(view.needs, { offlane: '10.4.1' });
    assert.deepEqual(told.at(-1)?.needs, { offlane: '10.4.1' });

    // A version file that can't be read says no version, and needs none.
    await writeFile(version, '{ not json');
    const after = (await service.check()).view;
    assert.equal(after.version, undefined);
    assert.equal(after.needs, undefined);
  });

  test('the folder is found again after it was renamed on its disk', async () => {
    const { service } = made();
    const root = await chooseNew(service);
    await service.quit(0);
    const renamed = path.join(home, 'My Offlane');
    await rename(root, renamed);
    const again = made();
    await again.service.start();
    await settled();
    assert.equal(again.service.view().path, renamed);
    assert.equal(again.service.view().state, 'ready');
    const mark = await readJson(path.join(notes, CHOSEN_FILE));
    assert.equal((mark.mark as { path: string }).path, renamed);
  });

  test('another folder in its place is never used for it', async () => {
    const { service } = made();
    const root = await chooseNew(service);
    await service.quit(0);
    // Gone, and another made where it was.
    await rm(root, { recursive: true });
    const stranger = made({ notesDir: path.join(base, 'stranger') });
    await stranger.service.choose(root, 'make');
    await settled();
    await stranger.service.quit(0);
    const strangerFile = await readFile(
      path.join(root, 'support', 'folder.json'),
      'utf8',
    );

    const again = made();
    await again.service.start();
    await settled();
    assert.equal(again.service.view().state, 'away');
    await again.service.saveNow();
    assert.equal(
      await readFile(path.join(root, 'support', 'folder.json'), 'utf8'),
      strangerFile,
    );
    assert.equal(await exists(path.join(root, 'support', 'quicklinks')), false);
  });

  test('another folder in its place never tells its version as this one’s', async () => {
    const { service } = made();
    const root = await chooseNew(service);
    await service.quit(0);
    await rm(root, { recursive: true });
    const stranger = made({ notesDir: path.join(base, 'stranger') });
    await stranger.service.choose(root, 'make');
    await settled();
    await stranger.service.quit(0);
    // The stranger was written by a later Offlane.
    const version = path.join(root, 'support', 'version.json');
    await writeFile(
      version,
      JSON.stringify({
        ...(await readJson(version)),
        version: 2,
        writtenBy: '10.0.0',
        needsOfflane: '10.4.1',
      }),
    );

    const again = made();
    await again.service.start();
    await settled();
    const view = again.service.view();
    assert.equal(view.state, 'away');
    assert.equal(view.version, undefined);
    assert.equal(view.needs, undefined);
  });

  test('a note of the folder that isn’t whole is as none', async () => {
    await mkdir(notes, { recursive: true });
    for (const text of ['{', '{"v":1,"mark":{"path":"relative"}}', '[]']) {
      await writeFile(path.join(notes, CHOSEN_FILE), text);
      const { service } = made();
      await service.start();
      assert.equal(service.view().state, 'none');
    }
  });

  test('a move copies everything, checks it, and uses the copy', async () => {
    const { service } = made();
    const root = await chooseNew(service);
    await mkdir(path.join(root, 'data', 'Films'), { recursive: true });
    await writeFile(path.join(root, 'data', 'Films', 'film.mp4'), 'frames');
    await writeFile(path.join(root, 'support', 'scripts', 'hello.sh'), 'echo');
    // A link is never followed or copied.
    await symlink('/etc/hosts', path.join(root, 'data', 'hosts'));
    const target = path.join(home, 'Moved');

    const asked = await service.move(target);
    assert.equal(asked.done, false);
    assert.equal(await exists(target), false);
    const moved = await service.move(target, 'make');
    await settled();
    assert.equal(moved.done, true);
    assert.equal(moved.done && moved.old, root);
    assert.equal(service.view().path, target);
    assert.equal(inUse.now()?.root, target);
    assert.equal(
      await readFile(path.join(target, 'data', 'Films', 'film.mp4'), 'utf8'),
      'frames',
    );
    assert.equal(
      await readFile(
        path.join(target, 'support', 'scripts', 'hello.sh'),
        'utf8',
      ),
      'echo',
    );
    assert.equal(await exists(path.join(target, 'data', 'hosts')), false);
    // The old one is left as it was, for the person to put in the Trash.
    assert.equal(
      await readFile(path.join(root, 'data', 'Films', 'film.mp4'), 'utf8'),
      'frames',
    );
    const mark = await readJson(path.join(notes, CHOSEN_FILE));
    assert.equal((mark.mark as { path: string }).path, target);
    assert.deepEqual(
      (await readdir(home)).filter((name) => name.startsWith(MOVING)),
      [],
    );
  });

  test('while a move is under way the folder is told where it is, being moved', async () => {
    const { service } = made();
    const root = await chooseNew(service);
    const target = path.join(home, 'Moved');
    const asked: Promise<unknown>[] = [];
    // Each answer is kept to look at once the move is over.
    const kept = (ask: Promise<unknown>) =>
      ask.then(
        () => null,
        (error: unknown) => error,
      );
    const seen = told.length;
    // Asked for on the first view told as being moved, so while the move
    // is under way: said to be under way, never that there is no folder.
    const push = told.push.bind(told);
    told.push = (...views: FolderView[]) => {
      for (const view of views) {
        push(view);
        if (view.moving && asked.length === 0) {
          asked.push(kept(service.saveNow()), kept(service.check()));
        }
      }
      return told.length;
    };
    const moved = await service.move(target, 'make');
    await settled();
    assert.equal(moved.done, true);
    assert.equal(asked.length, 2);
    for (const ask of asked) {
      assert.ok(rejectsWith(FOLDER_REFUSALS.moving)(await ask));
    }
    const during = told.slice(seen);
    const first = during.findIndex((view) => view.moving !== null);
    assert.ok(first >= 0);
    assert.deepEqual(during[first].moving, { from: root, to: target });
    assert.equal(during[first].path, root);
    // Never none, from the move's start to its end.
    for (const view of during.slice(first)) {
      assert.notEqual(view.state, 'none');
      assert.notEqual(view.path, null);
    }
    const last = during.at(-1);
    assert.equal(last?.moving, null);
    assert.equal(last?.path, target);
    assert.equal(service.view().moving, null);
    assert.equal(moved.done && moved.view.moving, null);
    // Once it is over, both work again.
    assert.equal((await service.saveNow()).path, target);
  });

  test('a save folder inside the folder moves with it, and nothing saved meanwhile is lost', async () => {
    let saveDir = '';
    const lateName = 'finished-at-the-switch.mp4';
    let oldResults = '';
    const { service } = made({
      saveFolder: {
        get: () => saveDir,
        set: async (dir) => {
          // A result finished just as the save folder was switched, still
          // written where the save folder was.
          await writeFile(path.join(oldResults, lateName), 'late');
          saveDir = dir;
        },
      },
    });
    const root = await chooseNew(service);
    oldResults = path.join(root, 'data', 'Results');
    await mkdir(oldResults, { recursive: true });
    await writeFile(path.join(oldResults, 'early.mp4'), 'early');
    saveDir = oldResults;
    const target = path.join(home, 'Moved');

    const moved = await service.move(target, 'make');
    await settled();
    assert.ok(moved.done);
    const newResults = path.join(target, 'data', 'Results');
    assert.equal(saveDir, newResults);
    assert.deepEqual(moved.results, {
      path: newResults,
      moved: true,
      note: RESULTS_NOTES.moved,
    });
    assert.equal(
      await readFile(path.join(newResults, 'early.mp4'), 'utf8'),
      'early',
    );
    assert.equal(
      await readFile(path.join(newResults, lateName), 'utf8'),
      'late',
    );
  });

  test('a result written and renamed while the folder is copied is in the new folder', async () => {
    let saveDir = '';
    let oldResults = '';
    let written = false;
    const { service } = made({
      saveFolder: {
        get: () => saveDir,
        set: (dir) => {
          saveDir = dir;
        },
      },
      // Part-way through the copy, a download goes on writing its partial
      // file, then renames it once finished; another result starts.
      copying: (entries) => {
        if (written || entries < 3) return;
        written = true;
        writeFileSync(path.join(oldResults, 'film.mp4.part'), 'all of it');
        renameSync(
          path.join(oldResults, 'film.mp4.part'),
          path.join(oldResults, 'film.mp4'),
        );
        writeFileSync(path.join(oldResults, 'next.mp4.part'), 'begun');
      },
    });
    const root = await chooseNew(service);
    oldResults = path.join(root, 'data', 'Results');
    await mkdir(oldResults, { recursive: true });
    // Reached first, before the copy's third entry.
    await writeFile(path.join(oldResults, 'film.mp4.part'), 'some');
    saveDir = oldResults;
    const target = path.join(home, 'Moved');

    const moved = await service.move(target, 'make');
    await settled();
    assert.ok(moved.done);
    assert.ok(written);
    const newResults = path.join(target, 'data', 'Results');
    assert.equal(saveDir, newResults);
    assert.equal(
      await readFile(path.join(newResults, 'film.mp4'), 'utf8'),
      'all of it',
    );
    assert.equal(
      await readFile(path.join(newResults, 'next.mp4.part'), 'utf8'),
      'begun',
    );
    // The partial file renamed meanwhile isn't left in the copy.
    assert.equal(await exists(path.join(newResults, 'film.mp4.part')), false);
  });

  test('work saving results is held for the move, then pointed at the new place', async () => {
    let saveDir = '';
    const steps: string[] = [];
    const { service } = made({
      saveFolder: {
        get: () => saveDir,
        set: (dir) => {
          steps.push('set');
          saveDir = dir;
        },
        hold: async () => {
          steps.push('hold');
          return () => steps.push('release');
        },
        follow: (from, to) => steps.push(`follow ${from} → ${to}`),
      },
    });
    const root = await chooseNew(service);
    saveDir = path.join(root, 'data');
    await mkdir(saveDir, { recursive: true });
    const target = path.join(home, 'Moved');
    await service.move(target, 'make');
    const follow = `follow ${path.join(root, 'data')} → ${path.join(target, 'data')}`;
    assert.deepEqual(steps, ['hold', 'set', follow, follow, 'release']);
  });

  test('a move that fails once the copy’s session is made ends that session', async () => {
    const target = path.join(home, 'Moved');
    // Taking the copy into use fails; the old folder still can be.
    class Failing extends OfflaneFolderInUse {
      override async use(
        root: string,
        stop: Parameters<OfflaneFolderInUse['use']>[1],
      ) {
        if (root === target) throw new Error('No.');
        return super.use(root, stop);
      }
    }
    const failing = new Failing();
    const { service } = made({ inUseOf: failing });
    const root = await chooseNew(service);
    await assert.rejects(
      service.move(target, 'make'),
      rejectsWith(FOLDER_REFUSALS.notMoved),
    );
    await settled();
    const ofCopy = sessions.filter(({ session }) => session.root === target);
    assert.equal(ofCopy.length, 1);
    assert.ok(ended.has(ofCopy[0].session));
    assert.equal(service.view().path, root);
    assert.equal(failing.now()?.root, root);
    assert.equal(await exists(target), false);
  });

  test('results saved in the folder itself never bring an older file over its own', async () => {
    let saveDir = '';
    let target = '';
    const { service } = made({
      saveFolder: {
        get: () => saveDir,
        set: async (dir) => {
          // The copy's session writes one of the folder's own files just
          // as the save folder is switched; a result is saved meanwhile.
          await writeFile(
            path.join(target, 'support', 'own.json'),
            '{"written":"by the new session"}',
          );
          await writeFile(path.join(root, 'late.mp4'), 'late');
          saveDir = dir;
        },
      },
    });
    const root = await chooseNew(service);
    await writeFile(path.join(root, 'support', 'own.json'), '{"old":1}');
    await writeFile(path.join(root, 'early.mp4'), 'early');
    saveDir = root;
    target = path.join(home, 'Moved');
    const moved = await service.move(target, 'make');
    assert.ok(moved.done);
    assert.equal(saveDir, target);
    assert.equal(
      await readFile(path.join(target, 'support', 'own.json'), 'utf8'),
      '{"written":"by the new session"}',
    );
    assert.equal(
      await readFile(path.join(target, 'early.mp4'), 'utf8'),
      'early',
    );
    assert.equal(await readFile(path.join(target, 'late.mp4'), 'utf8'), 'late');
  });

  test('a move finishing as Offlane quits leaves no session going', async () => {
    const target = path.join(home, 'Moved');
    let quitting: Promise<void> | null = null;
    // Offlane quits just as the copy comes into use.
    class Quitting extends OfflaneFolderInUse {
      quit: (() => Promise<void>) | null = null;
      override async use(
        root: string,
        stop: Parameters<OfflaneFolderInUse['use']>[1],
      ) {
        await super.use(root, stop);
        if (root === target) quitting = this.quit?.() ?? null;
      }
    }
    const quits = new Quitting();
    const { service } = made({ inUseOf: quits });
    quits.quit = () => service.quit(0);
    await chooseNew(service);
    const before = sessions.length;
    await service.move(target, 'make');
    await quitting;
    await new Promise((resolve) => setImmediate(resolve));
    const ofCopy = sessions.slice(before).map(({ session }) => session);
    assert.equal(ofCopy.length, 1);
    assert.equal(ofCopy[0].root, target);
    // Ended by the quit, and never started after it.
    assert.ok(ended.has(ofCopy[0]));
    assert.equal(begun.has(ofCopy[0]), false);
    // Noted where it now is, for the next start.
    const mark = await readJson(path.join(notes, CHOSEN_FILE));
    assert.equal((mark.mark as { path: string }).path, target);
  });

  test('a save folder outside the folder is left where it is', async () => {
    const outside = path.join(home, 'Downloads');
    await mkdir(outside);
    let setTo: string | null = null;
    const { service } = made({
      saveFolder: {
        get: () => outside,
        set: (dir) => {
          setTo = dir;
        },
      },
    });
    await chooseNew(service);
    const moved = await service.move(path.join(home, 'Moved'), 'make');
    assert.ok(moved.done);
    assert.equal(setTo, null);
    assert.deepEqual(moved.results, {
      path: outside,
      moved: false,
      note: RESULTS_NOTES.stayed,
    });
  });

  test('a save folder inside the folder not made yet moves with it', async () => {
    let saveDir = '';
    const { service } = made({
      saveFolder: {
        get: () => saveDir,
        set: (dir) => {
          saveDir = dir;
        },
      },
    });
    const root = await chooseNew(service);
    saveDir = path.join(root, 'data', 'Not Yet');
    const target = path.join(home, 'Moved');
    const moved = await service.move(target, 'make');
    assert.ok(moved.done);
    assert.equal(saveDir, path.join(target, 'data', 'Not Yet'));
    assert.equal(moved.results?.moved, true);
  });

  test('a save folder that can’t be switched keeps results where they were', async () => {
    let saveDir = '';
    const { service } = made({
      saveFolder: {
        get: () => saveDir,
        set: () => {
          throw new Error('No.');
        },
      },
    });
    const root = await chooseNew(service);
    saveDir = path.join(root, 'data');
    const target = path.join(home, 'Moved');
    const moved = await service.move(target, 'make');
    assert.ok(moved.done);
    assert.equal(service.view().path, target);
    assert.deepEqual(moved.results, {
      path: saveDir,
      moved: false,
      note: RESULTS_NOTES.notMoved,
    });
  });

  test('a copy a stopped move left half made is cleared at the next start', async () => {
    const half = path.join(home, `${MOVING}abc123`);
    await mkdir(path.join(half, 'support'), { recursive: true });
    await writeFile(path.join(half, 'support', 'folder.json'), '{}');
    const theirs = path.join(home, 'Mine');
    await mkdir(theirs);
    await mkdir(notes, { recursive: true });
    await writeFile(
      path.join(notes, MOVING_FILE),
      JSON.stringify({ v: 1, dir: home }),
    );
    const { service } = made();
    await service.start();
    assert.equal(await exists(half), false);
    assert.equal(await exists(theirs), true);
    assert.equal(await exists(path.join(notes, MOVING_FILE)), false);
  });

  test('a move is refused to where the folder is, or to another one', async () => {
    const { service } = made();
    const root = await chooseNew(service);
    await assert.rejects(
      service.move(root, 'make'),
      rejectsWith(FOLDER_REFUSALS.sameForMove),
    );
    const other = made({
      notesDir: path.join(base, 'other'),
      inUseOf: new OfflaneFolderInUse(),
    });
    await other.service.choose(path.join(home, 'Other'), 'make');
    await settled();
    await assert.rejects(
      service.move(path.join(home, 'Other'), 'make'),
      rejectsWith(FOLDER_REFUSALS.openForMove),
    );
    // Inside the folder itself is inside an Offlane folder.
    await assert.rejects(
      service.move(path.join(root, 'data', 'Inner'), 'make'),
      rejectsWith(PICK_REFUSALS['inside-offlane']),
    );
    assert.equal(service.view().path, root);
  });

  test('letting the folder go leaves it whole and forgets it on this Mac', async () => {
    snippets.items.set('s1', { value: { title: 'Secret' }, changed: 3 });
    const { service, macKey } = made();
    const root = await chooseNew(service);
    await service.setPassword(PASSWORD);
    assert.ok(await exists(path.join(notes, MAC_KEY_FILE)));
    // Scripts that can't be copied back keep the folder in use.
    const failing = inUse.beforeStopping(async () => {
      throw new ScriptsNotMoved('No.');
    });
    await assert.rejects(
      service.stop(),
      rejectsWith(FOLDER_REFUSALS.scriptsNotCopied),
    );
    assert.equal(inUse.now()?.root, root);
    failing();

    // A copy from before an update, and a note that one was put back.
    await mkdir(path.join(notes, BEFORE_DIR, '1-0123456789ab'), {
      recursive: true,
    });
    await writeFile(path.join(notes, PUT_BACK_FILE), '{}');

    const before = changes;
    const view = await service.stop();
    assert.equal(view.state, 'none');
    assert.equal(await exists(path.join(notes, BEFORE_DIR)), false);
    assert.equal(await exists(path.join(notes, PUT_BACK_FILE)), false);
    assert.equal(view.path, null);
    assert.equal(inUse.now(), null);
    assert.equal(await exists(path.join(notes, CHOSEN_FILE)), false);
    assert.equal(await exists(path.join(notes, MAC_KEY_FILE)), false);
    assert.equal(await macKey.read('anything'), null);
    // The folder and what it holds stay; this Mac keeps its own copy.
    assert.ok(await exists(path.join(root, 'support', 'folder.json')));
    assert.ok(snippets.items.has('s1'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(changes > before);
    // Nothing is in use at the next start.
    const again = made();
    await again.service.start();
    assert.equal(again.service.view().state, 'none');
  });

  test('a folder let go of during a move stays let go of', async () => {
    const { service } = made();
    await chooseNew(service);
    const target = path.join(home, 'Moved');
    // Erase All lets the folder go while the move is under way.
    const moving = service.move(target, 'make');
    await inUse.stopUsing();
    await assert.rejects(moving, rejectsWith(FOLDER_REFUSALS.none));
    assert.equal(inUse.now(), null);
    assert.equal(service.view().state, 'none');
    assert.equal(await exists(path.join(notes, CHOSEN_FILE)), false);
    assert.equal(await exists(target), false);
  });

  test('a key typed as the folder is let go of is not kept', async () => {
    const { service, macKey } = made();
    const root = await chooseNew(service);
    await service.setPassword(PASSWORD);
    await macKey.forget();
    await service.stop();
    const second = made();
    await second.service.choose(root, 'open');
    await settled();
    // Erase All lets the folder go while the password is being tried.
    const session = sessions.at(-1)!.session;
    const read = session.folderFile.bind(session);
    session.folderFile = async () => {
      const file = await read();
      await inUse.stopUsing();
      return file;
    };
    await assert.rejects(
      second.service.unlock(PASSWORD),
      rejectsWith(FOLDER_REFUSALS.notNow),
    );
    assert.equal(await exists(path.join(notes, MAC_KEY_FILE)), false);
  });

  test('a password set as the folder is let go of leaves no key', async () => {
    const { service } = made();
    await chooseNew(service);
    const session = sessions.at(-1)!.session;
    const read = session.folderFile.bind(session);
    session.folderFile = async () => {
      const file = await read();
      await inUse.stopUsing();
      return file;
    };
    await assert.rejects(
      service.setPassword(PASSWORD),
      rejectsWith(FOLDER_REFUSALS.notSet),
    );
    assert.equal(await exists(path.join(notes, MAC_KEY_FILE)), false);
  });

  test('a folder chosen as Offlane quits is not used', async () => {
    const { service } = made();
    const choosing = service.choose(path.join(home, 'Offlane'), 'make');
    await service.quit(0);
    await assert.rejects(choosing, rejectsWith(FOLDER_REFUSALS.notNow));
    assert.equal(sessions.length, 0);
    assert.equal(inUse.now(), null);
  });

  test('a part that can’t join ends the session, and those joined leave', async () => {
    const left: string[] = [];
    const { service } = made({
      parts: [
        () => () => left.push('first'),
        () => {
          throw new Error('No.');
        },
      ],
    });
    await assert.rejects(
      service.choose(path.join(home, 'Offlane'), 'make'),
      rejectsWith(FOLDER_REFUSALS.notNow),
    );
    assert.deepEqual(left, ['first']);
    assert.equal(inUse.now(), null);
    // Nothing is noted, so the next start doesn't try it again.
    assert.equal(await exists(path.join(notes, CHOSEN_FILE)), false);
  });

  test('Storage counts the folder’s own part, and never clears it', async () => {
    const { service } = made();
    const root = await chooseNew(service);
    const userData = path.join(base, 'userData');
    await mkdir(userData);
    const inventory = new StorageInventory({
      userData,
      home,
      saveFolder: () => home,
      savedFiles: () => [],
      systemFiles: [],
      actions: {},
      offlaneFolder: () => inUse.now()?.root ?? null,
    });
    const item = (await inventory.report()).items.find(
      (each) => each.id === 'offlane-folder',
    );
    assert.ok(item);
    assert.ok(item.size > 0);
    // Each part is sized, results apart from what Offlane keeps; the parts
    // of `support` make it whole.
    const parts = item.parts;
    assert.ok(parts);
    assert.equal(parts.support.size, item.size);
    assert.equal(parts.support.files, item.files);
    assert.equal(parts.data.files, 0);
    const inSupport = Object.values(parts.inSupport);
    assert.equal(
      inSupport.reduce((sum, each) => sum + each.size, 0),
      parts.support.size,
    );
    assert.ok(parts.inSupport.other.files >= 2);
    assert.equal(item.clear, null);
    assert.equal(item.location, '~/Offlane');
    assert.equal(await inventory.revealPath('offlane-folder'), root);
    assert.equal(inventory.clearable('offlane-folder'), false);
    await service.stop();
    assert.equal(
      (await inventory.report()).items.some(
        (each) => each.id === 'offlane-folder',
      ),
      false,
    );
  });
});

describe('copying the folder for a move', () => {
  test('where results are saved, files may change as they are copied; elsewhere not', async () => {
    const from = path.join(base, 'from');
    const results = path.join(from, 'data', 'Results');
    await mkdir(results, { recursive: true });
    await mkdir(path.join(from, 'support'));
    await writeFile(path.join(from, 'support', 'a.json'), '{}');
    for (const name of ['a.part', 'b.mp4', 'c.mp4']) {
      await writeFile(path.join(results, name), name);
    }
    // Each file in the results is grown, renamed or taken away as it is
    // reached.
    let changed = false;
    const copy = await copyFolder(from, path.join(base, 'to'), {
      loose: [results],
      progress: () => {
        if (changed) return;
        changed = true;
        writeFileSync(path.join(results, 'b.mp4'), 'b.mp4 and more');
        renameSync(path.join(results, 'a.part'), path.join(results, 'a.mp4'));
        rmSync(path.join(results, 'c.mp4'));
      },
    });
    assert.ok(changed);
    assert.ok(copy.loose.every((file) => file.startsWith('data')));
    await catchUp(
      results,
      path.join(base, 'to', 'data', 'Results'),
      copy.loose.map((file) =>
        path.relative(path.join('data', 'Results'), file),
      ),
    );
    assert.deepEqual(
      (await readdir(path.join(base, 'to', 'data', 'Results'))).sort(),
      ['a.mp4', 'b.mp4'],
    );
    assert.equal(
      await readFile(path.join(base, 'to', 'data', 'Results', 'b.mp4'), 'utf8'),
      'b.mp4 and more',
    );

    // A file that changes after it was copied, anywhere else, fails the
    // copy, leaving nothing: with three entries, the second is a file
    // copied by the time the third is reached.
    const strict = path.join(base, 'strict-from');
    await mkdir(path.join(strict, 'support'), { recursive: true });
    await writeFile(path.join(strict, 'support', 'a.json'), '{}');
    await writeFile(path.join(strict, 'support', 'b.json'), '{}');
    await assert.rejects(
      copyFolder(strict, path.join(base, 'strict'), {
        progress: (entries) => {
          if (entries !== 3) return;
          writeFileSync(path.join(strict, 'support', 'a.json'), '{"a":1}');
          writeFileSync(path.join(strict, 'support', 'b.json'), '{"b":1}');
        },
      }),
      CopyFailed,
    );
    assert.equal(await exists(path.join(base, 'strict')), false);

    // The same when results are saved in the folder itself: its own part
    // is still compared.
    await writeFile(path.join(strict, 'support', 'a.json'), '{}');
    await writeFile(path.join(strict, 'support', 'b.json'), '{}');
    await assert.rejects(
      copyFolder(strict, path.join(base, 'strict'), {
        loose: [strict],
        strict: [path.join(strict, 'support')],
        progress: (entries) => {
          if (entries !== 3) return;
          writeFileSync(path.join(strict, 'support', 'a.json'), '{"a":1}');
          writeFileSync(path.join(strict, 'support', 'b.json'), '{"b":1}');
        },
      }),
      CopyFailed,
    );
    assert.equal(await exists(path.join(base, 'strict')), false);
  });

  test('what was written since the copy is copied too, and nothing else', async () => {
    const from = path.join(base, 'from');
    const to = path.join(base, 'to');
    await mkdir(path.join(from, 'Films'), { recursive: true });
    await writeFile(path.join(from, 'Films', 'one.mp4'), 'one');
    await writeFile(path.join(from, 'growing.mp4'), 'part');
    await copyFolder(from, to);
    // Written after the copy: a new file, a new folder, one that grew.
    await writeFile(path.join(from, 'Films', 'two.mp4'), 'two');
    await mkdir(path.join(from, 'New'));
    await writeFile(path.join(from, 'New', 'three.mp4'), 'three');
    await writeFile(path.join(from, 'growing.mp4'), 'part and the rest');
    await symlink('/etc/hosts', path.join(from, 'hosts'));
    // Kept in the copy, though no longer where it came from.
    await writeFile(path.join(to, 'only-here.txt'), 'kept');
    assert.equal(await catchUp(from, to), 3);
    assert.equal(
      await readFile(path.join(to, 'Films', 'two.mp4'), 'utf8'),
      'two',
    );
    assert.equal(
      await readFile(path.join(to, 'New', 'three.mp4'), 'utf8'),
      'three',
    );
    assert.equal(
      await readFile(path.join(to, 'growing.mp4'), 'utf8'),
      'part and the rest',
    );
    assert.equal(await exists(path.join(to, 'hosts')), false);
    assert.ok(await exists(path.join(to, 'only-here.txt')));
    assert.deepEqual(
      (await readdir(to)).filter((name) => name.startsWith(MOVING)),
      [],
    );
    // Nothing more to do the second time.
    assert.equal(await catchUp(from, to), 0);
  });

  test('a place holding something refuses it, and nothing is left', async () => {
    const from = path.join(base, 'from');
    await mkdir(path.join(from, 'support'), { recursive: true });
    await writeFile(path.join(from, 'support', 'a.json'), '{}');
    const to = path.join(base, 'to');
    await mkdir(to);
    await writeFile(path.join(to, 'theirs.txt'), 'theirs');
    await assert.rejects(copyFolder(from, to), CopyFailed);
    assert.deepEqual(await readdir(to), ['theirs.txt']);
    assert.deepEqual(
      (await readdir(base)).filter((name) => name.startsWith(MOVING)),
      [],
    );
  });

  test('only what the Finder leaves by itself is taken away', async () => {
    const from = path.join(base, 'from');
    await mkdir(from);
    await writeFile(path.join(from, 'a'), 'a');
    const to = path.join(base, 'to');
    await mkdir(to);
    await writeFile(path.join(to, '.DS_Store'), '');
    const copied = await copyFolder(from, to);
    assert.deepEqual(copied, { files: 1, bytes: 1, left: 0, loose: [] });
    assert.deepEqual(await readdir(to), ['a']);
  });

  test('a link in the folder’s place is refused, and a stop ends it', async () => {
    const real = path.join(base, 'real');
    await mkdir(real);
    await writeFile(path.join(real, 'a'), 'a');
    await symlink(real, path.join(base, 'link'));
    await assert.rejects(
      copyFolder(path.join(base, 'link'), path.join(base, 'to')),
      CopyFailed,
    );
    await assert.rejects(
      copyFolder(real, path.join(base, 'to'), { stopped: () => true }),
      CopyFailed,
    );
    assert.equal(await exists(path.join(base, 'to')), false);
  });
});

describe('opening a folder that is in use already', () => {
  /** Mac A makes the folder, with a password and a quicklink, and quits;
   *  Mac B, another notes folder with a working copy of its own, then
   *  picks it. */
  async function usedElsewhere() {
    const a = made();
    quicklinks.items.set('q1', { value: { title: 'From A' }, changed: 3 });
    const root = await chooseNew(a.service);
    await a.service.setPassword(PASSWORD);
    await a.service.saveNow();
    await a.service.quit(0);
    const notesB = path.join(base, 'notes-b');
    const linksB = new MemoryKind('quicklink');
    linksB.items.set('q1', { value: { title: 'From B' }, changed: 5 });
    linksB.items.set('q9', { value: { title: 'Only B' }, changed: 5 });
    const b = made({
      notesDir: notesB,
      inUseOf: new OfflaneFolderInUse(),
      parts: [
        ({ inStep }) => {
          inStep.join(linksB);
          return () => {};
        },
      ],
    });
    return { root, notesB, linksB, b };
  }

  test('says what it holds before it is opened, and changes nothing', async () => {
    const { root, notesB, b } = await usedElsewhere();
    const before = await readFile(
      path.join(root, 'support', 'folder.json'),
      'utf8',
    );
    const asked = await b.service.choose(root);
    assert.equal(asked.done, false);
    assert.ok(!asked.done && asked.pick.use === 'open');
    const inside =
      !asked.done && asked.pick.use === 'open' && asked.pick.inside;
    assert.ok(inside);
    assert.equal(inside.locked, true);
    assert.equal(inside.usedBy, 'unknown');
    assert.deepEqual(inside.short, []);
    assert.ok(inside.holds.some((each) => each.name === 'quicklinks'));
    assert.equal(
      await readFile(path.join(root, 'support', 'folder.json'), 'utf8'),
      before,
    );
    assert.equal(await exists(path.join(notesB, CHOSEN_FILE)), false);
  });

  test('a wrong password changes nothing', async () => {
    const { root, notesB, b } = await usedElsewhere();
    const before = await readFile(
      path.join(root, 'support', 'folder.json'),
      'utf8',
    );
    await assert.rejects(
      b.service.choose(root, 'open', {
        clash: 'both',
        password: 'not the password at all',
      }),
      rejectsWith(FOLDER_KEY_PROBLEMS.password),
    );
    assert.equal(b.service.view().state, 'none');
    assert.equal(
      await readFile(path.join(root, 'support', 'folder.json'), 'utf8'),
      before,
    );
    for (const name of [CHOSEN_FILE, MAC_KEY_FILE, OPENING_FILE]) {
      assert.equal(await exists(path.join(notesB, name)), false, name);
    }
  });

  test('with its password and a choice, it is named as this Mac’s and taken in', async () => {
    const { root, notesB, linksB, b } = await usedElsewhere();
    const chosen = await b.service.choose(root, 'open', {
      clash: 'folder',
      password: PASSWORD,
    });
    assert.equal(chosen.done, true);
    await settled();
    const view = b.service.view();
    assert.equal(view.state, 'ready');
    assert.equal(view.private, 'saved');
    assert.equal(view.opening, undefined);
    assert.equal(linksB.items.get('q1')?.value.title, 'From A');
    assert.ok(
      await exists(path.join(root, 'support', 'quicklinks', 'q9.json')),
    );
    const own = await readJson(path.join(root, 'support', 'folder.json'));
    assert.equal(
      own[USED_BY],
      await thisMacId(notesB, async () => `machine-${notesB}`),
    );
    assert.ok(await b.macKey.read(String(own.id)));
    assert.equal(await exists(path.join(notesB, OPENING_FILE)), false);
  });

  test('without its password, what is private waits, and is opened once it is typed', async () => {
    const { root, b } = await usedElsewhere();
    await b.service.choose(root, 'open', { clash: 'both' });
    await settled();
    const view = b.service.view();
    assert.equal(view.state, 'locked');
    assert.equal(view.opening, undefined);
    await b.service.unlock(PASSWORD);
    assert.equal(b.service.view().private, 'saved');
  });

  /** A choice noted for an opening of the folder at `root` that never
   *  finished: everything of `quicklink` to be the folder's. */
  async function plantOpening(notes: string, root: string) {
    const own = await readJson(path.join(root, 'support', 'folder.json'));
    await mkdir(notes, { recursive: true });
    await writeFile(
      path.join(notes, OPENING_FILE),
      JSON.stringify(
        openingNote({
          folder: String(own.id),
          clash: 'folder',
          setUpLike: false,
          claim: true,
          left: ['quicklink'],
          short: null,
        }),
      ),
    );
  }

  test('let go of before it is done, nothing of the choice is left', async () => {
    const { root, notesB, b } = await usedElsewhere();
    await b.service.choose(root, 'open', { clash: 'mac' });
    await settled();
    await plantOpening(notesB, root);
    await b.service.stop();
    assert.equal(await exists(path.join(notesB, OPENING_FILE)), false);
  });

  test('chosen again with no choice, an earlier one is never carried out', async () => {
    const { root, notesB, linksB, b } = await usedElsewhere();
    await plantOpening(notesB, root);
    await b.service.choose(root, 'open');
    await settled();
    assert.equal(b.service.view().state, 'elsewhere');
    assert.equal(linksB.items.get('q1')?.value.title, 'From B');
    assert.equal(await exists(path.join(notesB, OPENING_FILE)), false);
  });

  test('a choice is only for a folder in use already', async () => {
    const { service } = made();
    const root = path.join(home, 'Offlane');
    await assert.rejects(
      service.choose(root, 'make', { clash: 'both' }),
      rejectsWith(FOLDER_REFUSALS.notOpen),
    );
    await assert.rejects(
      service.choose(root, 'make', { clash: 'every' as never }),
      rejectsWith(FOLDER_REFUSALS.notOpen),
    );
    assert.equal(await exists(root), false);
  });

  test('used here with a choice, another Mac’s folder is taken in by it', async () => {
    const { root, linksB, b } = await usedElsewhere();
    // Chosen the way an older app did: noted, then left to another Mac.
    await b.service.choose(root, 'open');
    await settled();
    assert.equal(b.service.view().state, 'elsewhere');
    const view = await b.service.useHere({ clash: 'mac' });
    assert.equal(view.state, 'locked');
    assert.equal(linksB.items.get('q1')?.value.title, 'From B');
    const file = await readJson(
      path.join(root, 'support', 'quicklinks', 'q1.json'),
    );
    assert.equal((file.value as Record<string, unknown>).title, 'From B');
  });
});
describe('after a move, where the folder was', () => {
  /** A Trash in this test's folder: what is put in it is moved there. */
  function fakeTrash() {
    const binned: string[] = [];
    const trash = async (dir: string) => {
      const bin = path.join(base, 'Trash');
      await mkdir(bin, { recursive: true });
      await rename(dir, path.join(bin, `${binned.length}`));
      binned.push(dir);
    };
    return { binned, trash };
  }

  /** Chooses a folder with a file in it, and moves it to `~/Moved`. */
  async function moveOnce(service: OfflaneFolderService) {
    const root = await chooseNew(service);
    await mkdir(path.join(root, 'data'), { recursive: true });
    await writeFile(path.join(root, 'data', 'film.mp4'), 'frames');
    const target = path.join(home, 'Moved');
    const moved = await service.move(target, 'make');
    await settled();
    assert.equal(moved.done, true);
    return { root, target, moved };
  }

  test('is offered for the Trash, and goes there only when asked', async () => {
    const { binned, trash } = fakeTrash();
    const { service } = made({ trash });
    const { root, target, moved } = await moveOnce(service);
    assert.equal(moved.done && moved.view.old, root);
    assert.equal(service.view().old, root);
    assert.equal(told.at(-1)?.old, root);
    // Left whole until the person says so.
    assert.equal(
      await readFile(path.join(root, 'data', 'film.mp4'), 'utf8'),
      'frames',
    );
    assert.ok(await exists(path.join(notes, OLD_FILE)));

    const done = await service.trashOld();
    assert.deepEqual(binned, [root]);
    assert.equal(done.note, OLD_NOTES.trashed);
    assert.equal(done.view.old, undefined);
    assert.equal(done.view.path, target);
    assert.equal(told.at(-1)?.old, undefined);
    assert.equal(await exists(root), false);
    assert.equal(await exists(path.join(notes, OLD_FILE)), false);
    // The moved folder is untouched, and still in use.
    assert.equal(
      await readFile(path.join(target, 'data', 'film.mp4'), 'utf8'),
      'frames',
    );
    assert.equal(inUse.now()?.root, target);
    await assert.rejects(
      service.trashOld(),
      rejectsWith(FOLDER_REFUSALS.noOld),
    );
    await assert.rejects(service.keepOld(), rejectsWith(FOLDER_REFUSALS.noOld));
  });

  test('can be kept, and is then no longer offered', async () => {
    const { binned, trash } = fakeTrash();
    const { service } = made({ trash });
    const { root } = await moveOnce(service);
    const kept = await service.keepOld();
    assert.equal(kept.note, OLD_NOTES.kept);
    assert.equal(kept.view.old, undefined);
    assert.equal(await exists(path.join(notes, OLD_FILE)), false);
    assert.ok(await exists(path.join(root, 'support', 'folder.json')));
    await assert.rejects(
      service.trashOld(),
      rejectsWith(FOLDER_REFUSALS.noOld),
    );
    assert.deepEqual(binned, []);
  });

  test('is still offered after Offlane starts again', async () => {
    const { service } = made();
    const { root, target } = await moveOnce(service);
    await service.quit(0);
    const { binned, trash } = fakeTrash();
    const again = made({ trash });
    await again.service.start();
    await settled();
    assert.equal(again.service.view().path, target);
    assert.equal(again.service.view().old, root);
    await again.service.trashOld();
    assert.deepEqual(binned, [root]);
  });

  test('a note of it for another folder, or not whole, is dropped at start', async () => {
    const { service } = made();
    await moveOnce(service);
    await service.quit(0);
    const note = path.join(notes, OLD_FILE);
    const kept = await readJson(note);
    for (const text of [
      JSON.stringify({ ...kept, mark: { ...(kept.mark as object), id: 'x' } }),
      '{"v":1,',
      JSON.stringify({ v: 1, mark: { path: 'relative', id: 'x' } }),
    ]) {
      await writeFile(note, text);
      const again = made();
      await again.service.start();
      await settled();
      assert.equal(again.service.view().old, undefined);
      assert.equal(await exists(note), false);
      await again.service.quit(0);
    }
  });

  test('one put in its place since, even with the same id, is never binned', async () => {
    const { binned, trash } = fakeTrash();
    const { service } = made({ trash });
    const { root } = await moveOnce(service);
    // The old folder is renamed away, and a copy of it put where it was.
    await rename(root, path.join(home, 'Aside'));
    await mkdir(path.join(root, 'support'), { recursive: true });
    await writeFile(
      path.join(root, 'support', 'folder.json'),
      await readFile(path.join(home, 'Aside', 'support', 'folder.json')),
    );
    await assert.rejects(
      service.trashOld(),
      rejectsWith(FOLDER_REFUSALS.oldChanged),
    );
    assert.deepEqual(binned, []);
    assert.ok(await exists(path.join(root, 'support', 'folder.json')));
    // And no longer offered.
    assert.equal(service.view().old, undefined);
    assert.equal(await exists(path.join(notes, OLD_FILE)), false);
  });

  test('one that has gone, or became a link, is left alone', async () => {
    const { binned, trash } = fakeTrash();
    const { service } = made({ trash });
    const { root, target } = await moveOnce(service);
    await rename(root, path.join(home, 'Aside'));
    // A link to the folder in use where the old one was.
    await symlink(target, root);
    await assert.rejects(
      service.trashOld(),
      rejectsWith(FOLDER_REFUSALS.oldChanged),
    );
    assert.deepEqual(binned, []);
    assert.ok(await exists(path.join(target, 'support', 'folder.json')));
  });

  test('isn’t binned, and is still offered, while the folder in use is away', async () => {
    const { binned, trash } = fakeTrash();
    const { service } = made({ trash });
    const { root, target } = await moveOnce(service);
    // The moved folder's disk is unplugged: the old one may be the only
    // copy there is, so it stays, and is offered again once it is back.
    const aside = path.join(base, 'Unplugged');
    await rename(target, aside);
    await assert.rejects(
      service.trashOld(),
      rejectsWith(FOLDER_REFUSALS.notNow),
    );
    assert.deepEqual(binned, []);
    assert.equal(service.view().old, root);
    assert.ok(await exists(path.join(notes, OLD_FILE)));
    await rename(aside, target);
    await service.trashOld();
    assert.deepEqual(binned, [root]);
  });

  test('isn’t binned once the folder in use was put inside it', async () => {
    const { binned, trash } = fakeTrash();
    const { service } = made({ trash });
    const { root, target } = await moveOnce(service);
    await service.quit(0);
    // The person drags the moved folder into the old one, on the same
    // disk, and Offlane finds it there at the next start.
    const inside = path.join(root, 'data', 'Moved');
    await rename(target, inside);
    const again = made({
      trash,
      inUseOf: new OfflaneFolderInUse(),
    });
    // Found by its numbers, as a Mac's disk would say where it went.
    const mark = (await readJson(path.join(notes, CHOSEN_FILE))).mark as {
      device: string;
      inode: string;
    };
    await writeFile(
      path.join(notes, CHOSEN_FILE),
      JSON.stringify({ v: 1, mark: { ...mark, path: inside } }),
    );
    await again.service.start();
    await settled();
    assert.equal(again.service.view().path, inside);
    assert.equal(again.service.view().old, root);
    await assert.rejects(
      again.service.trashOld(),
      rejectsWith(FOLDER_REFUSALS.oldChanged),
    );
    assert.deepEqual(binned, []);
    assert.ok(await exists(path.join(inside, 'support', 'folder.json')));
  });

  test('isn’t binned while results are still saved in it', async () => {
    const { binned, trash } = fakeTrash();
    let saveDir = '';
    const { service } = made({
      trash,
      saveFolder: {
        get: () => saveDir,
        // The save folder can't be switched, so results stay in the old one.
        set: () => {
          throw new Error('No.');
        },
      },
    });
    const root = path.join(home, 'Offlane');
    saveDir = path.join(root, 'data');
    await service.choose(root, 'make');
    await settled();
    const moved = await service.move(path.join(home, 'Moved'), 'make');
    assert.equal(moved.done && moved.results?.note, RESULTS_NOTES.notMoved);
    await assert.rejects(
      service.trashOld(),
      rejectsWith(FOLDER_REFUSALS.oldHoldsResults),
    );
    assert.deepEqual(binned, []);
    // Still offered, for once results go elsewhere.
    assert.equal(service.view().old, root);
    saveDir = path.join(home, 'Results');
    await service.trashOld();
    assert.deepEqual(binned, [root]);
  });

  test('a Trash that fails leaves it, and still offers it', async () => {
    const { service } = made({
      trash: async () => {
        throw new Error('No.');
      },
    });
    const { root } = await moveOnce(service);
    await assert.rejects(
      service.trashOld(),
      rejectsWith(FOLDER_REFUSALS.notTrashed),
    );
    assert.ok(await exists(path.join(root, 'support', 'folder.json')));
    assert.equal(service.view().old, root);
    // Without a Trash at all, the same.
    const { service: bare } = made({ notesDir: path.join(base, 'bare') });
    await assert.rejects(bare.trashOld(), rejectsWith(FOLDER_REFUSALS.none));
  });

  test('stopping the folder forgets it, and leaves both folders whole', async () => {
    const { binned, trash } = fakeTrash();
    const { service } = made({ trash });
    const { root, target } = await moveOnce(service);
    await service.stop();
    assert.equal(service.view().old, undefined);
    assert.equal(await exists(path.join(notes, OLD_FILE)), false);
    assert.ok(await exists(path.join(root, 'support', 'folder.json')));
    assert.ok(await exists(path.join(target, 'support', 'folder.json')));
    await assert.rejects(service.trashOld(), rejectsWith(FOLDER_REFUSALS.none));
    assert.deepEqual(binned, []);
  });

  test('a second move offers only where the folder was last', async () => {
    const { binned, trash } = fakeTrash();
    const { service } = made({ trash });
    const { root, target } = await moveOnce(service);
    const last = path.join(home, 'Again');
    await service.move(last, 'make');
    await settled();
    assert.equal(service.view().old, target);
    await service.trashOld();
    assert.deepEqual(binned, [target]);
    assert.ok(await exists(path.join(root, 'support', 'folder.json')));
    assert.equal(service.view().path, last);
  });
});

/** The save folder's setting, faked as the settings' store keeps it: it
 *  tells each watcher as it changes. */
function saveSetting(start: string) {
  let dir = start;
  const listeners = new Set<() => void>();
  return {
    get dir() {
      return dir;
    },
    folder: {
      get: () => dir,
      set: (to: string) => {
        dir = to;
        for (const listener of listeners) listener();
      },
      watch: (listener: () => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      fallback: path.join(home, 'Downloads'),
    },
  };
}

/** Waits until `check` holds, or fails after a while. */
async function until(check: () => Promise<boolean>): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('Never came to pass.');
}

describe('results saved in the folder, once it is stopped', () => {
  let movies = '';
  beforeEach(async () => {
    movies = path.join(home, 'Movies');
    await mkdir(movies);
    await mkdir(path.join(home, 'Downloads'));
  });

  const note = () => path.join(notes, RESULTS_BEFORE_FILE);

  test('go back to where they were saved before', async () => {
    const setting = saveSetting(movies);
    const { service } = made({ saveFolder: setting.folder });
    const root = await chooseNew(service);
    setting.folder.set(path.join(root, 'data'));
    await until(() => exists(note()));
    await service.stop();
    assert.equal(setting.dir, movies);
    assert.equal(await exists(note()), false);
  });

  test('go to Downloads where that place has gone', async () => {
    const setting = saveSetting(movies);
    const { service } = made({ saveFolder: setting.folder });
    const root = await chooseNew(service);
    setting.folder.set(path.join(root, 'data'));
    await until(() => exists(note()));
    await rm(movies, { recursive: true });
    await service.stop();
    assert.equal(setting.dir, path.join(home, 'Downloads'));
  });

  test('go to Downloads where that place was a file, or is inside the folder', async () => {
    const file = path.join(home, 'Movies.txt');
    await writeFile(file, 'not a folder');
    const setting = saveSetting(file);
    const { service } = made({ saveFolder: setting.folder });
    const root = await chooseNew(service);
    setting.folder.set(path.join(root, 'data'));
    await until(() => exists(note()));
    await service.stop();
    assert.equal(setting.dir, path.join(home, 'Downloads'));
  });

  test('go to Downloads where nothing was noted', async () => {
    // Set inside it before it was in use: where they were isn't noted.
    const setting = saveSetting(path.join(home, 'Offlane', 'data'));
    const { service } = made({ saveFolder: setting.folder });
    await chooseNew(service);
    await service.stop();
    assert.equal(setting.dir, path.join(home, 'Downloads'));
  });

  test('a change within the folder keeps where they were before', async () => {
    const setting = saveSetting(movies);
    const { service } = made({ saveFolder: setting.folder });
    const root = await chooseNew(service);
    setting.folder.set(path.join(root, 'data'));
    setting.folder.set(path.join(root, 'data', 'Videos'));
    await service.stop();
    assert.equal(setting.dir, movies);
  });

  test('a save folder the person set outside it is left as it is', async () => {
    const pictures = path.join(home, 'Pictures');
    await mkdir(pictures);
    const setting = saveSetting(movies);
    const { service } = made({ saveFolder: setting.folder });
    const root = await chooseNew(service);
    setting.folder.set(path.join(root, 'data'));
    await until(() => exists(note()));
    setting.folder.set(pictures);
    await until(async () => !(await exists(note())));
    await service.stop();
    assert.equal(setting.dir, pictures);
  });

  test('where they were is still known after Offlane starts again', async () => {
    const setting = saveSetting(movies);
    const first = made({ saveFolder: setting.folder });
    const root = await chooseNew(first.service);
    setting.folder.set(path.join(root, 'data'));
    await until(() => exists(note()));
    await first.service.quit(0);

    const again = made({ saveFolder: setting.folder });
    await again.service.start();
    await settled();
    await again.service.stop();
    assert.equal(setting.dir, movies);
  });

  test('a note for another folder is never used', async () => {
    const setting = saveSetting(movies);
    const first = made({ saveFolder: setting.folder });
    const root = await chooseNew(first.service);
    setting.folder.set(path.join(root, 'data'));
    await until(() => exists(note()));
    await first.service.quit(0);
    const kept = await readJson(note());
    await writeFile(note(), JSON.stringify({ ...kept, id: 'another' }));

    const again = made({ saveFolder: setting.folder });
    await again.service.start();
    await settled();
    assert.equal(await exists(note()), false);
    await again.service.stop();
    assert.equal(setting.dir, path.join(home, 'Downloads'));
  });

  test('where they were is kept when the folder moves with them', async () => {
    const setting = saveSetting(movies);
    const { service } = made({ saveFolder: setting.folder });
    const root = await chooseNew(service);
    await mkdir(path.join(root, 'data'), { recursive: true });
    setting.folder.set(path.join(root, 'data'));
    await until(() => exists(note()));
    const target = path.join(home, 'Moved');
    const moved = await service.move(target, 'make');
    await settled();
    assert.ok(moved.done);
    assert.equal(setting.dir, path.join(target, 'data'));
    await service.stop();
    assert.equal(setting.dir, movies);
  });

  test('letting the folder go by Erase All leaves no note behind', async () => {
    const setting = saveSetting(movies);
    const { service } = made({ saveFolder: setting.folder });
    const root = await chooseNew(service);
    setting.folder.set(path.join(root, 'data'));
    await until(() => exists(note()));
    await inUse.stopUsing();
    assert.equal(await exists(note()), false);
    assert.equal(service.view().state, 'none');
  });

  test('go back too when a Reset lets the folder go', async () => {
    const setting = saveSetting(movies);
    const { service } = made({ saveFolder: setting.folder });
    const root = await chooseNew(service);
    setting.folder.set(path.join(root, 'data'));
    await until(() => exists(note()));
    // As Settings › Storage lets it go, without the folder's own stop.
    await inUse.stopUsing();
    assert.equal(setting.dir, movies);
    assert.equal(await exists(note()), false);
  });

  test('where they would go back to is said before the stop: where they were', async () => {
    const setting = saveSetting(movies);
    const { service } = made({ saveFolder: setting.folder });
    const root = await chooseNew(service);
    // Saved outside it: they stay where they are, so nothing is said.
    await settled();
    assert.equal(service.view().resultsGoBackTo, null);
    setting.folder.set(path.join(root, 'data'));
    await until(async () => service.view().resultsGoBackTo?.kind === 'before');
    assert.deepEqual(service.view().resultsGoBackTo, {
      path: movies,
      kind: 'before',
    });
    // A face is told it, as everything else the view says.
    assert.deepEqual(told.at(-1)?.resultsGoBackTo, {
      path: movies,
      kind: 'before',
    });
    // And they go where it said.
    await service.stop();
    assert.equal(setting.dir, movies);
    assert.equal(service.view().resultsGoBackTo, undefined);
  });

  test('where they would go back to is said before the stop: Downloads', async () => {
    // Set inside it before it was in use: where they were isn't noted.
    const setting = saveSetting(path.join(home, 'Offlane', 'data'));
    const { service } = made({ saveFolder: setting.folder });
    await chooseNew(service);
    const downloads = path.join(home, 'Downloads');
    await until(
      async () => service.view().resultsGoBackTo?.kind === 'downloads',
    );
    assert.deepEqual(service.view().resultsGoBackTo, {
      path: downloads,
      kind: 'downloads',
    });
    await service.stop();
    assert.equal(setting.dir, downloads);
  });

  test('where they were, once gone, is said as Downloads at the next change', async () => {
    const setting = saveSetting(movies);
    const { service } = made({ saveFolder: setting.folder });
    const root = await chooseNew(service);
    setting.folder.set(path.join(root, 'data'));
    await until(async () => service.view().resultsGoBackTo?.kind === 'before');
    await rm(movies, { recursive: true });
    setting.folder.set(path.join(root, 'data', 'Videos'));
    await until(
      async () => service.view().resultsGoBackTo?.kind === 'downloads',
    );
    await service.stop();
    assert.equal(setting.dir, path.join(home, 'Downloads'));
  });

  test('set outside the folder again, nothing is said to go back', async () => {
    const pictures = path.join(home, 'Pictures');
    await mkdir(pictures);
    const setting = saveSetting(movies);
    const { service } = made({ saveFolder: setting.folder });
    const root = await chooseNew(service);
    setting.folder.set(path.join(root, 'data'));
    await until(async () => service.view().resultsGoBackTo?.kind === 'before');
    setting.folder.set(pictures);
    await until(async () => service.view().resultsGoBackTo === null);
  });

  test('a save folder outside the folder is never changed by a stop', async () => {
    const setting = saveSetting(movies);
    const { service } = made({ saveFolder: setting.folder });
    await chooseNew(service);
    await service.stop();
    assert.equal(setting.dir, movies);
    assert.equal(await exists(note()), false);
  });
});

describe('a move refused before anything is copied', () => {
  test('where the copy can’t fit', async () => {
    const asked: string[] = [];
    const { service } = made({
      space: async (dir) => {
        asked.push(dir);
        return 1024;
      },
    });
    const root = await chooseNew(service);
    const target = path.join(home, 'Moved');
    await assert.rejects(
      service.move(target, 'make'),
      rejectsWith(FOLDER_REFUSALS.noSpace),
    );
    assert.deepEqual(asked, [home]);
    assert.equal(await exists(target), false);
    assert.deepEqual(
      (await readdir(home)).filter((name) => name.startsWith(MOVING)),
      [],
    );
    assert.equal(await exists(path.join(notes, MOVING_FILE)), false);
    assert.equal(service.view().path, root);
    assert.equal(service.view().old, undefined);
    assert.equal(inUse.now()?.root, root);
    // Where the free space can't be told, the move goes on.
    const { service: unsure } = made({
      notesDir: path.join(base, 'unsure'),
      inUseOf: new OfflaneFolderInUse(),
      space: async () => null,
    });
    const other = path.join(home, 'Other');
    await unsure.choose(other, 'make');
    await settled();
    const moved = await unsure.move(path.join(home, 'Other moved'), 'make');
    assert.equal(moved.done, true);
  });

  test('while another Mac uses the folder', async () => {
    const { service } = made();
    const root = await chooseNew(service);
    await service.quit(0);
    const own = path.join(root, 'support', 'folder.json');
    const file = await readJson(own);
    await writeFile(own, JSON.stringify({ ...file, [USED_BY]: 'another-mac' }));
    const again = made();
    await again.service.start();
    await settled();
    assert.equal(again.service.view().state, 'elsewhere');
    const target = path.join(home, 'Moved');
    await assert.rejects(
      again.service.move(target, 'make'),
      rejectsWith(FOLDER_REFUSALS.elsewhereForMove),
    );
    assert.equal(await exists(target), false);
    assert.equal(again.service.view().path, root);
  });
});

describe('changing the folder’s password', () => {
  /** A folder with a password and a locked snippet, made by one Mac, and
   *  opened by a second that hasn't had the password typed. */
  async function lockedOnSecond() {
    snippets.items.set('s1', { value: { title: 'Secret' }, changed: 3 });
    const first = made();
    const root = await chooseNew(first.service);
    await first.service.setPassword(PASSWORD);
    await settled();
    await first.service.saveNow();
    const id = (await readJson(path.join(root, 'support', 'folder.json')))
      .id as string;
    const lockedFile = path.join(
      root,
      'support',
      'snippets',
      's1',
      's1.locked',
    );
    const locked = await readFile(lockedFile);
    await first.service.quit(0);
    const second = made({
      notesDir: path.join(base, 'second'),
      inUseOf: new OfflaneFolderInUse(),
    });
    await second.service.choose(root, 'open', { clash: 'both' });
    await settled();
    assert.equal(second.service.view().state, 'locked');
    return { first, second, root, id, lockedFile, locked };
  }

  test('a Mac without the key changes it with the one it has now', async () => {
    const { second, root, id, lockedFile, locked } = await lockedOnSecond();
    const own = path.join(root, 'support', 'folder.json');
    const before = await readFile(own);
    // A wrong one changes nothing, and keeps nothing here.
    await assert.rejects(
      second.service.setPassword('a brand new password', 'not the password'),
      rejectsWith(FOLDER_KEY_PROBLEMS.password),
    );
    assert.deepEqual(await readFile(own), before);
    assert.equal(await second.macKey.read(id), null);

    const set = await second.service.setPassword(
      'a brand new password',
      PASSWORD,
    );
    assert.equal(set.note, FORGOTTEN_PASSWORD_NOTE);
    // Typed here, so what is private is saved here from now.
    assert.equal(set.view.private, 'saved');
    assert.ok(await second.macKey.read(id));
    // Only the key's lock changed: what is locked is as it was.
    assert.deepEqual(await readFile(lockedFile), locked);
    const after = await readJson(own);
    assert.equal(after.id, id);
    assert.notDeepEqual(after[KEY_LOCK], JSON.parse(`${before}`)[KEY_LOCK]);

    // A third Mac opens it with the new password, and not the old one.
    await second.service.quit(0);
    const third = made({
      notesDir: path.join(base, 'third'),
      inUseOf: new OfflaneFolderInUse(),
    });
    await third.service.choose(root, 'open', { clash: 'both' });
    await settled();
    await assert.rejects(
      third.service.unlock(PASSWORD),
      rejectsWith(FOLDER_KEY_PROBLEMS.password),
    );
    const view = await third.service.unlock('a brand new password');
    assert.equal(view.private, 'saved');
  });

  test('a Mac without the key that forgot it is told who can set a new one', async () => {
    const { second, root } = await lockedOnSecond();
    const own = path.join(root, 'support', 'folder.json');
    const before = await readFile(own);
    await assert.rejects(
      second.service.setPassword('a brand new password'),
      rejectsWith(FOLDER_REFUSALS.typeCurrent),
    );
    assert.deepEqual(await readFile(own), before);
  });

  test('the Mac that keeps the key sets a new one when it is forgotten', async () => {
    const { first, second, root, id } = await lockedOnSecond();
    await second.service.quit(0);
    // The first Mac sees the second named as the folder's user: it must
    // use the folder here again before it writes to it.
    const back = made();
    await back.service.start();
    await settled();
    assert.equal(back.service.view().state, 'elsewhere');
    const own = path.join(root, 'support', 'folder.json');
    const before = await readFile(own);
    await assert.rejects(
      back.service.setPassword('a forgotten one put right'),
      rejectsWith(FOLDER_REFUSALS.useHereFirst),
    );
    assert.deepEqual(await readFile(own), before);
    await back.service.useHere();
    // No password typed: the key kept here is enough.
    await back.service.setPassword('a forgotten one put right');
    assert.ok(await first.macKey.read(id));
    // A current one, when given, is checked all the same.
    await assert.rejects(
      back.service.setPassword('another new password', 'not the password'),
      rejectsWith(FOLDER_KEY_PROBLEMS.password),
    );
    await back.service.quit(0);
    // The second Mac opens it with the new one.
    const second2 = made({
      notesDir: path.join(base, 'second'),
      inUseOf: new OfflaneFolderInUse(),
    });
    await second2.service.start();
    await settled();
    if (second2.service.view().state === 'elsewhere') {
      await second2.service.useHere();
    }
    await assert.rejects(
      second2.service.unlock(PASSWORD),
      rejectsWith(FOLDER_KEY_PROBLEMS.password),
    );
    assert.equal(
      (await second2.service.unlock('a forgotten one put right')).private,
      'saved',
    );
  });

  test('a new password that can’t be one is refused before the current is tried', async () => {
    const { second, root } = await lockedOnSecond();
    const own = path.join(root, 'support', 'folder.json');
    const before = await readFile(own);
    await assert.rejects(
      second.service.setPassword('short', PASSWORD),
      (error: unknown) =>
        error instanceof Error &&
        !Object.values(FOLDER_REFUSALS).includes(error.message as never),
    );
    assert.deepEqual(await readFile(own), before);
    assert.equal(second.service.view().state, 'locked');
  });
});

describe('measuring a folder for a move', () => {
  test('counts its files’ bytes, passing links by', async () => {
    const root = path.join(base, 'measured');
    await mkdir(path.join(root, 'inner', 'deeper'), { recursive: true });
    await writeFile(path.join(root, 'a.txt'), '12345');
    await writeFile(path.join(root, 'inner', 'deeper', 'b.txt'), '123');
    await symlink('/etc/hosts', path.join(root, 'inner', 'hosts'));
    assert.equal(await folderBytes(root), 8);
    // A link in the folder's place, or no folder, can't be measured.
    await symlink(root, path.join(base, 'linked'));
    assert.equal(await folderBytes(path.join(base, 'linked')), null);
    assert.equal(await folderBytes(path.join(base, 'nothing')), null);
  });

  test('a full disk is told from any other failure', () => {
    const full = Object.assign(new Error('No space.'), { code: 'ENOSPC' });
    assert.equal(wasFull(new CopyFailed({ cause: full })), true);
    assert.equal(wasFull(full), true);
    assert.equal(
      wasFull(new CopyFailed({ cause: new Error('Other.') })),
      false,
    );
    assert.equal(wasFull('ENOSPC'), false);
  });
});
