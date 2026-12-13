// SPDX-License-Identifier: GPL-3.0-or-later
// Where Did This Come From: nothing is read until its row is run; mdls is
// given the one attribute and a full path; only web addresses are opened.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import type { ViewPatch } from '../../../shared/launcher/views';
import {
  addressTitle,
  cameFromArgs,
  readWhereFroms,
  webAddress,
} from '../../../shared/system/cameFrom';
import { cameFromFeature } from '../../../src/launcher/system/cameFrom';
import { CARDS } from '../../../src/launcher/system/cards';
import type { PhraseRun } from '../../../src/launcher/system/phrases';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { ReadList } from '../../../src/launcher/system/readList';
import { Views } from '../../../src/launcher/views';

// What mdls -raw printed for a file Safari downloaded, and for one with
// nothing noted.
const SAFARI = `(
    "https://downloads.example.com/files/report.pdf?token=a\\"b",
    "https://www.example.com/reports"
)`;

describe('what mdls says', () => {
  test('the addresses, in order, their quotes undone', () => {
    assert.deepEqual(readWhereFroms(SAFARI), [
      'https://downloads.example.com/files/report.pdf?token=a"b',
      'https://www.example.com/reports',
    ]);
    assert.deepEqual(readWhereFroms('(null)'), []);
    assert.deepEqual(readWhereFroms(''), []);
    assert.deepEqual(readWhereFroms('(\n    "",\n    "x\u0007y"\n)'), ['xy']);
  });

  test('only a full path, after the one attribute', () => {
    assert.deepEqual(cameFromArgs('/Users/a/Downloads/x.zip'), [
      '-raw',
      '-name',
      'kMDItemWhereFroms',
      '/Users/a/Downloads/x.zip',
    ]);
    assert.throws(() => cameFromArgs('-name'));
    assert.throws(() => cameFromArgs('x.zip'));
  });

  test('only http and https are opened', () => {
    assert.equal(webAddress('https://example.com/a'), 'https://example.com/a');
    assert.equal(webAddress('file:///etc/passwd'), null);
    assert.equal(webAddress('javascript:alert(1)'), null);
    assert.equal(webAddress('message:<id>'), null);
    assert.equal(addressTitle('https://www.example.com/x'), 'www.example.com');
  });
});

function setup(held: string[], answer: () => Promise<string[]>) {
  const patches: ViewPatch[] = [];
  const views = new Views((patch) => patches.push(patch));
  const list = new ReadList({ views, byHand: 'No' });
  const asked: string[] = [];
  const opened: string[] = [];
  const done: RunResult = { kind: 'done', hide: true };
  const feature = cameFromFeature({
    held: () => held,
    choose: async () => null,
    whereFroms: async (path) => {
      asked.push(path);
      return answer();
    },
    open: async (url) => {
      opened.push(url);
      return done;
    },
    copy: () => done,
    list,
  });
  return { feature, list, patches, asked, opened };
}

describe('the rows', () => {
  test('a row for each held file; nothing read to make them', () => {
    const one = setup(['/Users/a/Downloads/report.pdf'], async () => []);
    const match = readPhrase(CARDS, 'where did this come from');
    assert.ok(match);
    const rows = one.feature.rows(match);
    assert.deepEqual(
      rows.map(({ title }) => title),
      ['Where Did report.pdf Come From?'],
    );
    assert.deepEqual(one.asked, []);
    const none = setup([], async () => []);
    assert.equal(
      none.feature.rows(match)[0].title,
      'Where Did a File Come From…',
    );
  });

  test('run, the addresses are listed; only the web ones open', async () => {
    const one = setup(['/Users/a/Downloads/report.pdf'], async () => [
      'https://downloads.example.com/report.pdf',
      'mailto:a@example.com',
    ]);
    const match = readPhrase(CARDS, 'where from');
    assert.ok(match);
    const [row] = one.feature.rows(match);
    const pushed = await one.feature.run(
      { action: 'run' } as PhraseRun,
      match,
      row,
    );
    assert.ok(pushed.kind === 'push');
    await one.list.settled();
    assert.deepEqual(one.asked, ['/Users/a/Downloads/report.pdf']);
    const patch = one.patches[0];
    assert.ok(patch.op === 'set-items');
    const [web, mail] = patch.payload[0].items;
    assert.equal(web.title, 'downloads.example.com');
    assert.deepEqual(web.actions, ['open', 'copy-address']);
    assert.deepEqual(mail.actions, ['copy-address']);
    await one.list.run(
      { itemId: web.id, action: 'open' } as ProcessRun,
      'panel',
    );
    assert.deepEqual(one.opened, ['https://downloads.example.com/report.pdf']);
    await assert.rejects(
      Promise.resolve().then(() =>
        one.list.run(
          { itemId: mail.id, action: 'open' } as ProcessRun,
          'panel',
        ),
      ),
    );
  });

  test('a file with nothing noted says so', async () => {
    const one = setup(['/x/notes.txt'], async () => []);
    const match = readPhrase(CARDS, 'download source');
    assert.ok(match);
    const [row] = one.feature.rows(match);
    await one.feature.run({ action: 'run' } as PhraseRun, match, row);
    await one.list.settled();
    const patch = one.patches[0];
    assert.ok(patch.op === 'set-items');
    assert.equal(
      patch.payload[0].items[0].title,
      'macOS didn’t note where notes.txt came from',
    );
  });
});
