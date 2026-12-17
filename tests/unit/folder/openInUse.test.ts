// SPDX-License-Identifier: GPL-3.0-or-later
// Opening an Offlane folder that another Mac used, on a Mac with things of
// its own, through the folder's one owner, on real temporary folders: each
// choice where the two differ, the snapshot made first, a stop half-way, a
// locked part that waits for the password, setting this Mac up like the
// other, an incomplete copy, and the other Mac that stops writing once the
// folder is taken over. Two Macs are two notes folders with their own ids;
// the clock and the Keychain are faked, and no test can reach a real
// Offlane folder.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import type { Fields } from '../../../shared/folder/envelope';
import type { Kind } from '../../../shared/folder/kinds';
import type { OneFile } from '../../../shared/folder/oneFiles';
import type { ClashChoice } from '../../../shared/folder/opening';
import { KEY_LOCK, QUIT_SAVE_MS, USED_BY } from '../../../shared/folder/saving';
import { FolderError } from '../../../src/folder/disk';
import { FOLDER_KEY_BYTES, lockFolderKey } from '../../../src/folder/key';
import { lookInside } from '../../../src/folder/look';
import { makeFolder } from '../../../src/folder/place';
import {
  type FolderKind,
  type FolderOneFile,
  FolderSaver,
  filePath,
  OPENING_FILE,
  type TakeInHow,
  type WorkingItem,
} from '../../../src/folder/saver';
import { listSnapshots } from '../../../src/folder/snapshots';
import { type FolderWriter, folderOps } from '../../../src/folder/writer';
import type { KeySealer } from '../../../src/launcher/db';
import type { Clock } from '../../../src/launcher/scheduler';

const MAC_A = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const MAC_B = '16fd2706-8baf-433b-82eb-8c7fada847da';
const MAC_C = 'a8098c1a-f86e-11da-bd1a-00112444be1e';
const PASSWORD = 'correct horse battery';

/** A clock that moves only when told. */
class FakeClock implements Clock {
  at = Date.UTC(2026, 11, 17, 9, 0, 0);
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

/** The Keychain, faked: only it unwraps what it wrapped. */
const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(`sealed:${text}`, 'utf8'),
  decrypt: async (data) => {
    const text = data.toString('utf8');
    if (!text.startsWith('sealed:')) throw new Error('Not ours.');
    return text.slice(7);
  },
};

/** One kind, its working copy in memory: it knows a title. */
class MemoryKind implements FolderKind {
  readonly items = new Map<string, WorkingItem>();
  readonly taken: string[] = [];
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
    this.taken.push(id);
  }
  put(id: string, title: string, changed = 1) {
    this.items.set(id, { value: { title }, changed });
  }
  title(id: string) {
    return this.items.get(id)?.value.title;
  }
  /** The ids whose title is `title`. */
  withTitle(title: string) {
    return [...this.items].filter(([, item]) => item.value.title === title);
  }
}

/** A part that is one file, in memory: it knows a theme, and, as this
 *  Mac's own settings do, which Mac it is of. */
class MemoryFile implements FolderOneFile {
  item: WorkingItem | null = null;
  readonly taken: { value: Fields; how?: TakeInHow }[] = [];
  constructor(
    readonly file: OneFile,
    readonly mac?: string,
  ) {}
  async read() {
    return this.item;
  }
  check(value: Readonly<Fields>): Fields | null {
    if (typeof value.theme !== 'string') return null;
    return this.mac === undefined
      ? { theme: value.theme }
      : { theme: value.theme, mac: String(value.mac) };
  }
  async takeIn(value: Fields, changed: number, how?: TakeInHow) {
    this.taken.push({ value, ...(how && { how }) });
    // Another Mac's own settings are taken in as this Mac's.
    this.item = {
      value: this.mac === undefined ? value : { ...value, mac: this.mac },
      changed,
    };
  }
  put(theme: string, changed = 1) {
    this.item = {
      value: this.mac === undefined ? { theme } : { theme, mac: this.mac },
      changed,
    };
  }
}

let base: string;
let root: string;
let folderId: string;
let clock: FakeClock;
let key: Buffer;
let owners: FolderSaver[] = [];

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'offlane-open-')));
  root = path.join(base, 'Offlane');
  folderId = (await makeFolder(root, { writtenBy: '1.0.0' })).id;
  clock = new FakeClock();
  key = randomBytes(FOLDER_KEY_BYTES);
});

afterEach(async () => {
  const stopping = owners.map((saver) => saver.stop());
  owners = [];
  clock.advance(QUIT_SAVE_MS);
  await Promise.all(stopping);
  await rm(base, { recursive: true, force: true });
});

/** One Mac: its notes folder, its id, its parts, and whether it has the
 *  folder's key. */
interface Mac {
  id: string;
  notes: string;
  links: MemoryKind;
  snippets: MemoryKind;
  settings: MemoryFile;
  own: MemoryFile;
  hasKey: boolean;
}

function mac(id: string, name: string): Mac {
  return {
    id,
    notes: path.join(base, `notes-${name}`),
    links: new MemoryKind('quicklink'),
    snippets: new MemoryKind('snippet'),
    settings: new MemoryFile('settings'),
    own: new MemoryFile('thisMac', id),
    hasKey: true,
  };
}

function saverOf(
  of: Mac,
  over: { writer?: FolderWriter; sealer?: KeySealer } = {},
): FolderSaver {
  const saver = new FolderSaver({
    root,
    folderId,
    notes: of.notes,
    writer: over.writer ?? folderOps(root),
    macId: async () => of.id,
    macKey: {
      read: async (id) => (id === folderId && of.hasKey ? key : null),
    },
    sealer: over.sealer ?? sealer,
    clock,
  });
  saver.join(of.links);
  saver.join(of.snippets);
  saver.join(of.settings);
  saver.join(of.own);
  owners.push(saver);
  return saver;
}

/** Stops an owner as Offlane would quit, within the test's clock. */
async function quit(saver: FolderSaver) {
  const stopping = saver.stop();
  clock.advance(QUIT_SAVE_MS);
  await stopping;
}

async function setPassword() {
  const lock = await lockFolderKey(key, PASSWORD, folderId, 10);
  const file = path.join(root, 'support', 'folder.json');
  const own = JSON.parse(await readFile(file, 'utf8')) as Fields;
  await writeFile(file, JSON.stringify({ ...own, [KEY_LOCK]: lock }));
}

const folderFile = async () =>
  JSON.parse(
    await readFile(path.join(root, 'support', 'folder.json'), 'utf8'),
  ) as Fields;

const fileOf = (kind: Kind, id: string) =>
  path.join(root, ...filePath(kind, id)!.split('/'));

const linkTitle = async (id: string) =>
  (
    (JSON.parse(await readFile(fileOf('quicklink', id), 'utf8')) as Fields)
      .value as Fields
  ).title;

const themeInFolder = async () =>
  (
    (
      JSON.parse(
        await readFile(path.join(root, 'support', 'settings.json'), 'utf8'),
      ) as Fields
    ).value as Fields
  ).theme;

const noteOf = async (of: Mac) =>
  readFile(path.join(of.notes, OPENING_FILE), 'utf8').then(
    (text) => JSON.parse(text) as Fields,
    () => null,
  );

/** The snippets' ids the folder holds, from their files' names. */
async function snippetFiles(): Promise<string[]> {
  return (await folderOps(root).list('snippet')).ids;
}

/** Mac A uses the folder with a password, and saves two snippets, a
 *  quicklink, its settings and its own settings to it. */
async function usedByA(): Promise<Mac> {
  await setPassword();
  const a = mac(MAC_A, 'a');
  a.snippets.put('s1', 'Only on A');
  a.snippets.put('s2', 'Shared, as A has it');
  a.links.put('q1', 'Link, as A has it');
  a.settings.put('dark');
  a.own.put('wide');
  const saver = saverOf(a);
  await saver.start();
  assert.equal(saver.status().state, 'ready');
  assert.equal(saver.status().private, 'saved');
  await quit(saver);
  assert.equal((await folderFile())[USED_BY], MAC_A);
  return a;
}

/** Mac B, with things of its own that clash with A's. */
function macB(): Mac {
  const b = mac(MAC_B, 'b');
  b.snippets.put('s2', 'Shared, as B has it');
  b.snippets.put('s3', 'Only on B');
  b.links.put('q1', 'Link, as B has it');
  b.settings.put('light');
  b.own.put('narrow');
  return b;
}

async function openAs(
  b: Mac,
  clash: ClashChoice,
  setUpLike = false,
): Promise<FolderSaver> {
  const saver = saverOf(b);
  await saver.beginOpening({ clash, setUpLike });
  await saver.start();
  await saver.saveNow();
  await saver.idle();
  return saver;
}

describe('opening a folder another Mac used', () => {
  test('without an opening, the other Mac’s folder is left as it is', async () => {
    await usedByA();
    const b = macB();
    const saver = saverOf(b);
    await saver.start();
    assert.equal(saver.status().state, 'elsewhere');
    assert.deepEqual(b.snippets.taken, []);
    assert.equal(await linkTitle('q1'), 'Link, as A has it');
  });

  test('Keep Both: nothing is lost, and a clashing snippet is kept twice', async () => {
    await usedByA();
    const b = macB();
    const saver = await openAs(b, 'both');
    assert.equal(saver.status().state, 'ready');
    assert.equal((await folderFile())[USED_BY], MAC_B);

    // A's own snippet comes in; B's own goes out; the one both have is
    // B's under its id, with A's beside it under a new one.
    assert.equal(b.snippets.title('s1'), 'Only on A');
    assert.equal(b.snippets.title('s2'), 'Shared, as B has it');
    const copies = b.snippets.withTitle('Shared, as A has it');
    assert.equal(copies.length, 1);
    const [copyId] = copies[0];
    assert.notEqual(copyId, 's2');
    assert.deepEqual(
      (await snippetFiles()).sort(),
      ['s1', 's2', 's3', copyId].sort(),
    );

    // A quicklink can be had once: the folder's is used here.
    assert.equal(b.links.title('q1'), 'Link, as A has it');
    assert.equal(await linkTitle('q1'), 'Link, as A has it');
    // Settings too, in place of this Mac's.
    assert.deepEqual(b.settings.taken, [
      { value: { theme: 'dark' }, how: { replace: true } },
    ]);
    // This Mac's own settings are its own.
    assert.deepEqual(b.own.taken, []);

    // Done: the note goes, and nothing more is said of the opening.
    assert.equal(await noteOf(b), null);
    assert.equal(saver.status().opening, undefined);
    // A snapshot of what B had was made first.
    assert.equal((await listSnapshots(b.notes)).length, 1);
  });

  test('Use This Mac’s: this Mac’s takes the folder’s place where they differ', async () => {
    await usedByA();
    const b = macB();
    await openAs(b, 'mac');
    assert.equal(b.snippets.title('s1'), 'Only on A');
    assert.equal(b.snippets.items.size, 3);
    assert.equal(b.links.title('q1'), 'Link, as B has it');
    assert.equal(await linkTitle('q1'), 'Link, as B has it');
    assert.deepEqual(b.settings.taken, []);
    assert.equal(await themeInFolder(), 'light');
    assert.deepEqual((await snippetFiles()).sort(), ['s1', 's2', 's3']);
  });

  test('Use the Folder’s: the folder’s takes this Mac’s place where they differ', async () => {
    await usedByA();
    const b = macB();
    await openAs(b, 'folder');
    assert.equal(b.snippets.title('s2'), 'Shared, as A has it');
    assert.equal(b.snippets.title('s3'), 'Only on B');
    assert.equal(b.snippets.items.size, 3);
    assert.equal(b.links.title('q1'), 'Link, as A has it');
    assert.equal(await themeInFolder(), 'dark');
    assert.deepEqual(b.settings.taken, [
      { value: { theme: 'dark' }, how: { replace: true } },
    ]);
    // Only what B alone had went out.
    assert.deepEqual((await snippetFiles()).sort(), ['s1', 's2', 's3']);
  });

  test('set up like the other Mac: its own settings are taken in too', async () => {
    await usedByA();
    const b = macB();
    await openAs(b, 'both', true);
    assert.deepEqual(b.own.taken, [
      {
        value: { theme: 'wide', mac: MAC_A },
        how: { replace: true, otherMac: true },
      },
    ]);
  });

  test('a snapshot comes first: without one nothing is compared, and the next start carries on', async () => {
    await usedByA();
    const before = await readFile(fileOf('quicklink', 'q1'), 'utf8');
    const b = macB();
    const broken: KeySealer = {
      ...sealer,
      encrypt: async () => {
        throw new Error('The Keychain said no.');
      },
    };
    const first = saverOf(b, { sealer: broken });
    await first.beginOpening({ clash: 'folder', setUpLike: false });
    await first.start();
    await first.saveNow();
    assert.deepEqual(b.snippets.taken, []);
    assert.deepEqual(b.links.taken, []);
    assert.equal(b.links.title('q1'), 'Link, as B has it');
    assert.equal(await readFile(fileOf('quicklink', 'q1'), 'utf8'), before);
    assert.deepEqual((await snippetFiles()).sort(), ['s1', 's2']);
    const note = await noteOf(b);
    assert.ok(note);
    assert.deepEqual(
      (note.left as string[]).sort(),
      ['quicklink', 'snippet', 'settings', 'thisMac'].sort(),
    );
    await quit(first);

    const second = saverOf(b);
    await second.start();
    await second.saveNow();
    assert.equal(b.links.title('q1'), 'Link, as A has it');
    assert.equal(b.snippets.title('s2'), 'Shared, as A has it');
    assert.equal(await noteOf(b), null);
  });

  test('stopped half-way, the next start carries on with the same choice', async () => {
    await usedByA();
    const b = macB();
    // The disk is unplugged as the parts that are one file are reached.
    const ops = folderOps(root);
    let unplugged = true;
    const writer: FolderWriter = {
      ...ops,
      async load(relative, sealing) {
        if (unplugged && relative.endsWith('settings.json')) {
          throw new FolderError('away');
        }
        return ops.load(relative, sealing);
      },
    };
    const first = saverOf(b, { writer });
    await first.beginOpening({ clash: 'folder', setUpLike: false });
    await first.start();
    assert.equal(first.status().state, 'away');
    const left = first.status().opening?.left ?? [];
    assert.ok(left.includes('settings'));
    assert.ok(!left.includes('quicklink'));
    assert.equal(b.links.title('q1'), 'Link, as A has it');
    await quit(first);
    unplugged = false;

    // A change to settings made meanwhile waits for the opening.
    const second = saverOf(b);
    b.settings.put('changed meanwhile');
    second.fileChanged('settings');
    await second.start();
    await second.saveNow();
    assert.deepEqual(b.settings.taken, [
      { value: { theme: 'dark' }, how: { replace: true } },
    ]);
    assert.equal(await noteOf(b), null);
  });

  test('Keep Both stopped before this Mac’s is written carries on without a second copy', async () => {
    await usedByA();
    const b = macB();
    // The disk is unplugged as the snippets are written.
    const ops = folderOps(root);
    let unplugged = true;
    const writer: FolderWriter = {
      ...ops,
      async save(relative, text, sealing) {
        if (unplugged && relative.startsWith('support/snippets/')) {
          throw new FolderError('away');
        }
        return ops.save(relative, text, sealing);
      },
    };
    const first = saverOf(b, { writer });
    await first.beginOpening({ clash: 'both', setUpLike: false });
    await first.start();
    assert.equal(first.status().state, 'away');
    const [[copyId]] = b.snippets.withTitle('Shared, as A has it');
    await quit(first);
    unplugged = false;
    // The copy is changed here meanwhile.
    b.snippets.put(copyId, 'Copy, changed on B', clock.now());

    const second = saverOf(b);
    await second.start();
    await second.saveNow();
    await second.idle();
    assert.equal(b.snippets.withTitle('Shared, as A has it').length, 0);
    assert.equal(b.snippets.title(copyId), 'Copy, changed on B');
    assert.equal(b.snippets.title('s2'), 'Shared, as B has it');
    assert.deepEqual(
      (await snippetFiles()).sort(),
      ['s1', 's2', 's3', copyId].sort(),
    );
    assert.equal(await noteOf(b), null);
  });

  test('a locked part waits for the password, then is taken in by the same choice', async () => {
    await usedByA();
    const b = macB();
    b.hasKey = false;
    const saver = await openAs(b, 'both');
    assert.equal(saver.status().state, 'locked');
    // What isn't locked is in already.
    assert.equal(b.links.title('q1'), 'Link, as A has it');
    assert.deepEqual(b.snippets.taken, []);
    assert.deepEqual(saver.status().opening?.left, ['snippet']);
    assert.deepEqual((await snippetFiles()).sort(), ['s1', 's2']);

    // The password is typed: the snippets are opened as chosen.
    b.hasKey = true;
    await saver.keyChanged();
    await saver.saveNow();
    await saver.idle();
    assert.equal(b.snippets.withTitle('Shared, as A has it').length, 1);
    assert.equal(b.snippets.title('s2'), 'Shared, as B has it');
    assert.equal(saver.status().opening, undefined);
    assert.equal(await noteOf(b), null);
  });

  test('the folder is named as this Mac’s once: another Mac taking it over since is left alone', async () => {
    await usedByA();
    const b = macB();
    b.hasKey = false;
    const first = await openAs(b, 'both');
    assert.equal((await folderFile())[USED_BY], MAC_B);
    await quit(first);
    // Mac C took it over before B's opening was done.
    const file = await folderFile();
    await writeFile(
      path.join(root, 'support', 'folder.json'),
      JSON.stringify({ ...file, [USED_BY]: MAC_C }),
    );
    const second = saverOf(b);
    await second.start();
    assert.equal(second.status().state, 'elsewhere');
    assert.equal((await folderFile())[USED_BY], MAC_C);
  });

  test('an incomplete copy is said', async () => {
    await usedByA();
    // The folder said it held more snippets than came over.
    const contents = path.join(root, 'support', 'contents.json');
    const said = JSON.parse(await readFile(contents, 'utf8')) as Fields;
    await writeFile(
      contents,
      JSON.stringify({
        ...said,
        parts: { ...(said.parts as Fields), snippets: 5 },
      }),
    );
    const inside = await lookInside(root, {
      appVersion: '1.0.0',
      macId: async () => MAC_B,
    });
    assert.deepEqual(inside?.short, [{ name: 'snippets', should: 5, has: 2 }]);
    assert.match(inside?.shortWords ?? '', /3 files are missing/);

    const b = macB();
    b.hasKey = false;
    const saver = await openAs(b, 'both');
    assert.deepEqual(saver.status().opening?.short, [
      { name: 'snippets', should: 5, has: 2 },
    ]);
  });

  test('a file put in place of another, or cut short, is never taken for one', async () => {
    await usedByA();
    // One snippet's file swapped for the other's, and the quicklink's cut.
    await writeFile(
      fileOf('snippet', 's2'),
      await readFile(fileOf('snippet', 's1')),
    );
    const link = await readFile(fileOf('quicklink', 'q1'), 'utf8');
    await writeFile(fileOf('quicklink', 'q1'), link.slice(0, 20));
    const b = macB();
    const saver = await openAs(b, 'folder');
    // Damaged files are this Mac's to write over; nothing damaged comes in.
    assert.equal(b.snippets.title('s2'), 'Shared, as B has it');
    assert.equal(b.links.title('q1'), 'Link, as B has it');
    assert.equal(b.snippets.title('s1'), 'Only on A');
    assert.equal(saver.status().damaged, 0);
    assert.equal(await linkTitle('q1'), 'Link, as B has it');
  });

  test('a folder with no password holds nothing private, so the opening is done without it', async () => {
    const a = mac(MAC_A, 'a');
    a.links.put('q1', 'Link, as A has it');
    a.settings.put('dark');
    const first = saverOf(a);
    await first.start();
    await quit(first);
    const b = macB();
    const saver = await openAs(b, 'both');
    assert.equal(saver.status().private, 'no-password');
    assert.equal(b.links.title('q1'), 'Link, as A has it');
    assert.equal(saver.status().opening, undefined);
    assert.equal(await noteOf(b), null);
  });

  test('10,000 things come in with Keep Both', async () => {
    await usedByA();
    const a = mac(MAC_A, 'a');
    const filler = saverOf(a);
    for (let i = 0; i < 10_000; i++) a.links.put(`l${i}`, `Link ${i}`);
    await filler.start();
    await quit(filler);
    const b = macB();
    await openAs(b, 'both');
    assert.equal(b.links.items.size, 10_001);
    assert.equal(b.links.title('l9999'), 'Link 9999');
  });
});

describe('the Mac that used the folder before', () => {
  test('stops writing once another Mac takes it over, and says so', async () => {
    const a = await usedByA();
    const saver = saverOf(a);
    await saver.start();
    assert.equal(saver.status().state, 'ready');
    // Mac B opens it meanwhile.
    const b = macB();
    const other = await openAs(b, 'mac');
    await quit(other);
    const before = await readFile(fileOf('quicklink', 'q1'), 'utf8');

    a.links.put('q1', 'Changed on A afterwards');
    saver.changed('quicklink', 'q1');
    await saver.saveNow();
    assert.equal(saver.status().state, 'elsewhere');
    assert.equal(await readFile(fileOf('quicklink', 'q1'), 'utf8'), before);
  });

  test('its note of an opening of another folder is let go of', async () => {
    await usedByA();
    const b = macB();
    await mkdir(b.notes, { recursive: true });
    await writeFile(
      path.join(b.notes, OPENING_FILE),
      JSON.stringify({
        v: 1,
        folder: 'another-folder',
        clash: 'folder',
        setUpLike: false,
        claim: true,
        left: ['quicklink'],
        short: null,
      }),
    );
    const saver = saverOf(b);
    await saver.start();
    assert.equal(saver.status().state, 'elsewhere');
    assert.equal(await noteOf(b), null);
    assert.equal((await readdir(b.notes)).includes(OPENING_FILE), false);
  });
});
