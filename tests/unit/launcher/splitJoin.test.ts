// SPDX-License-Identifier: GPL-3.0-or-later
// Split and Join: a file split into parts and joined again gives back the
// same bytes; nothing is ever written over a file that is there; and a
// split or a join that fails, or is stopped, leaves nothing behind. Run on
// real temporary files made here.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
  isFirstPart,
  joinPlan,
  partName,
  partOf,
  partsOf,
  roomFor,
  SPARE_BYTES,
  splitPlan,
} from '../../../shared/system/splitFiles';
import { joinFiles, splitFile } from '../../../src/system/splitFiles';
import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { LauncherItem } from '../../../shared/launcher/types';
import type { ViewPatch } from '../../../shared/launcher/views';
import { SplitJoin } from '../../../src/launcher/features/splitJoin';
import { CARDS } from '../../../src/launcher/system/cards';
import type { PhraseRun } from '../../../src/launcher/system/phrases';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { ReadList } from '../../../src/launcher/system/readList';
import { splitJoinFeature } from '../../../src/launcher/system/splitJoin';
import { Views } from '../../../src/launcher/views';

describe('the parts', () => {
  test('named beside the file, and read back', () => {
    assert.equal(partName('film.mov', 1), 'film.mov.part001');
    assert.equal(partName('film.mov', 1200), 'film.mov.part1200');
    assert.deepEqual(partOf('film.mov.part012'), { of: 'film.mov', place: 12 });
    assert.equal(partOf('film.mov.part000'), null);
    assert.equal(partOf('film.mov.part1'), null);
    assert.ok(isFirstPart('a.zip.part001'));
    assert.ok(!isFirstPart('a.zip.part002'));
    assert.equal(partsOf(250_000_001, 25_000_000), 11);
  });

  test('a split is planned only where it helps, and over nothing', () => {
    assert.deepEqual(splitPlan('a.bin', 60, 25, new Set()), {
      kind: 'ok',
      parts: 3,
      names: ['a.bin.part001', 'a.bin.part002', 'a.bin.part003'],
    });
    assert.deepEqual(splitPlan('a.bin', 25, 25, new Set()), { kind: 'small' });
    assert.deepEqual(splitPlan('a.bin', 60, 25, new Set(['a.bin.part002'])), {
      kind: 'taken',
      name: 'a.bin.part002',
    });
    assert.deepEqual(splitPlan('a.bin', 10 ** 9, 10, new Set()), {
      kind: 'too-many',
    });
    assert.ok(roomFor(100, 100 + SPARE_BYTES));
    assert.ok(!roomFor(100, 99 + SPARE_BYTES));
  });

  test('a join needs every part, and nothing by the file’s name', () => {
    const there = ['a.bin.part002', 'a.bin.part001', 'b.bin.part001', 'x'];
    assert.deepEqual(joinPlan('a.bin.part001', there), {
      kind: 'ok',
      target: 'a.bin',
      parts: ['a.bin.part001', 'a.bin.part002'],
    });
    assert.deepEqual(
      joinPlan('a.bin.part001', ['a.bin.part001', 'a.bin.part003']),
      { kind: 'missing', target: 'a.bin', place: 2 },
    );
    assert.deepEqual(joinPlan('a.bin.part001', [...there, 'a.bin']), {
      kind: 'taken',
      target: 'a.bin',
    });
    assert.equal(joinPlan('a.bin.part002', there), null);
  });
});

describe('on the disk', () => {
  let folder = '';
  before(async () => {
    folder = realpathSync(await mkdtemp(path.join(tmpdir(), 'split-')));
  });
  after(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  test('split and joined again, the same bytes', async () => {
    const file = path.join(folder, 'data.bin');
    const bytes = randomBytes(250_123);
    await writeFile(file, bytes);
    const parts = await splitFile(
      file,
      bytes.length,
      100_000,
      new AbortController().signal,
    );
    assert.deepEqual(
      parts.map((part) => path.basename(part)),
      ['data.bin.part001', 'data.bin.part002', 'data.bin.part003'],
    );
    assert.equal((await readFile(parts[0])).length, 100_000);
    assert.equal((await readFile(parts[2])).length, 50_123);
    const target = path.join(folder, 'joined.bin');
    await joinFiles(parts, target, new AbortController().signal);
    assert.ok((await readFile(target)).equals(bytes));
    await rm(target);
    await rm(file);
    await Promise.all(parts.map((part) => rm(part)));
  });

  test('never over a file that is there, and nothing of its own left', async () => {
    const file = path.join(folder, 'kept.bin');
    await writeFile(file, randomBytes(30_000));
    const theirs = path.join(folder, 'kept.bin.part002');
    await writeFile(theirs, 'someone else’s');
    await assert.rejects(
      splitFile(file, 30_000, 10_000, new AbortController().signal),
      { code: 'EEXIST' },
    );
    assert.equal(await readFile(theirs, 'utf8'), 'someone else’s');
    assert.deepEqual((await readdir(folder)).sort(), [
      'kept.bin',
      'kept.bin.part002',
    ]);

    const target = path.join(folder, 'kept.bin.part002');
    await assert.rejects(
      joinFiles([file], target, new AbortController().signal),
      { code: 'EEXIST' },
    );
    assert.equal(await readFile(theirs, 'utf8'), 'someone else’s');
    await rm(theirs);
    await rm(file);
  });

  test('a part that can’t be read, or a stop, leaves nothing half-made', async () => {
    const first = path.join(folder, 'one.part');
    await writeFile(first, randomBytes(1000));
    const target = path.join(folder, 'whole.bin');
    await assert.rejects(
      joinFiles(
        [first, path.join(folder, 'missing.part')],
        target,
        new AbortController().signal,
      ),
      { code: 'ENOENT' },
    );
    assert.deepEqual(await readdir(folder), ['one.part']);

    const stop = new AbortController();
    stop.abort();
    await assert.rejects(splitFile(first, 1000, 100, stop.signal));
    await assert.rejects(joinFiles([first], target, stop.signal));
    assert.deepEqual(await readdir(folder), ['one.part']);

    // Stopped part way through: what was made goes.
    const big = path.join(folder, 'big.bin');
    await writeFile(big, randomBytes(4_000_000));
    const midway = new AbortController();
    const splitting = splitFile(big, 4_000_000, 100_000, midway.signal);
    setImmediate(() => midway.abort());
    await assert.rejects(splitting);
    assert.deepEqual((await readdir(folder)).sort(), ['big.bin', 'one.part']);
    await rm(big);
    await rm(first);
  });
});

/** A list over a made-up folder: nothing is read or written. */
function setUp(
  names: string[],
  sizes: Record<string, number>,
  free = 10 ** 12,
) {
  const patches: ViewPatch[] = [];
  const list = new ReadList({
    views: new Views((patch) => patches.push(patch)),
    byHand: 'Only from the launcher',
  });
  const work: unknown[] = [];
  const signals: AbortSignal[] = [];
  let finish: () => void = () => {};
  const tool = new SplitJoin({
    stat: async (file) => ({ size: sizes[file] ?? 0, file: true }),
    names: async () => names,
    free: async () => free,
    split: async (file, size, bytes, signal) => {
      work.push(['split', file, size, bytes]);
      signals.push(signal);
      await new Promise<void>((done) => {
        finish = done;
      });
      return ['/f/a.bin.part001', '/f/a.bin.part002', '/f/a.bin.part003'];
    },
    join: async (parts, target, signal) => {
      work.push(['join', parts, target]);
      signals.push(signal);
    },
    reveal: () => ({ kind: 'done', hide: true }),
    list,
  });
  const rows = async () => {
    await list.settled();
    const patch = patches.at(-1);
    assert.ok(patch?.op === 'set-items');
    return patch.payload.flatMap(({ items }) => items);
  };
  const press = (row: LauncherItem, from: 'panel' | 'ai' = 'panel') =>
    list.run({ itemId: row.id, action: row.actions[0] } as ProcessRun, from);
  return { tool, rows, press, work, signals, finish: () => finish() };
}

describe('the list', () => {
  const SIZE = 60_000_000;

  test('the sizes that help, asked twice, only from the panel', async () => {
    const one = setUp(['a.bin'], { '/f/a.bin': SIZE });
    one.tool.openSplit('/f/a.bin');
    const rows = await one.rows();
    assert.deepEqual(
      rows.map(({ title, subtitle, dimmed }) => [title, subtitle ?? dimmed]),
      [
        ['In Parts of 25 MB', '3 parts, beside it'],
        ['In Parts of 100 MB', 'It’s no bigger than that'],
        ['In Parts of 1 GB', 'It’s no bigger than that'],
      ],
    );
    for (let twice = 0; twice < 2; twice++) await one.press(rows[0], 'ai');
    assert.deepEqual(one.work, []);
    const asked = await one.press(rows[0]);
    assert.equal(
      asked.kind === 'done' && asked.toast,
      'Press ↵ again to split a.bin into 3 parts',
    );
    const started = await one.press(rows[0]);
    assert.equal(
      started.kind === 'done' && started.toast,
      'Splitting a.bin into 3 parts…',
    );
    assert.deepEqual(one.work, [['split', '/f/a.bin', SIZE, 25_000_000]]);
    assert.equal((await one.rows())[0].title, 'Splitting a.bin into 3 parts…');
    one.finish();
    while (one.tool.busy()) await new Promise((done) => setImmediate(done));
    const [done] = await one.rows();
    assert.equal(done.title, 'Split into 3 parts');
    assert.deepEqual(done.actions, ['reveal']);
  });

  test('never without room, nor over parts that are there', async () => {
    const full = setUp(['a.bin'], { '/f/a.bin': SIZE }, SIZE);
    full.tool.openSplit('/f/a.bin');
    const [row] = await full.rows();
    await full.press(row);
    const said = await full.press(row);
    assert.equal(
      said.kind === 'done' && said.toast,
      'There isn’t room on the disk for the parts',
    );
    assert.deepEqual(full.work, []);

    const taken = setUp(['a.bin', 'a.bin.part003'], { '/f/a.bin': SIZE });
    taken.tool.openSplit('/f/a.bin');
    const [first] = await taken.rows();
    assert.equal(first.dimmed, 'a.bin.part003 is there already');
    assert.deepEqual(first.actions, []);
  });

  test('hiding the panel stops what runs', async () => {
    const one = setUp(['a.bin'], { '/f/a.bin': SIZE });
    one.tool.openSplit('/f/a.bin');
    const [row] = await one.rows();
    await one.press(row);
    await one.press(row);
    assert.ok(one.tool.busy());
    one.tool.clear();
    assert.ok(one.signals[0].aborted);
    assert.ok(!one.tool.busy());
  });

  test('a join only with every part, into a name nothing has', async () => {
    const missing = setUp(['a.bin.part001', 'a.bin.part003'], {});
    missing.tool.openJoin('/f/a.bin.part001');
    const [gap] = await missing.rows();
    assert.equal(gap.dimmed, 'Part 002 is missing');

    const one = setUp(['a.bin.part002', 'a.bin.part001'], {
      '/f/a.bin.part001': 100,
      '/f/a.bin.part002': 50,
    });
    one.tool.openJoin('/f/a.bin.part001');
    const [row] = await one.rows();
    assert.equal(row.title, 'Join into a.bin');
    await one.press(row);
    await one.press(row);
    assert.deepEqual(one.work, [
      ['join', ['/f/a.bin.part001', '/f/a.bin.part002'], '/f/a.bin'],
    ]);
  });
});

describe('the rows', () => {
  test('split for a large file held, join for a first part, and one to choose', async () => {
    const opened: string[] = [];
    const feature = splitJoinFeature({
      held: () => ['/f/big.mov', '/f/small.txt', '/f/a.bin.part001', '/f'],
      sizeOf: (file) =>
        ({ '/f/big.mov': 2e9, '/f/small.txt': 10, '/f/a.bin.part001': 5 })[
          file
        ] ?? null,
      choose: async () => '/f/big.mov',
      openSplit: (file) => {
        opened.push(`split ${file}`);
        return { kind: 'done', hide: false };
      },
      openJoin: (file) => {
        opened.push(`join ${file}`);
        return { kind: 'done', hide: false };
      },
    });
    const match = readPhrase(CARDS, 'split file');
    assert.ok(match);
    const rows = feature.rows(match);
    assert.deepEqual(
      rows.map(({ title }) => title),
      ['Split big.mov…', 'Join into a.bin…', 'Split or Join a File…'],
    );
    for (const row of rows) {
      await feature.run({ action: 'run' } as PhraseRun, match, row);
    }
    assert.deepEqual(opened, [
      'split /f/big.mov',
      'join /f/a.bin.part001',
      'split /f/big.mov',
    ]);
    assert.equal(readPhrase(CARDS, 'join parts')?.card, 'split-join');
  });
});
