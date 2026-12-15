// SPDX-License-Identifier: GPL-3.0-or-later
// Keeping the search lists, the working copy and the Offlane folder in
// step, with a real temporary folder. A stop is made by leaving a run where
// it is: its clock never moves again, so nothing more of it happens, and a
// new run starts on the same folder, notes and working copy. After each,
// the three agree. Also: the catalogue thrown away, 10,000 items, an alias
// whose thing isn't here, and search answering while a folder is taken in.
// The folder's path is always given, so no test can reach a real one.
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import type { Fields } from '../../../shared/folder/envelope';
import { shownOnly } from '../../../shared/folder/inStep';
import type { Kind } from '../../../shared/folder/kinds';
import { QUIT_SAVE_MS } from '../../../shared/folder/saving';
import { CATALOGUE_FILE, FolderCatalogue } from '../../../src/folder/catalogue';
import {
  FolderInStep,
  type ListedFile,
  type ListedKind,
  REMOVING_FILE,
  type SearchList,
} from '../../../src/folder/inStep';
import { FolderError } from '../../../src/folder/disk';
import { makeFolder } from '../../../src/folder/place';
import {
  DELETIONS_FILE,
  FolderSaver,
  filePath,
  type WorkingItem,
} from '../../../src/folder/saver';
import { type FolderWriter, folderOps } from '../../../src/folder/writer';
import type { KeySealer } from '../../../src/launcher/db';
import type { Clock } from '../../../src/launcher/scheduler';

const MAC = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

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

const never = () => new Promise<never>(() => {});

/** One kind's working copy, kept across runs as a database would be: its
 *  items and its count of changes. */
class Store {
  readonly items = new Map<string, WorkingItem>();
  count = 0;
  /** What the next deletion does: `hang` stops before it, `after` stops
   *  once the item is gone. */
  removing: 'ok' | 'hang' | 'after' | 'fail' = 'ok';
  /** Takes in this many, then stops. */
  takeInLeft = Infinity;
  /** Each item taken in waits for this. */
  takeInGate: Promise<void> | null = null;
  /** How many were begun to be taken in. */
  takeInCalls = 0;
  put(id: string, title: string) {
    this.items.set(id, { value: { title }, changed: this.count + 1 });
    this.count += 1;
  }
}

/** A kind's search list, in memory: lost with its run. */
class Lists implements SearchList {
  shown = new Map<string, string>();
  swaps = 0;
  /** Making what was taken in hangs: a stop before the swap. */
  hangOnSwap = false;
  constructor(private readonly store: Store) {}
  async prepare(ids: ReadonlySet<string> | null) {
    if (this.hangOnSwap && ids !== null) await never();
    const found = new Map<string, string | null>();
    for (const id of ids ?? this.store.items.keys()) {
      const item = this.store.items.get(id);
      found.set(id, item ? String(item.value.title) : null);
    }
    return () => {
      const next = ids === null ? new Map<string, string>() : this.shown;
      for (const [id, title] of found) {
        if (title === null) next.delete(id);
        else next.set(id, title);
      }
      this.shown = next;
      this.swaps += 1;
    };
  }
  drop(id: string) {
    this.shown.delete(id);
  }
  ids() {
    return new Set(this.shown.keys());
  }
  /** What search finds for a word, as the launcher would. */
  find(word: string) {
    return [...this.shown.values()].filter((title) => title.includes(word));
  }
}

class Things implements ListedKind {
  readonly search: Lists;
  constructor(
    readonly kind: Kind,
    readonly store: Store,
  ) {
    this.search = new Lists(store);
  }
  async list() {
    return [...this.store.items.keys()];
  }
  async read(id: string) {
    return this.store.items.get(id) ?? null;
  }
  check(_id: string, value: Readonly<Fields>): Fields | null {
    return typeof value.title === 'string' ? { title: value.title } : null;
  }
  async takeIn(id: string, value: Fields, changed: number) {
    this.store.takeInCalls += 1;
    if (this.store.takeInLeft <= 0) await never();
    this.store.takeInLeft -= 1;
    if (this.store.takeInGate) await this.store.takeInGate;
    this.store.items.set(id, { value, changed });
  }
  async changes() {
    return this.store.count;
  }
  async remove(id: string) {
    if (this.store.removing === 'hang') await never();
    if (this.store.removing === 'fail') throw new Error('Read-only.');
    if (this.store.items.delete(id)) this.store.count += 1;
    if (this.store.removing === 'after') await never();
  }
}

/** Aliases, by the quicklink they name: every alias is kept in the file,
 *  and only those whose quicklink is listed are shown. */
class Aliases implements ListedFile {
  readonly file = 'shortcuts' as const;
  item: WorkingItem | null = null;
  shown: Record<string, string> = {};
  constructor(private readonly isHere: () => (id: string) => boolean) {}
  async read() {
    return this.item;
  }
  check(value: Readonly<Fields>): Fields | null {
    return typeof value.aliases === 'object' && value.aliases !== null
      ? { aliases: value.aliases }
      : null;
  }
  async takeIn(value: Fields, changed: number) {
    this.item = { value, changed };
  }
  readonly search = {
    prepare: async () => {
      const all = (this.item?.value.aliases ?? {}) as Record<string, string>;
      const next = shownOnly(all, this.isHere());
      return () => {
        this.shown = next;
      };
    },
  };
}

let base: string;
let root: string;
let notes: string;
let folderId: string;
let runs: { saver: FolderSaver; clock: FakeClock }[] = [];

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'offlane-step-')));
  root = path.join(base, 'Offlane');
  notes = path.join(base, 'notes');
  folderId = (await makeFolder(root, { writtenBy: '1.0.0' })).id;
});

afterEach(async () => {
  for (const { saver, clock } of runs) {
    const stopping = saver.stop();
    clock.advance(QUIT_SAVE_MS);
    await stopping;
  }
  runs = [];
  await rm(base, { recursive: true, force: true });
});

/** The disk's work, counting each item's file read. */
function counting(writer: FolderWriter) {
  const counts = { loads: 0, paths: [] as string[] };
  return {
    counts,
    writer: {
      ...writer,
      async load(relative, sealing) {
        if (
          !relative.endsWith('/folder.json') &&
          !relative.endsWith('/contents.json')
        ) {
          counts.loads += 1;
          counts.paths.push(relative);
        }
        return writer.load(relative, sealing);
      },
    } satisfies FolderWriter,
  };
}

/** One run of the core: its own clock, owner, catalogue and lists. */
function run(
  stores: { links: Store; schemes?: Store },
  more: {
    aliases?: boolean;
    wrap?: (writer: FolderWriter) => FolderWriter;
  } = {},
) {
  const clock = new FakeClock();
  const catalogue = new FolderCatalogue(notes);
  const ops = folderOps(root);
  const { writer, counts } = counting(more.wrap ? more.wrap(ops) : ops);
  const saver = new FolderSaver({
    root,
    notes,
    writer,
    macId: async () => MAC,
    macKey: { read: async () => null },
    sealer,
    clock,
    inStep: catalogue,
  });
  runs.push({ saver, clock });
  const inStep = new FolderInStep({ saver, catalogue, notes });
  const links = new Things('quicklink', stores.links);
  inStep.join(links);
  const schemes = stores.schemes ? new Things('scheme', stores.schemes) : null;
  if (schemes) inStep.join(schemes);
  let aliases: Aliases | null = null;
  if (more.aliases) {
    aliases = new Aliases(() => (id) => inStep.listed('quicklink', id));
    inStep.join(aliases);
  }
  return { clock, saver, inStep, links, schemes, aliases, counts };
}

const fileOf = (id: string) =>
  path.join(root, ...filePath('quicklink', id)!.split('/'));

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

/** A quicklink's file, as a folder from elsewhere would have it. */
async function plant(id: string, title: string) {
  await mkdir(path.dirname(fileOf(id)), { recursive: true });
  const fields = {
    kind: 'quicklink',
    id,
    format: 1,
    needs: 1,
    changed: 5,
    value: { title },
  };
  await writeFile(fileOf(id), `${JSON.stringify(fields, null, 2)}\n`);
}

const titleIn = async (id: string) =>
  ((JSON.parse(await readFile(fileOf(id), 'utf8')) as Fields).value as Fields)
    .title;

/** Waits, in real time, until `done` holds. */
async function until(done: () => boolean) {
  for (let wait = 0; wait < 400 && !done(); wait += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Lets the owner write what waits, and settles. */
async function settle(each: ReturnType<typeof run>) {
  await each.inStep.idle();
  each.clock.advance(60_000);
  await each.saver.idle();
  await each.inStep.idle();
}

/** The working copy, the folder and the lists hold the same things. */
async function agree(each: ReturnType<typeof run>, store: Store) {
  const working = [...store.items.keys()].sort();
  const listed = [...each.links.search.ids()].sort();
  const inFolder = (await folderOps(root).list('quicklink')).ids.sort();
  assert.deepEqual(listed, working, 'the lists hold the working copy');
  assert.deepEqual(inFolder, working, 'the folder holds the working copy');
  for (const id of working) {
    assert.equal(
      await titleIn(id),
      store.items.get(id)!.value.title,
      `${id} is the same in the folder`,
    );
    assert.equal(
      each.links.search.shown.get(id),
      store.items.get(id)!.value.title,
    );
  }
}

describe('a change', () => {
  test('is in its list at once, and in the folder a moment later', async () => {
    const store = new Store();
    const first = run({ links: store });
    await first.inStep.start();
    store.put('ab12', 'Docs');
    await first.inStep.changed('quicklink', 'ab12');
    assert.deepEqual(first.links.search.find('Docs'), ['Docs']);
    assert.equal(await exists(fileOf('ab12')), false);
    await settle(first);
    assert.equal(await titleIn('ab12'), 'Docs');
  });

  test('stopped before its list or its file: the next start agrees', async () => {
    for (const stopAt of ['working copy', 'list'] as const) {
      const store = new Store();
      store.put('ab12', 'Old');
      const first = run({ links: store });
      await first.inStep.start();
      await settle(first);
      store.put('ab12', 'New');
      if (stopAt === 'list') await first.inStep.changed('quicklink', 'ab12');
      // Left here: nothing more of the first run happens.
      const second = run({ links: store });
      await second.inStep.start();
      await settle(second);
      await agree(second, store);
      assert.equal(await titleIn('ab12'), 'New', stopAt);
      await rm(fileOf('ab12'));
      await rm(path.join(notes, CATALOGUE_FILE), { force: true });
    }
  });
});

describe('a deletion', () => {
  test('is noted on this Mac before it is taken out of anything', async () => {
    const store = new Store();
    store.put('ab12', 'Docs');
    const first = run({ links: store });
    await first.inStep.start();
    await settle(first);
    store.removing = 'hang';
    first.inStep.deleted('quicklink', 'ab12').catch(() => {});
    await until(() => !first.links.search.ids().has('ab12'));
    const note = JSON.parse(
      await readFile(path.join(notes, REMOVING_FILE), 'utf8'),
    ) as { items: Record<string, string[]> };
    assert.deepEqual(note.items, { quicklink: ['ab12'] });
    // Out of the list before the working copy.
    assert.equal(first.links.search.ids().has('ab12'), false);
    assert.ok(store.items.has('ab12'));
  });

  test('stopped between every two steps: the next start finishes it', async () => {
    const points = [
      'noted',
      'out of the working copy',
      'noted by the owner',
      'file deleted',
    ] as const;
    for (const point of points) {
      const store = new Store();
      store.put('ab12', 'Docs');
      store.put('cd34', 'Kept');
      const first = run({ links: store });
      await first.inStep.start();
      await settle(first);
      if (point === 'noted') store.removing = 'hang';
      if (point === 'out of the working copy') store.removing = 'after';
      const deleting = first.inStep.deleted('quicklink', 'ab12');
      deleting.catch(() => {});
      if (point === 'noted by the owner' || point === 'file deleted') {
        await deleting;
      } else {
        await until(() => !first.links.search.ids().has('ab12'));
      }
      if (point === 'file deleted') await settle(first);
      assert.equal(first.links.search.ids().has('ab12'), false, point);
      store.removing = 'ok';

      const second = run({ links: store });
      await second.inStep.start();
      await settle(second);
      assert.equal(store.items.has('ab12'), false, point);
      assert.equal(await exists(fileOf('ab12')), false, point);
      await agree(second, store);
      assert.equal(await exists(path.join(notes, REMOVING_FILE)), false);
      assert.equal(await exists(path.join(notes, DELETIONS_FILE)), false);
      await rm(root, { recursive: true, force: true });
      await rm(notes, { recursive: true, force: true });
      folderId = (await makeFolder(root, { writtenBy: '1.0.0' })).id;
    }
  });

  test('one the working copy refuses is kept noted, and done later', async () => {
    const store = new Store();
    store.put('ab12', 'Docs');
    const first = run({ links: store });
    await first.inStep.start();
    await settle(first);
    store.removing = 'fail';
    await assert.rejects(first.inStep.deleted('quicklink', 'ab12'));
    assert.ok(await exists(path.join(notes, REMOVING_FILE)));
    store.removing = 'ok';
    const report = await first.inStep.check();
    await settle(first);
    assert.equal(report.state, 'ready');
    assert.equal(store.items.has('ab12'), false);
    assert.equal(await exists(fileOf('ab12')), false);
    await agree(first, store);
  });

  test('a deletion under way is never taken back in', async () => {
    const store = new Store();
    store.put('ab12', 'Docs');
    const first = run({ links: store });
    await first.inStep.start();
    await settle(first);
    store.removing = 'after';
    first.inStep.deleted('quicklink', 'ab12').catch(() => {});
    await until(() => !store.items.has('ab12'));
    // The owner compares while the item is gone from the working copy and
    // not yet noted by it: its file is still there, and is left.
    await first.saver.start();
    assert.equal(store.items.has('ab12'), false);
    assert.equal(first.links.search.ids().has('ab12'), false);
  });

  test('one made before the start has read the last note keeps that note', async () => {
    const store = new Store();
    store.put('ab12', 'Docs');
    store.put('cd34', 'Notes');
    const first = run({ links: store });
    await first.inStep.start();
    await settle(first);
    // Stopped once the deletion of ab12 is noted, before anything else.
    store.removing = 'hang';
    first.inStep.deleted('quicklink', 'ab12').catch(() => {});
    await until(() => !first.links.search.ids().has('ab12'));
    store.removing = 'ok';

    // The launcher shows before the next start reads anything, and the
    // person deletes another item meanwhile.
    const second = run({ links: store });
    await second.inStep.deleted('quicklink', 'cd34');
    await second.inStep.start();
    await settle(second);
    assert.equal(store.items.has('ab12'), false);
    assert.equal(await exists(fileOf('ab12')), false);
    await agree(second, store);
  });
});

describe('taking in a folder', () => {
  test('the lists are swapped once, at the end', async () => {
    for (let at = 0; at < 20; at += 1) await plant(`ab${at}`, `Link ${at}`);
    const store = new Store();
    const first = run({ links: store });
    await first.inStep.start();
    await settle(first);
    assert.equal(store.items.size, 20);
    // Once as the lists were made at start, empty, and once after.
    assert.equal(first.links.search.swaps, 2);
    await agree(first, store);
  });

  test('search answers from the lists as they were while it is taken in', async () => {
    for (let at = 0; at < 5; at += 1) await plant(`ab${at}`, `Link ${at}`);
    const store = new Store();
    store.put('zz99', 'Mine');
    let open = () => {};
    store.takeInGate = new Promise((resolve) => {
      open = resolve;
    });
    const first = run({ links: store });
    const starting = first.inStep.start();
    for (let wait = 0; wait < 100 && store.takeInCalls === 0; wait += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // Under way: what was there is found, and nothing half taken in.
    assert.deepEqual(first.links.search.find('Mine'), ['Mine']);
    assert.deepEqual(first.links.search.find('Link'), []);
    store.put('yy88', 'Made meanwhile');
    await first.inStep.changed('quicklink', 'yy88');
    assert.deepEqual(first.links.search.find('Made'), ['Made meanwhile']);
    open();
    await starting;
    assert.equal(first.links.search.find('Link').length, 5);
    await settle(first);
    await agree(first, store);
  });

  test('stopped part-way or before the swap: the next start agrees', async () => {
    for (const stopAt of ['part-way', 'before the swap'] as const) {
      for (let at = 0; at < 10; at += 1) await plant(`ab${at}`, `Link ${at}`);
      const store = new Store();
      const first = run({ links: store });
      if (stopAt === 'part-way') store.takeInLeft = 4;
      // The lists made at start are put in place; the swap after never is.
      if (stopAt === 'before the swap') first.links.search.hangOnSwap = true;
      first.inStep.start().catch(() => {});
      for (let wait = 0; wait < 200; wait += 1) {
        const done = stopAt === 'part-way' ? 4 : 10;
        if (store.items.size >= done) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
      store.takeInLeft = Infinity;

      const second = run({ links: store });
      await second.inStep.start();
      await settle(second);
      assert.equal(store.items.size, 10, stopAt);
      await agree(second, store);
      await rm(root, { recursive: true, force: true });
      await rm(notes, { recursive: true, force: true });
      folderId = (await makeFolder(root, { writtenBy: '1.0.0' })).id;
    }
  });
});

describe('the catalogue', () => {
  test('a start with nothing changed opens no item’s file', async () => {
    const store = new Store();
    for (let at = 0; at < 30; at += 1) store.put(`ab${at}`, `Link ${at}`);
    const first = run({ links: store });
    await first.inStep.start();
    await settle(first);
    assert.ok(first.counts.loads >= 30);
    const second = run({ links: store });
    await second.inStep.start();
    await settle(second);
    assert.equal(second.counts.loads, 0);
    await agree(second, store);
  });

  test('a kind whose count differs is compared, after a crash say', async () => {
    const store = new Store();
    store.put('ab12', 'Old');
    store.put('cd34', 'Same');
    const first = run({ links: store });
    await first.inStep.start();
    await settle(first);
    store.put('ab12', 'New');
    const second = run({ links: store });
    await second.inStep.start();
    assert.equal(await titleIn('ab12'), 'New');
    assert.ok(second.counts.loads > 0);
  });

  test('a deletion the working copy didn’t count is still made', async () => {
    const store = new Store();
    store.put('ab12', 'Docs');
    store.put('cd34', 'Kept');
    const first = run({ links: store });
    await first.inStep.start();
    await settle(first);
    // A working copy that didn't count its deletion: the items it holds
    // are no longer those the catalogue holds, so it is compared.
    await first.inStep.deleted('quicklink', 'ab12');
    store.count -= 1;
    const second = run({ links: store });
    await second.inStep.start();
    assert.equal(await exists(fileOf('ab12')), false);
    await agree(second, store);
  });

  test('a file gone from the folder is written again', async () => {
    const store = new Store();
    store.put('ab12', 'Docs');
    const first = run({ links: store });
    await first.inStep.start();
    await settle(first);
    await rm(fileOf('ab12'));
    const second = run({ links: store });
    await second.inStep.start();
    assert.equal(await titleIn('ab12'), 'Docs');
  });

  test('thrown away: everything is compared once, and it is made again', async () => {
    const store = new Store();
    for (let at = 0; at < 10; at += 1) store.put(`ab${at}`, `Link ${at}`);
    const first = run({ links: store });
    await first.inStep.start();
    await settle(first);
    await rm(path.join(notes, CATALOGUE_FILE));
    const second = run({ links: store });
    await second.inStep.start();
    assert.ok(second.counts.loads >= 10);
    assert.ok(await exists(path.join(notes, CATALOGUE_FILE)));
    const third = run({ links: store });
    await third.inStep.start();
    assert.equal(third.counts.loads, 0);
  });

  test('a damaged or forged catalogue is as none', async () => {
    const store = new Store();
    store.put('ab12', 'Docs');
    const first = run({ links: store });
    await first.inStep.start();
    await settle(first);
    for (const text of [
      '{"v":1,',
      JSON.stringify({ v: 1, folder: 'another', kinds: {} }),
      JSON.stringify({
        v: 1,
        folder: folderId,
        kinds: { quicklink: { count: 1, ids: 'not a digest' } },
      }),
    ]) {
      await writeFile(path.join(notes, CATALOGUE_FILE), text);
      await rm(fileOf('ab12'));
      // Written again, so the folder was compared.
      const next = run({ links: store });
      await next.inStep.start();
      assert.equal(await titleIn('ab12'), 'Docs', text);
    }
  });

  test('of another folder, it passes nothing by', async () => {
    const store = new Store();
    store.put('ab12', 'Docs');
    const first = run({ links: store });
    await first.inStep.start();
    await settle(first);
    const catalogue = JSON.parse(
      await readFile(path.join(notes, CATALOGUE_FILE), 'utf8'),
    ) as Fields;
    assert.equal(catalogue.folder, folderId);
    await writeFile(
      path.join(notes, CATALOGUE_FILE),
      JSON.stringify({
        ...catalogue,
        folder: '00000000-0000-4000-8000-000000000000',
      }),
    );
    const second = run({ links: store });
    await second.inStep.start();
    assert.ok(second.counts.loads > 0);
  });
});

describe('Check Folder', () => {
  test('puts right the folder and the lists, and says what it found', async () => {
    const store = new Store();
    store.put('ab12', 'Docs');
    store.put('cd34', 'Mail');
    const first = run({ links: store });
    await first.inStep.start();
    await settle(first);
    // A file changed by hand: a start passes the unchanged kind by.
    await plant('ab12', 'Changed by hand');
    const second = run({ links: store });
    await second.inStep.start();
    assert.equal(second.counts.loads, 0);
    assert.equal(await titleIn('ab12'), 'Changed by hand');
    // One from elsewhere, and a list gone astray.
    await plant('ef56', 'From elsewhere');
    first.links.search.drop('cd34');
    first.links.search.shown.set('zz99', 'Stray');

    const report = await first.inStep.check();
    await settle(first);
    assert.deepEqual(report, {
      state: 'ready',
      takenIn: 1,
      // Missing one, and holding one too many: the one taken in was put
      // in its list with it.
      listsPutRight: 2,
      newer: 0,
      damaged: 0,
    });
    assert.equal(await titleIn('ab12'), 'Docs');
    assert.equal(store.items.get('ef56')?.value.title, 'From elsewhere');
    await agree(first, store);
  });

  test('a file that needs a newer Offlane is counted and not listed', async () => {
    const store = new Store();
    const fields = {
      kind: 'quicklink',
      id: 'ab12',
      format: 9,
      needs: 9,
      changed: 5,
      value: { title: 'Later' },
    };
    await mkdir(path.dirname(fileOf('ab12')), { recursive: true });
    await writeFile(fileOf('ab12'), JSON.stringify(fields));
    const first = run({ links: store });
    const report = await first.inStep.check();
    assert.equal(report.newer, 1);
    assert.equal(first.links.search.ids().has('ab12'), false);
    // Its kind is left out of the catalogue, so it is compared again.
    const catalogue = JSON.parse(
      await readFile(path.join(notes, CATALOGUE_FILE), 'utf8'),
    ) as { kinds: Record<string, unknown> };
    assert.deepEqual(catalogue.kinds, {});
  });
});

describe('aliases', () => {
  test('one whose thing isn’t here is kept, and not shown', async () => {
    const store = new Store();
    store.put('ab12', 'Docs');
    const first = run({ links: store }, { aliases: true });
    first.aliases!.item = {
      value: { aliases: { ab12: 'd', zz99: 'z' } },
      changed: 1,
    };
    await first.inStep.start();
    await first.inStep.fileChanged('shortcuts');
    await settle(first);
    assert.deepEqual(first.aliases!.shown, { ab12: 'd' });
    const file = JSON.parse(
      await readFile(path.join(root, 'support', 'shortcuts.json'), 'utf8'),
    ) as Fields;
    assert.deepEqual((file.value as Fields).aliases, { ab12: 'd', zz99: 'z' });

    // Its thing arrives from the folder: shown, in the same swap.
    await plant('zz99', 'Zed');
    const second = run({ links: store }, { aliases: true });
    second.aliases!.item = first.aliases!.item;
    await second.inStep.start();
    await settle(second);
    assert.deepEqual(second.aliases!.shown, { ab12: 'd', zz99: 'z' });
  });
});

/** Where an item's file is, relative to the Offlane folder. */
const relativeOf = (kind: Kind, id: string) => filePath(kind, id)!;

describe('the owner, with and without its hook', () => {
  /** Two kinds whose files are written, then an owner made as asked. */
  async function twoKinds(hook?: (kind: Kind) => boolean) {
    const links = new Store();
    links.put('ab12', 'Docs');
    links.put('cd34', 'Mail');
    const schemes = new Store();
    schemes.put('ef56', 'Dusk');
    const first = run({ links, schemes });
    await first.inStep.start();
    await settle(first);
    const asked: Kind[] = [];
    const clock = new FakeClock();
    const { writer, counts } = counting(folderOps(root));
    const saver = new FolderSaver({
      root,
      notes,
      writer,
      macId: async () => MAC,
      macKey: { read: async () => null },
      sealer,
      clock,
      inStep: hook && {
        passBy: (kind, _folder, sides) => {
          asked.push(kind);
          // What it is given is a copy: changing it changes nothing.
          (sides.working as Set<string>).clear();
          (sides.support as string[]).length = 0;
          return hook(kind);
        },
      },
    });
    runs.push({ saver, clock });
    saver.join(new Things('quicklink', links));
    saver.join(new Things('scheme', schemes));
    return { saver, counts, asked };
  }

  test('without it, every kind is compared as before', async () => {
    const { saver, counts } = await twoKinds();
    await rm(fileOf('ab12'));
    await saver.start();
    assert.deepEqual(counts.paths.sort(), [
      relativeOf('quicklink', 'ab12'),
      relativeOf('quicklink', 'cd34'),
      relativeOf('scheme', 'ef56'),
    ]);
    assert.equal(await titleIn('ab12'), 'Docs');
  });

  test('with it, only the kinds it vouches for are passed by', async () => {
    const { saver, counts, asked } = await twoKinds(
      (kind) => kind === 'quicklink',
    );
    await saver.start();
    assert.deepEqual(asked, ['quicklink', 'scheme']);
    assert.deepEqual(counts.paths, [relativeOf('scheme', 'ef56')]);
    assert.equal(saver.status().state, 'ready');
  });

  test('one that throws passes nothing by', async () => {
    const { saver, counts } = await twoKinds(() => {
      throw new Error('Broken.');
    });
    await saver.start();
    assert.equal(counts.loads, 3);
  });
});

describe('a kind holding a file this Offlane can’t use', () => {
  test('is left out of the catalogue, and only it is compared next time', async () => {
    const links = new Store();
    links.put('ab12', 'Docs');
    const schemes = new Store();
    schemes.put('ef56', 'Dusk');
    const later = relativeOf('scheme', 'gh78');
    await mkdir(path.dirname(path.join(root, later)), { recursive: true });
    await writeFile(
      path.join(root, later),
      JSON.stringify({
        kind: 'scheme',
        id: 'gh78',
        format: 9,
        needs: 9,
        changed: 5,
        value: { title: 'Later' },
      }),
    );
    const first = run({ links, schemes });
    await first.inStep.start();
    await settle(first);
    const status = first.saver.status();
    assert.equal(status.newer, 1);
    assert.deepEqual(status.newerIn, ['scheme']);
    assert.deepEqual(status.damagedIn, []);
    const catalogue = JSON.parse(
      await readFile(path.join(notes, CATALOGUE_FILE), 'utf8'),
    ) as { kinds: Record<string, unknown> };
    assert.deepEqual(Object.keys(catalogue.kinds), ['quicklink']);

    const second = run({ links, schemes });
    await second.inStep.start();
    assert.deepEqual(second.counts.paths.sort(), [
      relativeOf('scheme', 'ef56'),
      later,
    ]);
    // Counted again, as it was compared.
    assert.equal(second.saver.status().newer, 1);
    assert.equal(second.schemes!.search.ids().has('gh78'), false);
  });
});

describe('a comparison stopped part-way', () => {
  test('notes no kind it listed and didn’t compare', async () => {
    const links = new Store();
    links.put('ab12', 'Old');
    const schemes = new Store();
    schemes.put('ef56', 'Dusk');
    const first = run({ links, schemes });
    await first.inStep.start();
    await settle(first);
    // Changed, and stopped before its file was written.
    links.put('ab12', 'New');
    // The next start lists the quicklinks, then can't list the schemes, so
    // the comparison stops before the quicklinks are compared.
    const second = run(
      { links, schemes },
      {
        wrap: (writer) => ({
          ...writer,
          async list(kind) {
            if (kind === 'scheme') throw new FolderError('failed');
            return writer.list(kind);
          },
        }),
      },
    );
    await second.inStep.start();
    await settle(second);
    assert.equal(second.saver.status().state, 'ready');
    const third = run({ links, schemes });
    await third.inStep.start();
    await settle(third);
    assert.equal(await titleIn('ab12'), 'New');
  });
});

describe('joining', () => {
  test('things first, then aliases and pins, then ranking', () => {
    const store = new Store();
    const each = run({ links: store }, { aliases: true });
    assert.throws(() => each.inStep.join(new Things('scheme', new Store())));
    const ranking = {
      file: 'learnt' as const,
      read: async () => null,
      check: () => null,
      takeIn: async () => {},
    };
    each.inStep.join(ranking);
    const settings = { ...ranking, file: 'settings' as const };
    assert.throws(() => each.inStep.join(settings));
  });
});

describe('many items', () => {
  test('10,000 are taken in at one swap, then a start opens none', async () => {
    const source = new Store();
    for (let at = 0; at < 10_000; at += 1) {
      source.put(`q${at.toString(36).padStart(4, '0')}`, `Link ${at}`);
    }
    const first = run({ links: source });
    await first.inStep.start();
    await settle(first);
    // A Mac with nothing of its own takes them all in.
    await rm(notes, { recursive: true, force: true });
    const store = new Store();
    const second = run({ links: store });
    await second.inStep.start();
    await settle(second);
    assert.equal(store.items.size, 10_000);
    assert.equal(second.links.search.swaps, 2);
    assert.equal(second.links.search.find('Link 9999').length, 1);
    const third = run({ links: store });
    await third.inStep.start();
    assert.equal(third.counts.loads, 0);
    assert.equal(third.links.search.ids().size, 10_000);
  });
});
