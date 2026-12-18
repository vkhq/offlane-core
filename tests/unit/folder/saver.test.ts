// SPDX-License-Identifier: GPL-3.0-or-later
// The one owner of the Offlane folder, saving to a real temporary folder:
// waiting after a change, writing only what changed, comparing the two
// copies at start, and keeping its state. It is stopped at every point of
// a write, its disk fills, its folder goes half-way, it holds ten thousand
// items, and a damaged working copy never deletes a file. The clock, the
// Keychain and the Mac's id are faked; the folder's path is always given,
// so no test can reach a real Offlane folder.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import {
  type FileHandle,
  mkdtemp,
  readdir,
  stat,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
  mkdir,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import type { Fields } from '../../../shared/folder/envelope';
import type { Kind } from '../../../shared/folder/kinds';
import type { OneFile } from '../../../shared/folder/oneFiles';
import {
  KEY_LOCK,
  LOOK_AGAIN_MS,
  QUIT_SAVE_MS,
  USED_BY,
} from '../../../shared/folder/saving';
import { type DiskSteps, realSteps } from '../../../src/folder/disk';
import { FOLDER_KEY_BYTES, lockFolderKey } from '../../../src/folder/key';
import { makeFolder } from '../../../src/folder/place';
import {
  DeletionNotNoted,
  DELETIONS_FILE,
  type FolderKind,
  type FolderOneFile,
  FolderSaver,
  type FolderSaverDeps,
  filePath,
  type WorkingItem,
} from '../../../src/folder/saver';
import { listSnapshots, readSnapshot } from '../../../src/folder/snapshots';
import {
  type FolderWriter,
  folderOps,
  threadWriter,
} from '../../../src/folder/writer';
import type { KeySealer } from '../../../src/launcher/db';
import type { Clock } from '../../../src/launcher/scheduler';

const MAC = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const OTHER_MAC = '16fd2706-8baf-433b-82eb-8c7fada847da';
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

/** The Keychain, faked: only it unwraps what it wrapped. */
const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(`sealed:${text}`, 'utf8'),
  decrypt: async (data) => {
    const text = data.toString('utf8');
    if (!text.startsWith('sealed:')) throw new Error('Not ours.');
    return text.slice(7);
  },
};

/** One kind, its working copy held in memory. It knows two fields: a title,
 *  and a colour of two it knows, shown as red when it doesn't know one. */
class MemoryKind implements FolderKind {
  readonly items = new Map<string, WorkingItem>();
  readonly taken: string[] = [];
  broken = false;
  constructor(readonly kind: Kind) {}
  async list() {
    if (this.broken) throw new Error('The working copy can’t be read.');
    return [...this.items.keys()];
  }
  async read(id: string) {
    if (this.broken) throw new Error('The working copy can’t be read.');
    return this.items.get(id) ?? null;
  }
  check(_id: string, value: Readonly<Fields>): Fields | null {
    if (typeof value.title !== 'string') return null;
    return {
      title: value.title,
      colour:
        value.colour === 'red' || value.colour === 'blue'
          ? value.colour
          : 'red',
    };
  }
  async takeIn(id: string, value: Fields, changed: number) {
    this.items.set(id, { value, changed });
    this.taken.push(id);
  }
  put(id: string, title: string, changed = 1) {
    this.items.set(id, { value: { title, colour: 'red' }, changed });
  }
}

/** A part that is one file, its working copy held in memory. It knows
 *  one field, `theme`. */
class MemoryFile implements FolderOneFile {
  item: WorkingItem | null = null;
  readonly taken: Fields[] = [];
  constructor(readonly file: OneFile) {}
  async read() {
    return this.item;
  }
  check(value: Readonly<Fields>): Fields | null {
    return typeof value.theme === 'string' ? { theme: value.theme } : null;
  }
  async takeIn(value: Fields, changed: number) {
    this.item = { value, changed };
    this.taken.push(value);
  }
  put(theme: string, changed = 1) {
    this.item = { value: { theme }, changed };
  }
}

/** Where a part that is one file is. */
const partFile = (name: string) => path.join(root, 'support', name);

/** The disk's work, counting what was really written and deleted. */
function counting(writer: FolderWriter) {
  const counts = { written: 0, removed: 0 };
  const wrapped: FolderWriter = {
    ...writer,
    async save(relative, text, sealing) {
      const result = await writer.save(relative, text, sealing);
      // Items' and parts' files only: the folder's own file is written
      // when it is first used here, and its count of what it holds after
      // a save that changed one.
      if (
        result.written &&
        !relative.endsWith('/folder.json') &&
        !relative.endsWith('/contents.json')
      ) {
        counts.written += 1;
      }
      return result;
    },
    async remove(relative) {
      await writer.remove(relative);
      counts.removed += 1;
    },
  };
  return { writer: wrapped, counts };
}

let base: string;
let root: string;
let notes: string;
let folderId: string;
let clock: FakeClock;
let macKey: Buffer | null;

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'offlane-save-')));
  root = path.join(base, 'Offlane');
  notes = path.join(base, 'notes');
  folderId = (await makeFolder(root, { writtenBy: '1.0.0' })).id;
  clock = new FakeClock();
  macKey = null;
});
/** Every owner a test made, stopped before the test ends, so none writes
 *  or holds a file open after it. */
let owners: FolderSaver[] = [];

afterEach(async () => {
  const stopping = owners.map((saver) => saver.stop());
  owners = [];
  // Their quit budget runs on the test's clock.
  clock.advance(QUIT_SAVE_MS);
  await Promise.all(stopping);
  await rm(base, { recursive: true, force: true });
});

function make(
  kinds: (FolderKind | FolderOneFile)[],
  over: Partial<FolderSaverDeps> & { steps?: DiskSteps } = {},
) {
  const { writer, counts } = counting(
    over.writer ?? folderOps(root, over.steps ?? realSteps),
  );
  const saver = new FolderSaver({
    root,
    notes,
    writer,
    macId: async () => MAC,
    macKey: { read: async (id) => (id === folderId ? macKey : null) },
    sealer,
    clock,
    ...over,
  });
  for (const kind of kinds) saver.join(kind);
  owners.push(saver);
  return { saver, counts };
}

const fileOf = (kind: Kind, id: string) =>
  path.join(root, ...filePath(kind, id)!.split('/'));

const readJson = async (kind: Kind, id: string) =>
  JSON.parse(await readFile(fileOf(kind, id), 'utf8')) as Fields;

const titleOf = async (kind: Kind, id: string) =>
  ((await readJson(kind, id)).value as Fields).title;

/** Writes a readable item's file as a folder from elsewhere would have it. */
async function plant(kind: Kind, id: string, fields: Fields) {
  await mkdir(path.dirname(fileOf(kind, id)), { recursive: true });
  await writeFile(fileOf(kind, id), `${JSON.stringify(fields, null, 2)}\n`);
}

const envelope = (
  kind: Kind,
  id: string,
  value: Fields,
  more: Fields = {},
) => ({
  kind,
  id,
  format: 1,
  needs: 1,
  changed: 5,
  value,
  ...more,
});

/** Sets the folder's password, and keeps its key on this Mac. */
async function setPassword(keep = true): Promise<Buffer> {
  const key = randomBytes(FOLDER_KEY_BYTES);
  const lock = await lockFolderKey(key, PASSWORD, folderId, 10);
  const file = path.join(root, 'support', 'folder.json');
  const own = JSON.parse(await readFile(file, 'utf8')) as Fields;
  await writeFile(file, JSON.stringify({ ...own, [KEY_LOCK]: lock }));
  if (keep) macKey = key;
  return key;
}

/** Every file under a folder with its bytes, hidden ones included. */
async function snapshotOf(dir: string): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const walk = async (at: string) => {
    for (const entry of await readdir(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) await walk(full);
      else
        found.set(
          path.relative(dir, full),
          (await readFile(full)).toString('base64'),
        );
    }
  };
  await walk(dir);
  return found;
}

describe('saving a change', () => {
  test('written two seconds after the last change, once', async () => {
    const links = new MemoryKind('quicklink');
    const { saver, counts } = make([links]);
    await saver.start();
    assert.equal(saver.status().state, 'ready');

    links.put('ab12', 'First');
    saver.changed('quicklink', 'ab12');
    clock.advance(1_500);
    links.put('ab12', 'Second');
    saver.changed('quicklink', 'ab12');
    clock.advance(1_500);
    await saver.idle();
    assert.equal(counts.written, 0);
    assert.equal(saver.status().waiting, 1);
    clock.advance(500);
    await saver.idle();
    assert.equal(counts.written, 1);
    assert.equal(saver.status().waiting, 0);
    assert.deepEqual(
      await readJson('quicklink', 'ab12'),
      envelope(
        'quicklink',
        'ab12',
        { title: 'Second', colour: 'red' },
        {
          changed: 1,
        },
      ),
    );
    assert.ok(saver.status().savedAt);
  });

  test('Pad waits ten seconds', async () => {
    const pad = new MemoryKind('pad');
    await setPassword();
    const { saver, counts } = make([pad]);
    await saver.start();
    pad.put('ab12', 'A page');
    saver.changed('pad', 'ab12');
    clock.advance(9_000);
    await saver.idle();
    assert.equal(counts.written, 0);
    clock.advance(1_000);
    await saver.idle();
    assert.equal(counts.written, 1);
  });

  test('nothing is written when nothing changed', async () => {
    const links = new MemoryKind('quicklink');
    const snippets = new MemoryKind('snippet');
    await setPassword();
    for (let at = 0; at < 20; at += 1) {
      links.put(`ab${at}`, `Link ${at}`);
      snippets.put(`cd${at}`, `Snippet ${at}`);
    }
    const first = make([links, snippets]);
    await first.saver.start();
    assert.equal(first.counts.written, 40);
    const files = await snapshotOf(root);

    // Told of a change that changed nothing.
    first.saver.changed('quicklink', 'ab1');
    first.saver.changed('snippet', 'cd1');
    await first.saver.saveNow();
    assert.equal(first.counts.written, 40);

    // Started again, as at the next start.
    const second = make([links, snippets]);
    await second.saver.start();
    assert.equal(second.counts.written, 0);
    assert.equal(second.counts.removed, 0);
    assert.deepEqual(await snapshotOf(root), files);
  });
});

describe('comparing at start', () => {
  test('a change here is written, what is missing is taken back after a snapshot, a deletion deletes', async () => {
    const links = new MemoryKind('quicklink');
    links.put('ab12', 'Made here');
    await plant(
      'quicklink',
      'cd34',
      envelope('quicklink', 'cd34', {
        title: 'From the folder',
        colour: 'blue',
      }),
    );
    await plant(
      'quicklink',
      'ef56',
      envelope('quicklink', 'ef56', { title: 'Deleted here' }),
    );
    // Deleted before a stop, with the note kept.
    await mkdir(notes, { recursive: true });
    await writeFile(
      path.join(notes, DELETIONS_FILE),
      JSON.stringify({
        v: 1,
        folder: folderId,
        items: { quicklink: ['ef56'] },
      }),
    );
    const { saver } = make([links]);
    await saver.start();

    assert.equal((await readJson('quicklink', 'ab12')).id, 'ab12');
    assert.deepEqual(links.taken, ['cd34']);
    assert.deepEqual(links.items.get('cd34'), {
      value: { title: 'From the folder', colour: 'blue' },
      changed: 5,
    });
    await assert.rejects(readFile(fileOf('quicklink', 'ef56')));
    assert.ok(!links.items.has('ef56'));
    // The note is let go once done.
    await assert.rejects(readFile(path.join(notes, DELETIONS_FILE)));

    const snapshots = await listSnapshots(notes);
    assert.equal(snapshots.length, 1);
    const { items } = await readSnapshot(notes, snapshots[0], sealer);
    assert.deepEqual(
      items.map((item) => item.id),
      ['ab12'],
    );
  });

  test('a change made while the comparison writes it is saved too', async () => {
    const links = new MemoryKind('quicklink');
    links.put('ab12', 'Old');
    const disk = folderOps(root);
    let saver: FolderSaver | null = null;
    const writer: FolderWriter = {
      ...disk,
      async save(relative, text, sealing) {
        const result = await disk.save(relative, text, sealing);
        if (
          relative.includes('ab12') &&
          links.items.get('ab12')?.changed === 1
        ) {
          links.put('ab12', 'New', 2);
          saver?.changed('quicklink', 'ab12');
        }
        return result;
      },
    };
    saver = make([links], { writer }).saver;
    await saver.start();
    assert.equal(saver.status().waiting, 1);
    clock.advance(2_000);
    await saver.idle();
    assert.equal(await titleOf('quicklink', 'ab12'), 'New');
  });

  test('a file only left as it is makes no snapshot', async () => {
    await plant(
      'quicklink',
      'cd34',
      envelope(
        'quicklink',
        'cd34',
        { title: 'Later' },
        { format: 3, needs: 3 },
      ),
    );
    await plant('quicklink', 'ef56', { kind: 'quicklink' });
    const links = new MemoryKind('quicklink');
    links.put('ab12', 'Here');
    for (let at = 0; at < 3; at += 1) {
      clock.advance(1_000);
      await make([links]).saver.start();
    }
    assert.deepEqual(await listSnapshots(notes), []);
    assert.deepEqual(links.taken, []);
  });

  test('a deletion is kept noted across a stop, and never taken back', async () => {
    const links = new MemoryKind('quicklink');
    links.put('ab12', 'To go');
    const first = make([links]);
    await first.saver.start();
    links.items.delete('ab12');
    await first.saver.deleted('quicklink', 'ab12');
    // Stopped before the wait was over: the file is still there.
    assert.ok(await readFile(fileOf('quicklink', 'ab12')));

    const second = make([links]);
    await second.saver.start();
    await assert.rejects(readFile(fileOf('quicklink', 'ab12')));
    assert.deepEqual(links.taken, []);
    assert.equal(second.counts.removed, 1);
  });

  test('one made again after it was deleted is kept', async () => {
    const links = new MemoryKind('quicklink');
    links.put('ab12', 'First');
    const { saver } = make([links]);
    await saver.start();
    links.items.delete('ab12');
    await saver.deleted('quicklink', 'ab12');
    links.put('ab12', 'Again', 2);
    saver.changed('quicklink', 'ab12');
    await saver.saveNow();
    await saver.idle();
    assert.equal(await titleOf('quicklink', 'ab12'), 'Again');
    await assert.rejects(readFile(path.join(notes, DELETIONS_FILE)));

    // Noted, then made again before a stop: the next start keeps it.
    links.items.delete('ab12');
    await saver.deleted('quicklink', 'ab12');
    links.put('ab12', 'Third', 3);
    const second = make([links]);
    await second.saver.start();
    assert.equal(await titleOf('quicklink', 'ab12'), 'Third');
    await assert.rejects(readFile(path.join(notes, DELETIONS_FILE)));
  });

  for (const others of [false, true]) {
    test(`a deletion made while the folder is compared is kept, and made${others ? ', with another waiting' : ''}`, async () => {
      const links = new MemoryKind('quicklink');
      links.put('ab12', 'Stays');
      links.put('cd34', 'Goes');
      const { saver } = make([links]);
      await saver.start();
      // Another deletion of the same kind may still wait, so its note is
      // there when the comparison begins.
      if (others) {
        await plant(
          'quicklink',
          'ef56',
          envelope('quicklink', 'ef56', { title: 'Old' }),
        );
        await saver.deleted('quicklink', 'ef56');
      }
      // The person deletes one after the working copy was listed for the
      // comparison, but before the comparison reached it.
      const check = links.check.bind(links);
      let fired = false;
      links.check = (id, value) => {
        if (id === 'ab12' && !fired) {
          fired = true;
          links.items.delete('cd34');
          saver.deleted('quicklink', 'cd34').catch(() => {});
        }
        return check(id, value);
      };
      await saver.start();
      assert.ok(fired);
      // Deleted by that comparison, without waiting for another.
      await assert.rejects(readFile(fileOf('quicklink', 'cd34')));
      await saver.saveNow();
      await saver.idle();
      await assert.rejects(readFile(fileOf('quicklink', 'cd34')));
      await assert.rejects(readFile(fileOf('quicklink', 'ef56')));
      assert.equal(await titleOf('quicklink', 'ab12'), 'Stays');

      // Nor is it taken back at the next start.
      links.check = check;
      await make([links]).saver.start();
      assert.equal(links.items.has('cd34'), false);
      assert.deepEqual(links.taken, []);
    });
  }

  test('a deletion noted before the folder was opened is made', async () => {
    const links = new MemoryKind('quicklink');
    await plant(
      'quicklink',
      'ab12',
      envelope('quicklink', 'ab12', { title: 'x' }),
    );
    const { saver } = make([links]);
    await saver.deleted('quicklink', 'ab12');
    await saver.start();
    await assert.rejects(readFile(fileOf('quicklink', 'ab12')));
    assert.deepEqual(links.taken, []);
  });

  test('the folder names this Mac, every other key kept', async () => {
    const file = path.join(root, 'support', 'folder.json');
    const own = JSON.parse(await readFile(file, 'utf8')) as Fields;
    await writeFile(file, JSON.stringify({ ...own, later: { a: 1 } }));
    const { saver } = make([]);
    await saver.start();
    const after = JSON.parse(await readFile(file, 'utf8')) as Fields;
    assert.deepEqual(after, { ...own, later: { a: 1 }, [USED_BY]: MAC });
  });
});

describe('a damaged working copy never deletes a file', () => {
  const plantThree = async () => {
    for (const id of ['ab12', 'cd34', 'ef56']) {
      await plant('quicklink', id, envelope('quicklink', id, { title: id }));
    }
  };

  test('one that can’t be listed: nothing written, deleted or taken in', async () => {
    await plantThree();
    const before = await snapshotOf(path.join(root, 'support', 'quicklinks'));
    const links = new MemoryKind('quicklink');
    links.broken = true;
    const { saver, counts } = make([links]);
    await saver.start();
    saver.changed('quicklink', 'ab12');
    await saver.saveNow();
    assert.equal(counts.written + counts.removed, 0);
    assert.deepEqual(
      await snapshotOf(path.join(root, 'support', 'quicklinks')),
      before,
    );
  });

  test('one that can’t be read at all: nothing written, and bringing back offered', async () => {
    await plantThree();
    const before = await snapshotOf(root);
    const links = new MemoryKind('quicklink');
    const { saver, counts } = make([links], {
      workingCopy: () => 'unreadable',
    });
    await saver.start();
    assert.equal(saver.status().state, 'restore');
    links.put('ab12', 'Changed');
    saver.changed('quicklink', 'ab12');
    await saver.saveNow();
    assert.equal(counts.written + counts.removed, 0);
    assert.deepEqual(await snapshotOf(root), before);
  });

  test('one found empty: the folder keeps everything, and gives it back', async () => {
    await plantThree();
    const links = new MemoryKind('quicklink');
    const { saver, counts } = make([links]);
    await saver.start();
    assert.equal(counts.removed, 0);
    assert.deepEqual(links.taken.sort(), ['ab12', 'cd34', 'ef56']);
    for (const id of ['ab12', 'cd34', 'ef56']) {
      assert.ok(await readFile(fileOf('quicklink', id)));
    }
  });
});

describe('stopped at every point of a write', () => {
  /** Steps that stop for good at one point, as a core killed there. */
  const stoppedAt = (point: 'before' | 'written' | 'swapped'): DiskSteps => {
    const never = new Promise<never>(() => {});
    return {
      writeAll: async (handle, bytes) => {
        if (point === 'before') {
          await handle.writeFile(bytes.subarray(0, 3));
          return never;
        }
        await realSteps.writeAll(handle, bytes);
      },
      rename: async (from, to) => {
        if (point === 'written') return never;
        await realSteps.rename(from, to);
        return never;
      },
    };
  };

  for (const point of ['before', 'written', 'swapped'] as const) {
    test(`stopped ${point}: the old file or the new, then the new`, async () => {
      const links = new MemoryKind('quicklink');
      links.put('ab12', 'Old');
      await make([links]).saver.start();
      const old = await readFile(fileOf('quicklink', 'ab12'), 'utf8');

      links.put('ab12', 'New', 2);
      const first = make([links], { steps: stoppedAt(point) });
      // Never awaited: it stops at that point for good.
      first.saver.start().catch(() => {});
      for (let wait = 0; wait < 50; wait += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const now = await readFile(fileOf('quicklink', 'ab12'), 'utf8');
      // Whole either way: never a part of one.
      assert.ok(now === old || JSON.parse(now).value.title === 'New');

      const second = make([links]);
      await second.saver.start();
      assert.deepEqual((await readJson('quicklink', 'ab12')).value, {
        title: 'New',
        colour: 'red',
      });
      assert.deepEqual(links.taken, []);
      // Nothing half-written is left behind.
      assert.deepEqual(
        await readdir(path.dirname(fileOf('quicklink', 'ab12'))),
        ['ab12.json'],
      );
    });
  }
});

describe('the folder’s state', () => {
  test('disk full: nothing half-written, and saved when there is room', async () => {
    const links = new MemoryKind('quicklink');
    links.put('ab12', 'Old');
    await make([links]).saver.start();
    const old = await readFile(fileOf('quicklink', 'ab12'), 'utf8');

    let full = true;
    const steps: DiskSteps = {
      writeAll: async (handle, bytes) => {
        if (full) {
          await handle.writeFile(bytes.subarray(0, 2));
          throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
        }
        await realSteps.writeAll(handle, bytes);
      },
      rename: realSteps.rename,
    };
    const { saver } = make([links], { steps });
    await saver.start();
    const states: string[] = [];
    saver.onStatus((status) => {
      if (states.at(-1) !== status.state) states.push(status.state);
    });
    links.put('ab12', 'New', 2);
    saver.changed('quicklink', 'ab12');
    clock.advance(2_000);
    await saver.idle();
    assert.equal(saver.status().state, 'full');
    assert.equal(saver.status().waiting, 1);
    assert.equal(await readFile(fileOf('quicklink', 'ab12'), 'utf8'), old);
    const left = await readdir(path.dirname(fileOf('quicklink', 'ab12')));
    assert.deepEqual(left, ['ab12.json']);

    full = false;
    clock.advance(LOOK_AGAIN_MS);
    await saver.idle();
    assert.equal(saver.status().state, 'ready');
    assert.equal(saver.status().waiting, 0);
    assert.equal(await titleOf('quicklink', 'ab12'), 'New');
    assert.deepEqual(states, ['ready', 'full', 'ready']);
  });

  test('the folder gone half-way: nothing made in its place, all saved when it’s back', async () => {
    const links = new MemoryKind('quicklink');
    for (let at = 0; at < 20; at += 1) links.put(`ab${at}`, `Link ${at}`);
    let writes = 0;
    const away = path.join(base, 'unplugged');
    const steps: DiskSteps = {
      writeAll: realSteps.writeAll,
      rename: async (from, to) => {
        await realSteps.rename(from, to);
        writes += 1;
        if (writes === 5) await rename(root, away);
      },
    };
    const { saver } = make([links], { steps });
    await saver.start();
    assert.equal(saver.status().state, 'away');
    // Nothing was made where the folder was.
    await assert.rejects(readdir(root));

    await rename(away, root);
    clock.advance(LOOK_AGAIN_MS);
    await saver.idle();
    assert.equal(saver.status().state, 'ready');
    const { ids } = await folderOps(root).list('quicklink');
    assert.equal(ids.length, 20);
  });

  test('another Mac’s folder is left alone until it’s used here', async () => {
    const file = path.join(root, 'support', 'folder.json');
    const own = JSON.parse(await readFile(file, 'utf8')) as Fields;
    await writeFile(file, JSON.stringify({ ...own, [USED_BY]: OTHER_MAC }));
    const links = new MemoryKind('quicklink');
    links.put('ab12', 'Here');
    const before = await snapshotOf(root);
    const { saver } = make([links]);
    await saver.start();
    assert.equal(saver.status().state, 'elsewhere');
    saver.changed('quicklink', 'ab12');
    await saver.saveNow();
    assert.deepEqual(await snapshotOf(root), before);

    await saver.useHere();
    assert.equal(saver.status().state, 'ready');
    assert.equal(
      (JSON.parse(await readFile(file, 'utf8')) as Fields)[USED_BY],
      MAC,
    );
    assert.ok(await readFile(fileOf('quicklink', 'ab12')));
  });

  test('a folder for a newer Offlane, or with no version file, is never written', async () => {
    const versionFile = path.join(root, 'support', 'version.json');
    for (const [text, state] of [
      [
        JSON.stringify({
          version: 4,
          needs: 3,
          writtenBy: '9.0.0',
          migrated: [],
        }),
        'newer',
      ],
      [null, 'damaged'],
      ['{"version": 1, "needs"', 'damaged'],
    ] as const) {
      if (text === null) await rm(versionFile);
      else await writeFile(versionFile, text);
      const links = new MemoryKind('quicklink');
      links.put('ab12', 'Here');
      const before = await snapshotOf(root);
      const { saver } = make([links]);
      await saver.start();
      assert.equal(saver.status().state, state);
      saver.changed('quicklink', 'ab12');
      await saver.saveNow();
      assert.deepEqual(await snapshotOf(root), before);
    }
  });

  test('a folder for a newer Offlane it may still write is written', async () => {
    await writeFile(
      path.join(root, 'support', 'version.json'),
      JSON.stringify({
        version: 3,
        needs: 1,
        writtenBy: '9.0.0',
        migrated: [],
      }),
    );
    const links = new MemoryKind('quicklink');
    links.put('ab12', 'Here');
    const { saver } = make([links]);
    await saver.start();
    assert.equal(saver.status().state, 'ready');
    assert.ok(await readFile(fileOf('quicklink', 'ab12')));
    // Its version file is left as it was.
    assert.equal(
      JSON.parse(
        await readFile(path.join(root, 'support', 'version.json'), 'utf8'),
      ).version,
      3,
    );
  });

  test('says how it stands each time that changes', async () => {
    const links = new MemoryKind('quicklink');
    const { saver } = make([links]);
    const seen: string[] = [];
    saver.onStatus((status) => seen.push(`${status.state}/${status.waiting}`));
    await saver.start();
    links.put('ab12', 'x');
    saver.changed('quicklink', 'ab12');
    saver.changed('quicklink', 'ab12');
    clock.advance(2_000);
    await saver.idle();
    assert.deepEqual(seen, ['ready/0', 'ready/1', 'ready/0']);
  });
});

describe('files this Offlane can’t use', () => {
  test('one a newer Offlane wrote is left whole and counted, never taken in', async () => {
    const later = envelope(
      'quicklink',
      'ab12',
      { title: 'Later' },
      { format: 3, needs: 3 },
    );
    await plant('quicklink', 'ab12', later);
    await plant('quicklink', 'cd34', later as Fields);
    const links = new MemoryKind('quicklink');
    links.put('ab12', 'Here');
    const before = await readFile(fileOf('quicklink', 'ab12'), 'utf8');
    const { saver } = make([links]);
    await saver.start();
    assert.equal(await readFile(fileOf('quicklink', 'ab12'), 'utf8'), before);
    // cd34's file says it is ab12, so it is damaged, not newer.
    assert.equal(saver.status().newer, 1);
    assert.equal(saver.status().damaged, 1);
    assert.deepEqual(links.taken, []);
  });

  test('fields and choices it doesn’t know are kept', async () => {
    await plant(
      'quicklink',
      'ab12',
      envelope(
        'quicklink',
        'ab12',
        { title: 'Old', colour: 'ultraviolet', sound: 'chime' },
        { format: 2, later: true },
      ),
    );
    const links = new MemoryKind('quicklink');
    links.put('ab12', 'Old');
    const { saver } = make([links]);
    await saver.start();
    links.put('ab12', 'New', 9);
    saver.changed('quicklink', 'ab12');
    await saver.saveNow();
    assert.deepEqual(await readJson('quicklink', 'ab12'), {
      kind: 'quicklink',
      id: 'ab12',
      format: 2,
      needs: 1,
      changed: 9,
      value: { title: 'New', colour: 'ultraviolet', sound: 'chime' },
      later: true,
    });
  });

  test('a link in a file’s place is counted, and the rest are saved', async () => {
    const outside = path.join(base, 'outside.json');
    await writeFile(outside, 'mine');
    await mkdir(path.join(root, 'support', 'quicklinks'));
    await symlink(outside, fileOf('quicklink', 'ab12'));
    const links = new MemoryKind('quicklink');
    links.put('ab12', 'One');
    links.put('cd34', 'Two');
    const { saver } = make([links]);
    await saver.start();
    assert.equal(await readFile(outside, 'utf8'), 'mine');
    assert.ok(await readFile(fileOf('quicklink', 'cd34')));
    assert.equal(saver.status().damaged, 1);
    assert.equal(saver.status().state, 'ready');

    // Told of a change to it, it is tried once, and not again and again.
    saver.changed('quicklink', 'ab12');
    clock.advance(2_000);
    await saver.idle();
    assert.equal(clock.timers.size, 0);
    assert.equal(await readFile(outside, 'utf8'), 'mine');
  });
});

describe('what is private', () => {
  test('nothing private is saved until a password is set', async () => {
    const snippets = new MemoryKind('snippet');
    const links = new MemoryKind('quicklink');
    snippets.put('ab12', 'a secret');
    links.put('cd34', 'Readable');
    const { saver } = make([snippets, links]);
    // Not known before the folder is read: never said to have none.
    assert.equal(saver.status().private, 'unknown');
    await saver.start();
    assert.equal(saver.status().private, 'no-password');
    assert.equal(saver.status().state, 'ready');
    await assert.rejects(readFile(fileOf('snippet', 'ab12')));
    assert.ok(await readFile(fileOf('quicklink', 'cd34')));
    saver.changed('snippet', 'ab12');
    await saver.saveNow();
    assert.equal(clock.timers.size, 0);
    await assert.rejects(readFile(fileOf('snippet', 'ab12')));
  });

  test('with a password not yet typed here, it waits; then it is locked', async () => {
    const key = await setPassword(false);
    const snippets = new MemoryKind('snippet');
    snippets.put('ab12', 'a secret');
    const { saver } = make([snippets]);
    await saver.start();
    assert.equal(saver.status().state, 'locked');
    assert.equal(saver.status().private, 'locked');
    saver.changed('snippet', 'ab12');
    await saver.saveNow();
    // Not kept waiting, so nothing wakes again and again for it.
    assert.equal(saver.status().waiting, 0);
    assert.equal(clock.timers.size, 0);
    await assert.rejects(readFile(fileOf('snippet', 'ab12')));

    macKey = key;
    await saver.keyChanged();
    assert.equal(saver.status().state, 'ready');
    assert.equal(saver.status().private, 'saved');
    assert.equal(saver.status().waiting, 0);
    const bytes = await readFile(fileOf('snippet', 'ab12'));
    assert.doesNotMatch(bytes.toString('latin1'), /secret|ab12/);
  });

  test('a key this Mac keeps that isn’t the folder’s is never used', async () => {
    await setPassword(false);
    macKey = randomBytes(FOLDER_KEY_BYTES);
    const snippets = new MemoryKind('snippet');
    snippets.put('ab12', 'a secret');
    const { saver } = make([snippets]);
    await saver.start();
    assert.equal(saver.status().private, 'locked');
    await assert.rejects(readFile(fileOf('snippet', 'ab12')));
  });
});

describe('quitting', () => {
  test('what is waiting is saved, and nothing after', async () => {
    const links = new MemoryKind('quicklink');
    const { saver, counts } = make([links]);
    await saver.start();
    links.put('ab12', 'x');
    saver.changed('quicklink', 'ab12');
    await saver.stop();
    assert.equal(counts.written, 1);
    links.put('cd34', 'y');
    saver.changed('quicklink', 'cd34');
    await saver.saveNow();
    await saver.start();
    assert.equal(counts.written, 1);
  });

  test('a disk that hangs holds the quit for two seconds at most', async () => {
    const links = new MemoryKind('quicklink');
    let hang = false;
    const steps: DiskSteps = {
      writeAll: async (handle, bytes) => {
        if (hang) return new Promise<never>(() => {});
        await realSteps.writeAll(handle, bytes);
      },
      rename: realSteps.rename,
    };
    const { saver } = make([links], { steps });
    await saver.start();
    hang = true;
    links.put('ab12', 'x');
    saver.changed('quicklink', 'ab12');
    let done = false;
    const stopping = saver.stop().then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(done, false);
    clock.advance(2_000);
    await stopping;
    assert.equal(done, true);
  });

  test('a write the disk holds is given up as it stops, its file closed', async () => {
    const links = new MemoryKind('quicklink');
    const held: FileHandle[] = [];
    let hang = false;
    const steps: DiskSteps = {
      writeAll: async (handle, bytes) => {
        if (!hang) return realSteps.writeAll(handle, bytes);
        held.push(handle);
        return new Promise<never>(() => {});
      },
      rename: realSteps.rename,
    };
    const { saver } = make([links], { steps });
    await saver.start();
    hang = true;
    links.put('ab12', 'x');
    saver.changed('quicklink', 'ab12');
    clock.advance(2_000);
    for (let wait = 0; wait < 50 && held.length === 0; wait += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(held.length, 1);
    assert.notEqual(held[0].fd, -1);
    const stopping = saver.stop();
    clock.advance(QUIT_SAVE_MS);
    await stopping;
    // Closed by the stop, not left for the garbage collector.
    assert.equal(held[0].fd, -1);
  });

  test('a writer whose closing hangs holds the quit no longer than its time', async () => {
    const links = new MemoryKind('quicklink');
    const ops = folderOps(root);
    let closes = 0;
    const writer: FolderWriter = {
      ...ops,
      close: () => {
        closes += 1;
        return new Promise<never>(() => {});
      },
    };
    const { saver } = make([links], { writer });
    await saver.start();
    let done = false;
    const stopping = saver.stop().then(() => {
      done = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(closes, 1);
    assert.equal(done, false);
    clock.advance(QUIT_SAVE_MS);
    await stopping;
    assert.equal(done, true);
  });

  test('a save still under way when the time is up writes nothing after the stop', async () => {
    const links = new MemoryKind('quicklink');
    const ops = folderOps(root);
    let hold = false;
    let release: (() => void) | null = null;
    let stopped = false;
    const late: string[] = [];
    const writer: FolderWriter = {
      ...ops,
      async load(relative, sealing) {
        // Held at its first read: the folder's own file, read again to see
        // that it is still this Mac's, or the item's.
        if (
          hold &&
          !release &&
          (relative.includes('quicklinks') || relative.endsWith('folder.json'))
        ) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return ops.load(relative, sealing);
      },
      async save(relative, text, sealing) {
        if (stopped) late.push(relative);
        return ops.save(relative, text, sealing);
      },
    };
    const { saver } = make([links], { writer });
    await saver.start();
    hold = true;
    links.put('ab12', 'x');
    saver.changed('quicklink', 'ab12');
    const stopping = saver.stop();
    clock.advance(QUIT_SAVE_MS);
    await stopping;
    stopped = true;
    for (let wait = 0; wait < 50 && !release; wait += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.ok(release, 'the save was under way');
    (release as () => void)();
    await saver.idle();
    assert.deepEqual(late, []);
    await assert.rejects(readFile(fileOf('quicklink', 'ab12')));
  });

  test('stopping waits for the note of a deletion', async () => {
    const links = new MemoryKind('quicklink');
    links.put('ab12', 'x');
    const { saver } = make([links]);
    await saver.start();
    links.items.delete('ab12');
    const deleting = saver.deleted('quicklink', 'ab12');
    const stopping = saver.stop();
    clock.advance(QUIT_SAVE_MS);
    await Promise.all([deleting, stopping]);
    // Noted, or done: either way never brought back.
    const second = make([links]);
    await second.saver.start();
    assert.deepEqual(links.taken, []);
    await assert.rejects(readFile(fileOf('quicklink', 'ab12')));
  });
});

describe('many items', () => {
  test('10,000 are saved, and a second start writes none', async () => {
    const links = new MemoryKind('quicklink');
    for (let at = 0; at < 10_000; at += 1) {
      links.put(`q${at.toString(36).padStart(4, '0')}`, `Link ${at}`);
    }
    const first = make([links]);
    await first.saver.start();
    assert.equal(first.counts.written, 10_000);
    assert.equal((await folderOps(root).list('quicklink')).ids.length, 10_000);
    const second = make([links]);
    await second.saver.start();
    assert.equal(second.counts.written, 0);
    assert.equal(second.saver.status().state, 'ready');
  });
});

describe('on a thread of its own', () => {
  test('saves and compares as it does here', async () => {
    await setPassword();
    const thread = threadWriter(
      root,
      path.resolve(
        __dirname,
        '..',
        '..',
        '..',
        'src',
        'folder',
        'writerThread.ts',
      ),
    );
    try {
      const snippets = new MemoryKind('snippet');
      snippets.put('ab12', 'a secret');
      const { saver } = make([snippets], { writer: thread });
      await saver.start();
      assert.equal(saver.status().state, 'ready');
      const bytes = await readFile(fileOf('snippet', 'ab12'));
      assert.doesNotMatch(bytes.toString('latin1'), /secret/);
      snippets.put('ab12', 'changed', 2);
      saver.changed('snippet', 'ab12');
      await saver.saveNow();
      const again = make([new MemoryKind('snippet')], { writer: thread });
      await again.saver.start();
      assert.equal(again.counts.written, 0);
    } finally {
      await thread.close();
    }
  });
});

test('the folder and the notes are always given', () => {
  const writer = folderOps(root);
  const deps = {
    writer,
    macId: async () => MAC,
    macKey: { read: async () => null },
    sealer,
  };
  assert.throws(() => new FolderSaver({ ...deps, root: '', notes }));
  assert.throws(() => new FolderSaver({ ...deps, root: 'Offlane', notes }));
  assert.throws(() => new FolderSaver({ ...deps, root, notes: '' }));
});

describe('when each part is written', () => {
  test('settings, aliases and this Mac’s own settings: two seconds after the last change', async () => {
    const parts = (['settings', 'shortcuts', 'thisMac'] as const).map(
      (file) => new MemoryFile(file),
    );
    const { saver, counts } = make(parts);
    await saver.start();
    assert.equal(counts.written, 0);
    for (const part of parts) {
      part.put('dark');
      saver.fileChanged(part.file);
    }
    clock.advance(1_999);
    await saver.idle();
    assert.equal(counts.written, 0);
    clock.advance(1);
    await saver.idle();
    assert.equal(counts.written, 3);
    for (const name of ['settings.json', 'shortcuts.json', 'this-mac.json']) {
      const fields = JSON.parse(await readFile(partFile(name), 'utf8'));
      assert.deepEqual(fields.value, { theme: 'dark' }, name);
    }
  });

  test('History: at once when a run ends, or a minute after its last change', async () => {
    await setPassword();
    const history = new MemoryKind('history');
    const { saver, counts } = make([history]);
    await saver.start();

    // Nothing signals: a minute after the last change.
    history.put('2026-12-15', 'One run');
    saver.changed('history', '2026-12-15');
    clock.advance(59_999);
    await saver.idle();
    assert.equal(counts.written, 0);
    clock.advance(1);
    await saver.idle();
    assert.equal(counts.written, 1);

    // A run ends: written at once.
    history.put('2026-12-15', 'Two runs', 2);
    saver.changed('history', '2026-12-15');
    clock.advance(1_000);
    await saver.idle();
    assert.equal(counts.written, 1);
    saver.runEnded('history');
    clock.advance(0);
    await saver.idle();
    assert.equal(counts.written, 2);
    assert.equal(saver.status().waiting, 0);

    // Only History is saved so: another kind still waits.
    const links = new MemoryKind('quicklink');
    saver.join(links);
    await saver.idle();
    links.put('ab12', 'x');
    saver.changed('quicklink', 'ab12');
    saver.runEnded('quicklink');
    clock.advance(0);
    await saver.idle();
    assert.equal(counts.written, 2);
    clock.advance(2_000);
    await saver.idle();
    assert.equal(counts.written, 3);
  });

  test('learnt ranking: at most every fifteen minutes, and as Offlane quits', async () => {
    await setPassword();
    const learnt = new MemoryFile('learnt');
    const { saver, counts } = make([learnt]);
    await saver.start();

    learnt.put('one');
    saver.fileChanged('learnt');
    clock.advance(0);
    await saver.idle();
    assert.equal(counts.written, 1);

    // Changes that never stop still write no more often.
    for (let minute = 1; minute < 15; minute += 1) {
      learnt.put(`rank ${minute}`, minute);
      saver.fileChanged('learnt');
      clock.advance(60_000);
      await saver.idle();
      assert.equal(counts.written, 1, `minute ${minute}`);
    }
    clock.advance(60_000);
    await saver.idle();
    assert.equal(counts.written, 2);
    assert.equal(saver.status().waiting, 0);

    // Quitting saves it whatever its wait.
    learnt.put('at quit', 99);
    saver.fileChanged('learnt');
    await saver.stop();
    assert.equal(counts.written, 3);
  });
});

describe('a part that is one file', () => {
  test('written whole and private, readable where it should be, with what it doesn’t know kept', async () => {
    const settings = new MemoryFile('settings');
    await writeFile(
      partFile('settings.json'),
      JSON.stringify({
        file: 'settings',
        format: 1,
        needs: 1,
        changed: 5,
        value: { theme: 'dark', laterSetting: 7 },
        laterKey: true,
      }),
    );
    settings.put('light', 9);
    const { saver } = make([settings]);
    await saver.start();
    const text = await readFile(partFile('settings.json'), 'utf8');
    assert.deepEqual(JSON.parse(text), {
      file: 'settings',
      format: 1,
      needs: 1,
      changed: 9,
      value: { theme: 'light', laterSetting: 7 },
      laterKey: true,
    });
    assert.equal((await stat(partFile('settings.json'))).mode & 0o777, 0o600);
    // Nothing beside it.
    assert.deepEqual(
      (await readdir(path.join(root, 'support'))).filter((name) =>
        name.startsWith('.'),
      ),
      [],
    );
  });

  test('learnt ranking is locked, and waits for a password', async () => {
    const learnt = new MemoryFile('learnt');
    learnt.put('secret ranking');
    const first = make([learnt]);
    await first.saver.start();
    first.saver.fileChanged('learnt');
    await first.saver.saveNow();
    await assert.rejects(readFile(partFile('learnt.locked')));
    assert.equal(clock.timers.size, 0);

    await setPassword();
    const second = make([learnt]);
    await second.saver.start();
    const bytes = await readFile(partFile('learnt.locked'));
    assert.doesNotMatch(bytes.toString('latin1'), /secret|ranking|theme/);
    // Sealed for its place: opened again, nothing is written.
    const third = make([learnt]);
    await third.saver.start();
    assert.equal(third.counts.written, 0);
  });

  test('taken in from the folder where this Mac has none, after a snapshot', async () => {
    const shortcuts = new MemoryFile('shortcuts');
    const settings = new MemoryFile('settings');
    settings.put('mine');
    await writeFile(
      partFile('shortcuts.json'),
      JSON.stringify({
        file: 'shortcuts',
        format: 1,
        needs: 1,
        changed: 5,
        value: { theme: 'theirs' },
      }),
    );
    const { saver } = make([shortcuts, settings]);
    await saver.start();
    assert.deepEqual(shortcuts.taken, [{ theme: 'theirs' }]);
    const names = await listSnapshots(notes);
    assert.equal(names.length, 1);
    const { items } = await readSnapshot(notes, names[0], sealer);
    assert.deepEqual(
      items.map((item) => [item.kind, item.id]),
      [['settings', 'whole']],
    );
  });

  test('another part’s file in its place, or one that isn’t sound, is left and counted', async () => {
    const settings = new MemoryFile('settings');
    const shortcuts = new MemoryFile('shortcuts');
    await writeFile(
      partFile('settings.json'),
      JSON.stringify({
        file: 'shortcuts',
        format: 1,
        needs: 1,
        changed: 5,
        value: { theme: 'x' },
      }),
    );
    await writeFile(partFile('shortcuts.json'), '{ not whole');
    const before = await snapshotOf(root);
    const { saver } = make([settings, shortcuts]);
    await saver.start();
    assert.equal(saver.status().damaged, 2);
    assert.deepEqual(settings.taken, []);
    const after = await snapshotOf(root);
    for (const name of ['support/settings.json', 'support/shortcuts.json']) {
      assert.equal(after.get(name), before.get(name), name);
    }
  });

  test('what a stop left half-written beside it is cleared away, and nothing else', async () => {
    const settings = new MemoryFile('settings');
    const half = partFile('.settings.json.0123456789ab.tmp');
    const other = partFile('.ignore.0123456789ab.tmp');
    await writeFile(half, 'half');
    await writeFile(other, 'not ours');
    const { saver } = make([settings]);
    await saver.start();
    await assert.rejects(readFile(half));
    assert.equal(await readFile(other, 'utf8'), 'not ours');
  });
});

describe('contents.json', () => {
  const contents = async () =>
    JSON.parse(await readFile(partFile('contents.json'), 'utf8')) as Fields;

  test('says what each part holds, made again at each save', async () => {
    const links = new MemoryKind('quicklink');
    const settings = new MemoryFile('settings');
    links.put('ab12', 'One');
    links.put('cd34', 'Two');
    settings.put('dark');
    const { saver } = make([links, settings]);
    await saver.start();
    assert.deepEqual((await contents()).parts, {
      quicklinks: 2,
      'settings.json': 1,
    });

    links.put('ef56', 'Three');
    saver.changed('quicklink', 'ef56');
    await saver.saveNow();
    assert.deepEqual((await contents()).parts, {
      quicklinks: 3,
      'settings.json': 1,
    });

    links.items.delete('ab12');
    await saver.deleted('quicklink', 'ab12');
    await saver.saveNow();
    assert.equal(((await contents()).parts as Fields).quicklinks, 2);
  });

  test('keeps the count of a locked part it can’t see now', async () => {
    await writeFile(
      partFile('contents.json'),
      JSON.stringify({ format: 1, needs: 1, parts: { snippets: 40 } }),
    );
    const snippets = new MemoryKind('snippet');
    const links = new MemoryKind('quicklink');
    links.put('ab12', 'x');
    const { saver } = make([snippets, links]);
    await saver.start();
    assert.deepEqual((await contents()).parts, {
      snippets: 40,
      quicklinks: 1,
    });
  });

  test('not written again when nothing changed', async () => {
    const links = new MemoryKind('quicklink');
    links.put('ab12', 'x');
    const first = make([links]);
    await first.saver.start();
    const before = await stat(partFile('contents.json'));
    await rename(partFile('contents.json'), partFile('contents-kept.json'));
    await rename(partFile('contents-kept.json'), partFile('contents.json'));
    const second = make([links]);
    await second.saver.start();
    const after = await stat(partFile('contents.json'));
    assert.equal(after.ino, before.ino);
  });
});

describe('deletions past the most kept noted', () => {
  test('refused with words the caller sees, and the file still deleted once there is room', async () => {
    const links = new MemoryKind('quicklink');
    for (const id of ['ab12', 'cd34', 'ef56']) links.put(id, id);
    const { saver } = make([links], { maxNoted: 2 });
    await saver.start();
    for (const id of ['ab12', 'cd34', 'ef56']) links.items.delete(id);
    await saver.deleted('quicklink', 'ab12');
    await saver.deleted('quicklink', 'cd34');
    await assert.rejects(saver.deleted('quicklink', 'ef56'), (error) => {
      assert.ok(error instanceof DeletionNotNoted);
      assert.doesNotMatch(error.message, /\//);
      return true;
    });
    assert.equal(saver.status().waiting, 3);

    // Not deleted before it is noted.
    clock.advance(0);
    await saver.idle();
    assert.ok(await readFile(fileOf('quicklink', 'ef56')));

    // Compared meanwhile, it is never taken back in; once the others are
    // gone, it is noted and deleted too.
    await saver.start();
    await saver.saveNow();
    await saver.idle();
    assert.deepEqual(links.taken, []);
    for (const id of ['ab12', 'cd34', 'ef56']) {
      await assert.rejects(readFile(fileOf('quicklink', id)), id);
    }
    assert.equal(saver.status().waiting, 0);
    await assert.rejects(readFile(path.join(notes, DELETIONS_FILE)));
  });

  test('compared while there is no room: neither taken back in nor deleted', async () => {
    // A private deletion stays noted while there is no password, so the
    // note stays full.
    const snippets = new MemoryKind('snippet');
    const links = new MemoryKind('quicklink');
    links.put('ab12', 'x');
    const { saver } = make([snippets, links], { maxNoted: 1 });
    await saver.start();
    await saver.deleted('snippet', 'cd34');
    links.items.delete('ab12');
    await assert.rejects(saver.deleted('quicklink', 'ab12'), DeletionNotNoted);
    await saver.start();
    await saver.saveNow();
    assert.deepEqual(links.taken, []);
    assert.ok(await readFile(fileOf('quicklink', 'ab12')));
    assert.equal(saver.status().waiting, 1);
  });

  test('made again before there was room: kept', async () => {
    const links = new MemoryKind('quicklink');
    for (const id of ['ab12', 'cd34']) links.put(id, id);
    const { saver } = make([links], { maxNoted: 1 });
    await saver.start();
    links.items.delete('ab12');
    await saver.deleted('quicklink', 'ab12');
    await assert.rejects(saver.deleted('quicklink', 'cd34'), DeletionNotNoted);
    saver.changed('quicklink', 'cd34');
    await saver.saveNow();
    await saver.idle();
    await assert.rejects(readFile(fileOf('quicklink', 'ab12')));
    assert.ok(await readFile(fileOf('quicklink', 'cd34')));
  });

  test('a note that can’t be written is said so, and the file still goes', async () => {
    const links = new MemoryKind('quicklink');
    links.put('ab12', 'x');
    // Something that isn't a folder where the notes go.
    await writeFile(notes, 'not a folder');
    const { saver } = make([links]);
    await saver.start();
    links.items.delete('ab12');
    await assert.rejects(saver.deleted('quicklink', 'ab12'), DeletionNotNoted);
    await saver.saveNow();
    await assert.rejects(readFile(fileOf('quicklink', 'ab12')));
  });
});
