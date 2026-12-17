// SPDX-License-Identifier: GPL-3.0-or-later
// One kind saved in two forms for a while: written in both, the old one
// marked; a change an older Offlane made to the old one taken in; fields
// it added kept; deleted together; and, after the last release named, the
// old one left alone. There is no such pair yet, so made-up ones stand in,
// with quicklinks as the new form and schemes as the old. The folder is a
// real temporary one, and the clock and the Keychain are faked.
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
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
import {
  activePair,
  type FormPair,
  olderToWrite,
  olderWins,
  PAIR_MARK,
  pairProblems,
  PAIRS,
  readPairMark,
} from '../../../shared/folder/twoForms';
import { readItem, CHAINS } from '../../../shared/folder/forms';
import { makeFolder } from '../../../src/folder/place';
import {
  type FolderKind,
  FolderSaver,
  filePath,
  type WorkingItem,
} from '../../../src/folder/saver';
import { folderOps } from '../../../src/folder/writer';
import type { KeySealer } from '../../../src/launcher/db';
import type { Clock } from '../../../src/launcher/scheduler';

const MAC = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

/** Quicklinks, as a new form of schemes: a title, where the old form
 *  called it a name. */
const PAIR: FormPair = {
  kind: 'quicklink',
  older: 'scheme',
  until: '2.6.0',
  toOlder: (value) => ({ name: value.title }),
  fromOlder: (value) => ({ title: value.name }),
};

describe('which kinds are in two forms', () => {
  test('there are none yet, and the list is sound', () => {
    assert.deepEqual(PAIRS, []);
    assert.deepEqual(pairProblems(PAIRS), []);
    assert.deepEqual(pairProblems([PAIR]), []);
  });

  test('a list that would break a promise is refused', () => {
    const problems = (pair: Partial<FormPair>) =>
      pairProblems([{ ...PAIR, ...pair }]);
    assert.ok(problems({ older: 'quicklink' }).length > 0);
    // What is private is never written readable in the other form.
    assert.equal(problems({ older: 'snippet' }).length, 1);
    assert.equal(problems({ older: 'other' as Kind }).length, 1);
    assert.equal(problems({ until: 'soon' }).length, 1);
    assert.equal(pairProblems([PAIR, { ...PAIR, kind: 'layout' }]).length, 1);
  });

  test('the old form is written up to the last release named, and no later', () => {
    assert.equal(activePair([PAIR], 'quicklink', '2.5.9'), PAIR);
    assert.equal(activePair([PAIR], 'quicklink', '2.6.0'), PAIR);
    assert.equal(activePair([PAIR], 'quicklink', '2.6.1'), null);
    assert.equal(activePair([PAIR], 'scheme', '2.5.0'), null);
  });
});

describe('the old form, as pure functions', () => {
  test('a mark read as untrusted', () => {
    const expected = { kind: 'quicklink' as const, id: 'ab' };
    const mark = { kind: 'quicklink', id: 'ab', changed: 5 };
    assert.deepEqual(readPairMark({ [PAIR_MARK]: mark }, expected), mark);
    for (const bad of [
      {},
      { [PAIR_MARK]: 'x' },
      { [PAIR_MARK]: { ...mark, id: 'cd' } },
      { [PAIR_MARK]: { ...mark, kind: 'layout' } },
      { [PAIR_MARK]: { ...mark, changed: -1 } },
      { [PAIR_MARK]: { ...mark, changed: '5' } },
    ]) {
      assert.equal(readPairMark(bad, expected), null);
    }
  });

  test('taken in only when changed after it was written, and later than here', () => {
    const mark = { kind: 'quicklink' as const, id: 'ab', changed: 10 };
    assert.equal(olderWins({ changed: 10, mark }, { changed: 10 }), false);
    assert.equal(olderWins({ changed: 20, mark }, { changed: 10 }), true);
    assert.equal(olderWins({ changed: 20, mark }, { changed: 30 }), false);
    assert.equal(olderWins({ changed: 20, mark }, null), true);
    // Made by an older Offlane: never marked.
    assert.equal(olderWins({ changed: 1, mark: null }, null), true);
  });

  test('written changing only its own fields, and every other key kept', () => {
    const first = olderToWrite(
      PAIR,
      { id: 'ab', value: { title: 'Sea' }, changed: 5 },
      null,
    );
    assert.deepEqual(first, {
      kind: 'scheme',
      id: 'ab',
      format: 1,
      needs: 1,
      changed: 5,
      value: { name: 'Sea' },
      [PAIR_MARK]: { kind: 'quicklink', id: 'ab', changed: 5 },
    });
    const later = {
      ...first,
      value: { name: 'Sea', tint: 'blue' },
      added: { by: 'an older Offlane' },
    };
    const read = readItem(later, { kind: 'scheme', id: 'ab' }, CHAINS.scheme);
    assert.equal(read.status, 'ok');
    if (read.status !== 'ok') return;
    assert.deepEqual(
      olderToWrite(
        PAIR,
        { id: 'ab', value: { title: 'Ocean' }, changed: 9 },
        read.item,
      ),
      {
        ...later,
        changed: 9,
        value: { name: 'Ocean', tint: 'blue' },
        [PAIR_MARK]: { kind: 'quicklink', id: 'ab', changed: 9 },
      },
    );
  });
});

// ---- Through the folder's owner

class FakeClock implements Clock {
  at = Date.UTC(2027, 2, 2, 9, 0, 0);
  readonly timers = new Set<{ due: number; run: () => void }>();
  now = () => this.at;
  wait = (ms: number, then: () => void) => {
    const timer = { due: this.at + ms, run: then };
    this.timers.add(timer);
    return () => {
      this.timers.delete(timer);
    };
  };
}

const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(`sealed:${text}`, 'utf8'),
  decrypt: async (data) => data.toString('utf8').slice(7),
};

/** Quicklinks, held in memory: a title only. */
class Links implements FolderKind {
  readonly kind = 'quicklink' as const;
  readonly items = new Map<string, WorkingItem>();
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
}

let work: string;
let root: string;
let notes: string;
let folderId: string;
let clock: FakeClock;

beforeEach(async () => {
  work = await realpath(await mkdtemp(path.join(tmpdir(), 'offlane-forms-')));
  root = path.join(work, 'Offlane');
  notes = path.join(work, 'notes');
  await mkdir(notes);
  folderId = (await makeFolder(root, { writtenBy: '2.5.0' })).id;
  clock = new FakeClock();
});

afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

function owner(links: Links, writtenBy = '2.5.0') {
  const saver = new FolderSaver({
    root,
    folderId,
    notes,
    writer: folderOps(root),
    macId: async () => MAC,
    macKey: { read: async () => null },
    sealer,
    writtenBy,
    pairs: [PAIR],
    clock,
  });
  saver.join(links);
  return saver;
}

const fileOf = (kind: Kind, id: string) =>
  path.join(root, filePath(kind, id) as string);
const readJson = async (kind: Kind, id: string) =>
  JSON.parse(await readFile(fileOf(kind, id), 'utf8')) as Fields;
const exists = (kind: Kind, id: string) =>
  readFile(fileOf(kind, id)).then(
    () => true,
    () => false,
  );

describe('a kind in two forms, saved', () => {
  test('both forms are written, the old one marked, and deleted together', async () => {
    const links = new Links();
    links.items.set('ab', { value: { title: 'Sea' }, changed: 5 });
    const saver = owner(links);
    await saver.start();
    assert.deepEqual((await readJson('quicklink', 'ab')).value, {
      title: 'Sea',
    });
    const old = await readJson('scheme', 'ab');
    assert.deepEqual(old.value, { name: 'Sea' });
    assert.deepEqual(old[PAIR_MARK], {
      kind: 'quicklink',
      id: 'ab',
      changed: 5,
    });

    links.items.set('ab', { value: { title: 'Ocean' }, changed: 9 });
    saver.changed('quicklink', 'ab');
    await saver.saveNow();
    assert.deepEqual((await readJson('scheme', 'ab')).value, { name: 'Ocean' });

    links.items.delete('ab');
    await saver.deleted('quicklink', 'ab');
    await saver.saveNow();
    assert.equal(await exists('quicklink', 'ab'), false);
    assert.equal(await exists('scheme', 'ab'), false);
    await saver.stop();
  });

  test('a change an older Offlane made to the old form is taken in, keeping what it added', async () => {
    const links = new Links();
    links.items.set('ab', { value: { title: 'Sea' }, changed: 5 });
    let saver = owner(links);
    await saver.start();
    await saver.stop();

    // An older Offlane renames it, and adds a field of its own.
    const old = await readJson('scheme', 'ab');
    await writeFile(
      fileOf('scheme', 'ab'),
      JSON.stringify({
        ...old,
        changed: 50,
        value: { name: 'Lake', tint: 'green' },
      }),
    );
    saver = owner(links);
    await saver.start();
    assert.deepEqual(links.items.get('ab'), {
      value: { title: 'Lake' },
      changed: 50,
    });
    assert.deepEqual((await readJson('quicklink', 'ab')).value, {
      title: 'Lake',
    });
    const now = await readJson('scheme', 'ab');
    assert.deepEqual(now.value, { name: 'Lake', tint: 'green' });
    assert.deepEqual(now[PAIR_MARK], {
      kind: 'quicklink',
      id: 'ab',
      changed: 50,
    });
    await saver.stop();
  });

  test('one an older Offlane made in the old form only is taken in', async () => {
    const links = new Links();
    await mkdir(path.dirname(fileOf('scheme', 'cd')), { recursive: true });
    await writeFile(
      fileOf('scheme', 'cd'),
      JSON.stringify({
        kind: 'scheme',
        id: 'cd',
        format: 1,
        needs: 1,
        changed: 7,
        value: { name: 'River' },
      }),
    );
    const saver = owner(links);
    await saver.start();
    assert.deepEqual(links.items.get('cd'), {
      value: { title: 'River' },
      changed: 7,
    });
    assert.deepEqual((await readJson('quicklink', 'cd')).value, {
      title: 'River',
    });
    await saver.stop();
  });

  test('a change made here later wins over the old form', async () => {
    const links = new Links();
    links.items.set('ab', { value: { title: 'Sea' }, changed: 5 });
    let saver = owner(links);
    await saver.start();
    await saver.stop();
    const old = await readJson('scheme', 'ab');
    await writeFile(
      fileOf('scheme', 'ab'),
      JSON.stringify({ ...old, changed: 50, value: { name: 'Lake' } }),
    );
    links.items.set('ab', { value: { title: 'Bay' }, changed: 80 });
    saver = owner(links);
    await saver.start();
    assert.deepEqual(links.items.get('ab')?.value, { title: 'Bay' });
    assert.deepEqual((await readJson('scheme', 'ab')).value, { name: 'Bay' });
    await saver.stop();
  });

  test('after the last release named, the old form is left as it is', async () => {
    const links = new Links();
    await mkdir(path.dirname(fileOf('scheme', 'cd')), { recursive: true });
    const older = JSON.stringify({
      kind: 'scheme',
      id: 'cd',
      format: 1,
      needs: 1,
      changed: 7,
      value: { name: 'River' },
    });
    await writeFile(fileOf('scheme', 'cd'), older);
    links.items.set('ab', { value: { title: 'Sea' }, changed: 5 });
    const saver = owner(links, '2.7.0');
    await saver.start();
    assert.equal(links.items.has('cd'), false);
    assert.equal(await exists('scheme', 'ab'), false);
    assert.equal(await readFile(fileOf('scheme', 'cd'), 'utf8'), older);
    await saver.stop();
  });

  test('an old form a later Offlane wrote, or a damaged one, is left whole', async () => {
    const links = new Links();
    links.items.set('ab', { value: { title: 'Sea' }, changed: 5 });
    await mkdir(path.dirname(fileOf('scheme', 'ab')), { recursive: true });
    const later = JSON.stringify({
      kind: 'scheme',
      id: 'ab',
      format: 9,
      needs: 9,
      changed: 99,
      value: { what: 'a later form' },
    });
    await writeFile(fileOf('scheme', 'ab'), later);
    const saver = owner(links);
    await saver.start();
    assert.equal(await readFile(fileOf('scheme', 'ab'), 'utf8'), later);
    assert.deepEqual(links.items.get('ab')?.value, { title: 'Sea' });
    await writeFile(fileOf('scheme', 'ab'), '{"cut short');
    links.items.set('ab', { value: { title: 'Bay' }, changed: 9 });
    saver.changed('quicklink', 'ab');
    await saver.saveNow();
    assert.equal(await readFile(fileOf('scheme', 'ab'), 'utf8'), '{"cut short');
    await saver.stop();
  });
});
