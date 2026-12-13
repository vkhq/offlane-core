// SPDX-License-Identifier: GPL-3.0-or-later
// Are These the Same: files are compared byte for byte, and two texts line
// by line, with only the lines around each change shown. The files are
// temporary ones made here; nothing is run.
import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { ViewPatch } from '../../../shared/launcher/views';
import {
  diffCounts,
  diffLines,
  diffText,
  MAX_DIFF_LINES,
  textOf,
} from '../../../shared/system/sameFiles';
import { CARDS } from '../../../src/launcher/system/cards';
import type { PhraseRun } from '../../../src/launcher/system/phrases';
import { sameFilesFeature } from '../../../src/launcher/system/sameFiles';
import { Views } from '../../../src/launcher/views';
import { sameBytes, smallBytes } from '../../../src/system/sameFiles';

describe('two texts', () => {
  test('the lines in both, and in one', () => {
    assert.deepEqual(diffLines('a\nb\nc\n', 'a\nB\nc\nd\n'), [
      { in: 'both', text: 'a' },
      { in: 'first', text: 'b' },
      { in: 'second', text: 'B' },
      { in: 'both', text: 'c' },
      { in: 'second', text: 'd' },
    ]);
    assert.deepEqual(diffCounts(diffLines('a\nb', 'b\nc') ?? []), {
      first: 1,
      second: 1,
    });
    const long = 'x\n'.repeat(MAX_DIFF_LINES + 1);
    assert.equal(diffLines(long, 'x'), null);
  });

  test('only the lines near a change are shown', () => {
    const first = Array.from({ length: 20 }, (_, at) => `line ${at}`).join(
      '\n',
    );
    const second = first.replace('line 10', 'line ten');
    assert.equal(
      diffText(diffLines(first, second) ?? []),
      [
        '  line 8',
        '  line 9',
        '- line 10',
        '+ line ten',
        '  line 11',
        '  line 12',
      ].join('\n'),
    );
  });

  test('text is UTF-8 with no NUL', () => {
    assert.equal(textOf(new TextEncoder().encode('héllo')), 'héllo');
    assert.equal(textOf(new Uint8Array([0x68, 0, 0x69])), null);
    assert.equal(textOf(new Uint8Array([0xff, 0xfe, 0x41])), null);
  });
});

describe('two files', () => {
  let folder = '';
  const file = (name: string) => path.join(folder, name);
  before(async () => {
    folder = realpathSync(await mkdtemp(path.join(tmpdir(), 'same-')));
    await writeFile(file('a.txt'), 'one\ntwo\nthree\n');
    await writeFile(file('b.txt'), 'one\ntwo\nthree\n');
    await writeFile(file('c.txt'), 'one\n2\nthree\n');
  });
  after(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  test('byte for byte', async () => {
    assert.equal(await sameBytes(file('a.txt'), file('b.txt')), true);
    assert.equal(await sameBytes(file('a.txt'), file('c.txt')), false);
    await assert.rejects(sameBytes(folder, file('a.txt')));
    assert.equal(await smallBytes(file('a.txt'), 3), null);
  });

  test('run, a page says it is comparing, then what differs', async () => {
    const patches: ViewPatch[] = [];
    let shown: Promise<void> = Promise.resolve();
    const feature = sameFilesFeature({
      held: () => [file('a.txt'), file('c.txt')],
      choose: async () => null,
      same: sameBytes,
      bytes: smallBytes,
      views: new Views((patch) => patches.push(patch)),
      shown: (done) => {
        shown = done;
      },
    });
    const match = readPhrase(CARDS, 'are these the same');
    assert.equal(match?.card, 'same-files');
    const [row] = feature.rows(match);
    assert.equal(row.title, 'Are a.txt and c.txt the Same?');
    const pushed = await feature.run(
      { action: 'run' } as PhraseRun,
      match,
      row,
    );
    assert.ok(pushed.kind === 'push' && pushed.view.type === 'detail');
    assert.equal(pushed.view.markdown, 'Comparing…');
    await shown;
    const [patch] = patches;
    assert.ok(patch.op === 'replace' && patch.payload.type === 'detail');
    assert.equal(patch.payload.title, 'They Differ');
    assert.equal(patch.payload.text, '  one\n- two\n+ 2\n  three');
  });

  test('with too few files, it asks, and stops if none is chosen', async () => {
    const asked: number[] = [];
    const feature = sameFilesFeature({
      held: () => [],
      choose: async () => {
        asked.push(1);
        return null;
      },
      same: sameBytes,
      bytes: smallBytes,
      views: new Views(() => {}),
    });
    const match = readPhrase(CARDS, 'compare files');
    assert.ok(match);
    const [row] = feature.rows(match);
    assert.equal(row.title, 'Compare Two Files…');
    assert.deepEqual(
      await feature.run({ action: 'run' } as PhraseRun, match, row),
      {
        kind: 'done',
        hide: false,
      },
    );
    assert.equal(asked.length, 1);
  });
});
