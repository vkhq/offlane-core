// SPDX-License-Identifier: GPL-3.0-or-later
// The speed bench's pure parts: the made-up home it measures over, the same
// for the same seed every time; the figures it gives (median and 95th
// percentile) on known numbers; reading the core's own time from its trace
// line; and the reading of its command line. The bench itself runs on a
// Mac, by its workflow; one small home is also made on disk here, in a
// temporary folder, to see it comes out as planned.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import {
  HOME_ENTRIES,
  PLAN_NOW,
  planHome,
  seededRandom,
  writeHome,
} from '../../tools/bench/home';
import { hostArgs } from '../../tools/bench/host';
import { coreSent, markdown, rows } from '../../tools/bench/report';
import { benchArgs, homeFor } from '../../tools/bench/run';
import { median, percentile, spread } from '../../tools/bench/stats';

/** A fingerprint of a whole plan: every path, kind and date. */
const fingerprint = (seed: number, entries: number) =>
  createHash('sha256')
    .update(
      planHome(seed, entries)
        .entries.map((entry) => `${entry.path}|${entry.folder}|${entry.mtime}`)
        .join('\n'),
    )
    .digest('hex');

describe('the made-up home', () => {
  test('the same seed gives the same tree, with the count asked for', () => {
    const first = planHome(7, 20_000);
    const again = planHome(7, 20_000);
    assert.equal(first.entries.length, 20_000);
    assert.deepEqual(again, first);
    assert.equal(fingerprint(7, 5_000), fingerprint(7, 5_000));
  });

  test('another seed gives another tree of the same size', () => {
    assert.notEqual(fingerprint(7, 5_000), fingerprint(8, 5_000));
    assert.equal(planHome(8, 5_000).entries.length, 5_000);
  });

  test('the numbers drawn are the same on every machine', () => {
    const random = seededRandom(1);
    const drawn = [random(), random(), random()];
    assert.deepEqual(
      drawn.map((value) => Math.round(value * 1e9)),
      [627073941, 2735721, 527447040],
    );
    for (const value of drawn) assert.ok(value >= 0 && value < 1);
  });

  test('each folder comes before what is in it, and no path repeats', () => {
    const { entries } = planHome(3, 20_000);
    const seen = new Set<string>();
    const folders = new Set<string>();
    for (const entry of entries) {
      const key = entry.path.toLowerCase();
      assert.ok(!seen.has(key), entry.path);
      seen.add(key);
      const parent = path.posix.dirname(entry.path);
      if (parent !== '.') assert.ok(folders.has(parent), entry.path);
      if (entry.folder) folders.add(entry.path);
      assert.ok(!entry.path.startsWith('/') && !entry.path.includes('..'));
    }
  });

  test('it has reports, PDFs, recent files and depth, as a real home does', () => {
    const { entries } = planHome(1, 50_000);
    const files = entries.filter((entry) => !entry.folder);
    const name = (file: string) => path.posix.basename(file).toLowerCase();
    const reports = files.filter((file) => name(file.path).includes('report'));
    const pdfs = files.filter((file) => file.path.endsWith('.pdf'));
    const week = files.filter(
      (file) => file.mtime > PLAN_NOW - 7 * 24 * 60 * 60 * 1000,
    );
    assert.ok(reports.length > 100, `${reports.length} reports`);
    assert.ok(pdfs.length > 1_000, `${pdfs.length} PDFs`);
    assert.ok(week.length > 100, `${week.length} recent`);
    assert.ok(files.every((file) => file.mtime <= PLAN_NOW));
    const deepest = Math.max(
      ...entries.map((entry) => entry.path.split('/').length),
    );
    assert.ok(deepest >= 5, `deepest ${deepest}`);
    assert.ok(entries.some((entry) => entry.path.startsWith('Documents/')));
  });

  test('the full size is half a million, and a home too small is refused', () => {
    assert.equal(HOME_ENTRIES, 500_000);
    assert.throws(() => planHome(1, 3));
    assert.throws(() => planHome(1, 10.5));
  });

  test('it is made on disk as planned, with its dates', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'bench-')));
    try {
      const plan = planHome(5, 400);
      await writeHome(root, plan);
      const made: string[] = [];
      const look = async (dir: string, from: string) => {
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          const relative = from ? `${from}/${entry.name}` : entry.name;
          made.push(relative);
          if (entry.isDirectory()) {
            await look(path.join(dir, entry.name), relative);
          }
        }
      };
      await look(root, '');
      assert.deepEqual(
        made.sort(),
        plan.entries.map((entry) => entry.path).sort(),
      );
      for (const entry of plan.entries.slice(0, 50)) {
        const found = await stat(path.join(root, entry.path));
        assert.equal(found.isDirectory(), entry.folder);
        assert.equal(
          Math.round(found.mtimeMs / 1000),
          Math.round(entry.mtime / 1000),
        );
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('it is made once for a seed and size, and only where the bench made it', async () => {
    const work = await realpath(await mkdtemp(path.join(tmpdir(), 'bench-')));
    try {
      const options = { work, seed: 5, entries: 400 };
      const home = await homeFor(options);
      assert.equal(home, path.join(work, 'home'));
      assert.equal(
        await readFile(path.join(work, 'home.json'), 'utf8'),
        JSON.stringify({ seed: 5, entries: 400 }),
      );
      // The same seed and size keep the home there.
      const mark = path.join(home, 'kept.txt');
      await writeFile(mark, '');
      assert.equal(await homeFor(options), home);
      await stat(mark);
      // Another seed makes it again, from nothing.
      await homeFor({ ...options, seed: 6 });
      await assert.rejects(stat(mark), { code: 'ENOENT' });
      assert.equal(
        await readFile(path.join(work, 'home.json'), 'utf8'),
        JSON.stringify({ seed: 6, entries: 400 }),
      );

      // A home with no stamp may be someone's own: it is left as it is.
      const other = await realpath(
        await mkdtemp(path.join(tmpdir(), 'bench-')),
      );
      try {
        await mkdir(path.join(other, 'home'));
        await writeFile(path.join(other, 'home', 'theirs.txt'), 'kept');
        await assert.rejects(
          homeFor({ ...options, work: other }),
          /wasn’t made by the bench/,
        );
        assert.equal(
          await readFile(path.join(other, 'home', 'theirs.txt'), 'utf8'),
          'kept',
        );
        await assert.rejects(stat(path.join(other, 'home.json')), {
          code: 'ENOENT',
        });
      } finally {
        await rm(other, { recursive: true, force: true });
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });
});

describe('the figures', () => {
  test('the median of odd and even counts', () => {
    assert.equal(median([5, 1, 3]), 3);
    assert.equal(median([4, 1, 3, 2]), 2.5);
    assert.equal(median([]), null);
  });

  test('the 95th percentile is a time actually taken, by nearest rank', () => {
    const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
    assert.equal(percentile(hundred, 95), 95);
    assert.equal(percentile(hundred.reverse(), 95), 95);
    const thirty = Array.from({ length: 30 }, (_, i) => (i + 1) / 10);
    // ceil(0.95 × 30) = 29th of 30.
    assert.equal(percentile(thirty, 95), 2.9);
    assert.equal(percentile([7], 95), 7);
    assert.equal(percentile([], 95), null);
    assert.throws(() => percentile([1], 0));
    assert.throws(() => percentile([1], 101));
  });

  test('the list given is left as it was', () => {
    const values = [3, 1, 2];
    spread(values);
    assert.deepEqual(values, [3, 1, 2]);
    assert.deepEqual(spread(values), { median: 2, p95: 3, count: 3 });
  });
});

describe('what the bench reads and writes', () => {
  test('the core’s own time is read from its trace line, and nothing else', () => {
    const line =
      '2026-12-12T10:00:00.000Z info  launcher-trace {"side":"core","id":"c1f0a9d2","q":"6ft","at":1765450000123.4,"ms":{"apps":0.4,"sent":2.4}}';
    assert.deepEqual(coreSent(line), { id: 'c1f0a9d2', sent: 2.4 });
    assert.deepEqual(
      coreSent(
        'launcher-trace {"side":"core","id":"0badf00d","q":"x","at":1,"ms":{"sent":0.1},"error":true}',
      ),
      { id: '0badf00d', sent: 0.1 },
    );
    for (const other of [
      'launcher-trace {"side":"classic","id":"c1f0a9d2","ms":{"sent":1}}',
      'launcher-trace {"side":"core","id":"c1f0a9d2","ms":{}}',
      'launcher-trace {"side":"core","id":"c1f0a9d2","ms":{"sent":"1"}}',
      'launcher-trace {not json',
      'launcher-trace null',
      'bench-host {"socket":"/tmp/s"}',
      '',
    ]) {
      assert.equal(coreSent(other), null, other);
    }
  });

  test('samples become a row per query, in the order asked', () => {
    const found = rows(
      ['f report', 'safari', 'zzqx'],
      [
        { query: 'safari', sent: 1, answer: 2, whole: 2 },
        { query: 'f report', sent: null, answer: 1, whole: 4 },
        { query: 'f report', sent: 0.5, answer: 3, whole: 6 },
      ],
    );
    assert.deepEqual(
      found.map((row) => row.query),
      ['f report', 'safari', 'zzqx'],
    );
    assert.equal(found[0]?.sent.count, 1);
    assert.equal(found[0]?.whole.median, 5);
    assert.equal(found[0]?.later, true);
    assert.equal(found[1]?.later, false);
    assert.equal(found[2]?.answer.count, 0);
  });

  test('the tables say what was measured and what couldn’t be', () => {
    const text = markdown(
      {
        name: 'after',
        commit: '0123456789abcdef',
        version: '1.26.1',
        listed: 500_000,
        firstLookMs: 61_234,
        native: true,
        idle: rows(
          ['f ', 'safari'],
          [
            { query: 'f ', sent: 0.1, answer: 0.5, whole: 3.25 },
            { query: 'safari', sent: 0.4, answer: 0.9, whole: 0.9 },
          ],
        ),
        looking: [],
        notes: ['Only 12 rounds landed inside a second look, over 10 looks.'],
      },
      30,
    );
    assert.match(text, /### after: `0123456`, core 1\.26\.1/);
    assert.match(
      text,
      /500,000 entries, first look 61\.2 s; folders read natively/,
    );
    assert.match(
      text,
      /\| `f ` \(nothing after\) \| 0\.1 \/ 0\.1 \(1\) \| 0\.5 \/ 0\.5 \(1\) \| 3\.3 \/ 3\.3 \(1\) \|/,
    );
    assert.match(text, /\| `safari` \| .* \| none came \|/);
    assert.doesNotMatch(text, /While a second look runs/);
    assert.match(text, /- Only 12 rounds landed/);
  });

  test('the command lines are read, and a wrong one said plainly', () => {
    const options = benchArgs([
      '--work',
      '/tmp/bench',
      '--ref',
      'before=/tmp/a',
      '--ref',
      'after=/tmp/b',
      '--runs',
      '5',
    ]);
    assert.ok(!('problem' in options));
    assert.deepEqual(options.refs, [
      { name: 'before', dir: '/tmp/a' },
      { name: 'after', dir: '/tmp/b' },
    ]);
    assert.equal(options.entries, HOME_ENTRIES);
    assert.equal(options.runs, 5);
    for (const wrong of [
      [],
      ['--ref', 'a=/x'],
      ['--work', '/w'],
      ['--work', '/w', '--ref', '=/x'],
      ['--work', '/w', '--ref', 'a=/x', '--runs', '0'],
      ['--work', '/w', '--ref', 'a=/x', '--entries', 'lots'],
      ['--work', '/w', '--ref', 'a=/x', '--colour', 'red'],
      ['--work'],
    ]) {
      assert.ok('problem' in benchArgs(wrong), wrong.join(' '));
    }
    assert.deepEqual(
      hostArgs(['--root', '/r', '--home', '/h', '--data', '/d']),
      {
        root: '/r',
        home: '/h',
        data: '/d',
      },
    );
    assert.ok('problem' in hostArgs(['--root', '/r', '--home', '/h']));
    assert.ok(
      'problem' in hostArgs(['--root', 'r', '--home', '/h', '--data', '/d']),
    );
  });
});
