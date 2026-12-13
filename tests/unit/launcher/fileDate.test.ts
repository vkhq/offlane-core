// SPDX-License-Identifier: GPL-3.0-or-later
// Change Its Date: the day typed is read by the launcher's own date reader
// and keeps the file's time of day; each change is asked twice, naming
// both dates, only for a press in the panel; the date a file had first is
// kept until the panel hides, so Put It Back sets it exactly. No real file
// is touched: the file system is a fake.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { LauncherItem } from '../../../shared/launcher/types';
import type { ViewPatch } from '../../../shared/launcher/views';
import { momentOnDay, readDay } from '../../../shared/system/fileDate';
import { FileDates } from '../../../src/launcher/features/fileDates';
import { CARDS } from '../../../src/launcher/system/cards';
import { fileDateFeature } from '../../../src/launcher/system/fileDate';
import type { PhraseRun } from '../../../src/launcher/system/phrases';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { ReadList } from '../../../src/launcher/system/readList';
import { Views } from '../../../src/launcher/views';

const ZONE = 'Europe/London';
const NOW = Date.UTC(2026, 11, 13, 15, 0);
const WAS = Date.UTC(2026, 11, 1, 9, 30);

describe('the day typed', () => {
  test('read by the launcher’s own date reader', () => {
    for (const day of ['25 dec', 'yesterday', '2026-12-01', 'last friday']) {
      assert.equal(readDay(day, 'en-GB'), day, day);
    }
    for (const not of ['now', 'node', '', '31 feb 2026', '-t 202612']) {
      assert.equal(readDay(not, 'en-GB'), null, not);
    }
    assert.deepEqual(readPhrase(CARDS, 'change date to 25 Dec')?.blanks, {
      date: '25 Dec',
    });
    assert.equal(readPhrase(CARDS, 'change date')?.card, 'file-date');
    assert.notEqual(
      readPhrase(CARDS, 'change date to soon')?.card,
      'file-date',
    );
  });

  test('the day moves, the time of day stays, and a year left out is past', () => {
    assert.equal(
      momentOnDay('yesterday', WAS, NOW, ZONE, 'en-GB'),
      Date.UTC(2026, 11, 12, 9, 30),
    );
    // In summer, the clocks read an hour ahead of UTC.
    assert.equal(
      momentOnDay('1 jul', WAS, NOW, ZONE, 'en-GB'),
      Date.UTC(2026, 6, 1, 8, 30),
    );
    assert.equal(
      momentOnDay('25 dec', WAS, NOW, ZONE, 'en-GB'),
      Date.UTC(2025, 11, 25, 9, 30),
    );
    assert.equal(momentOnDay('soon', WAS, NOW, ZONE, 'en-GB'), null);
  });
});

function setUp(files: Record<string, { changed: number; file: boolean }>) {
  const patches: ViewPatch[] = [];
  const list = new ReadList({
    views: new Views((patch) => patches.push(patch)),
    byHand: 'Only from the launcher',
  });
  const set: [string, number][] = [];
  const dates = new FileDates({
    read: async (path) => {
      const found = files[path];
      if (!found) throw new Error('gone');
      return { ...found };
    },
    set: async (path, at) => {
      set.push([path, at]);
      files[path].changed = at;
    },
    now: () => NOW,
    timeZone: () => ZONE,
    locale: () => 'en-GB',
    show: (at) => new Date(at).toISOString().slice(0, 16),
    list,
  });
  const rows = async () => {
    await list.settled();
    const patch = patches.at(-1);
    assert.ok(patch?.op === 'set-items');
    return patch.payload.flatMap(({ items }) => items);
  };
  const press = (row: LauncherItem, from: 'panel' | 'link' = 'panel') =>
    list.run({ itemId: row.id, action: row.actions[0] } as ProcessRun, from);
  return { dates, rows, press, set, list };
}

describe('the list', () => {
  test('now and the day typed, asked twice with both dates, only from the panel', async () => {
    const one = setUp({ '/a/notes.txt': { changed: WAS, file: true } });
    one.dates.open('/a/notes.txt', 'yesterday');
    const [now, day] = await one.rows();
    assert.deepEqual([now.title, day.title], ['Now', '2026-12-12T09:30']);
    assert.equal(now.subtitle, '2026-12-01T09:30 → 2026-12-13T15:00');
    for (let twice = 0; twice < 2; twice++) await one.press(day, 'link');
    assert.deepEqual(one.set, []);
    assert.deepEqual(await one.press(day), {
      kind: 'done',
      hide: false,
      confirm: true,
      toast:
        'Press ↵ again to change notes.txt from 2026-12-01T09:30 to 2026-12-12T09:30',
    });
    assert.deepEqual(one.set, []);
    const said = await one.press(day);
    assert.equal(
      said.kind === 'done' && said.toast,
      'notes.txt now says it was changed 2026-12-12T09:30',
    );
    assert.deepEqual(one.set, [
      ['/a/notes.txt', Date.UTC(2026, 11, 12, 9, 30)],
    ]);
  });

  test('Put It Back sets the first date again, until the panel hides', async () => {
    const one = setUp({ '/a/notes.txt': { changed: WAS, file: true } });
    one.dates.open('/a/notes.txt');
    let [now] = await one.rows();
    await one.press(now);
    await one.press(now);
    // A second change still puts back the first date.
    [, now] = await one.rows();
    await one.press(now);
    await one.press(now);
    const [back] = await one.rows();
    assert.equal(back.title, 'Put It Back');
    assert.deepEqual(back.actions, ['undo']);
    await one.press(back);
    await one.press(back);
    assert.deepEqual(one.set.at(-1), ['/a/notes.txt', WAS]);
    // Back as it was: nothing to put back.
    assert.deepEqual(
      (await one.rows()).map(({ title }) => title),
      ['Now'],
    );
    // Once the panel has hidden, nothing is kept.
    await one.press((await one.rows())[0]);
    await one.press((await one.rows())[0]);
    one.dates.clear();
    one.dates.open('/a/notes.txt');
    assert.deepEqual(
      (await one.rows()).map(({ title }) => title),
      ['Now'],
    );
  });

  test('never a folder', async () => {
    const one = setUp({ '/a/folder': { changed: WAS, file: false } });
    one.dates.open('/a/folder', 'yesterday');
    const [said] = await one.rows();
    assert.equal(said.title, 'Only a file’s date can be changed');
    assert.deepEqual(said.actions, []);
    assert.deepEqual(one.set, []);
  });
});

describe('the rows', () => {
  test('one for each file held, and one to choose', async () => {
    const opened: unknown[] = [];
    const feature = fileDateFeature({
      held: () => ['/a/notes.txt'],
      choose: async () => '/b/other.txt',
      open: (path, day) => {
        opened.push([path, day]);
        return { kind: 'done', hide: false };
      },
    });
    const match = readPhrase(CARDS, 'change date to yesterday');
    assert.ok(match);
    const rows = feature.rows(match);
    assert.deepEqual(
      rows.map(({ title, subtitle }) => [title, subtitle]),
      [
        ['Change notes.txt’s Date…', 'To yesterday, or to now'],
        ['Change a File’s Date…', 'To yesterday, or to now'],
      ],
    );
    for (const row of rows) {
      await feature.run({ action: 'run' } as PhraseRun, match, row);
    }
    assert.deepEqual(opened, [
      ['/a/notes.txt', 'yesterday'],
      ['/b/other.txt', 'yesterday'],
    ]);
  });
});
