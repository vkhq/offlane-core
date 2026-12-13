// SPDX-License-Identifier: GPL-3.0-or-later
// Lock, Hide, Make Runnable: each switch is read as it is, turned only for a
// second press in the panel, and read again to say whether it held. The
// file is a fake: nothing is run or changed.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { LauncherItem } from '../../../shared/launcher/types';
import type { ViewPatch } from '../../../shared/launcher/views';
import {
  chflagsArgs,
  type FileState,
  flagsArgs,
  readFlags,
  runnableMode,
} from '../../../shared/system/fileSwitches';
import { CARDS } from '../../../src/launcher/system/cards';
import { fileSwitchesFeature } from '../../../src/launcher/system/fileSwitches';
import type { PhraseRun } from '../../../src/launcher/system/phrases';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { ReadList } from '../../../src/launcher/system/readList';
import { Views } from '../../../src/launcher/views';

describe('flags and modes', () => {
  test('read as stat prints them, set after “--”', () => {
    assert.deepEqual(readFlags('-\n'), []);
    assert.deepEqual(readFlags('uchg,hidden\n'), ['uchg', 'hidden']);
    assert.deepEqual(flagsArgs('/a/b'), ['-f', '%Sf', '--', '/a/b']);
    assert.deepEqual(chflagsArgs('uchg', false, '/a/-b'), [
      'nouchg',
      '--',
      '/a/-b',
    ]);
    assert.throws(() => flagsArgs('-R'));
    assert.throws(() => chflagsArgs('hidden', true, 'x'));
  });

  test('runnable for each who may read it', () => {
    assert.equal(runnableMode(0o644, true), 0o755);
    assert.equal(runnableMode(0o600, true), 0o700);
    assert.equal(runnableMode(0o755, false), 0o644);
  });
});

function setup(start: FileState) {
  const patches: ViewPatch[] = [];
  const list = new ReadList({
    views: new Views((patch) => patches.push(patch)),
    byHand: 'Only from the launcher',
  });
  let state = start;
  const changes: string[] = [];
  const feature = fileSwitchesFeature({
    held: () => ['/Users/a/report.pdf'],
    choose: async () => null,
    state: async () => state,
    set: async (_path, one, on) => {
      changes.push(`${one.id} ${on}`);
      if (one.flag) {
        state = {
          ...state,
          flags: on
            ? [...state.flags, one.flag]
            : state.flags.filter((f) => f !== one.flag),
        };
      } else {
        state = { ...state, mode: runnableMode(state.mode, on) };
      }
    },
    list,
  });
  return { feature, list, patches, changes };
}

async function opened(one: ReturnType<typeof setup>): Promise<LauncherItem[]> {
  const match = readPhrase(CARDS, 'lock file');
  assert.equal(match?.card, 'file-switches');
  const [row] = one.feature.rows(match);
  assert.equal(row.title, 'Lock, Hide or Make Runnable: report.pdf');
  await one.feature.run({ action: 'run' } as PhraseRun, match, row);
  await one.list.settled();
  const patch = one.patches.at(-1);
  assert.ok(patch?.op === 'set-items');
  return patch.payload.flatMap(({ items }) => items);
}

describe('the switches', () => {
  test('as they are now; Runnable only for a file', async () => {
    const one = setup({ flags: ['hidden'], mode: 0o644, file: true });
    const items = await opened(one);
    assert.deepEqual(
      items.map(({ title, subtitle }) => [title, subtitle?.split(' · ')[0]]),
      [
        ['Locked', 'Off'],
        ['Hidden in Finder', 'On'],
        ['Runnable', 'Off'],
      ],
    );
    const folder = setup({ flags: [], mode: 0o755, file: false });
    assert.equal((await opened(folder)).length, 2);
  });

  test('turned only for a second press in the panel', async () => {
    const one = setup({ flags: [], mode: 0o644, file: true });
    const [lock] = await opened(one);
    const run = { itemId: lock.id, action: 'run' } as ProcessRun;
    for (const from of ['link', 'hotkey', 'script', 'ai'] as const) {
      await one.list.run(run, from);
      await one.list.run(run, from);
    }
    assert.deepEqual(one.changes, []);
    const first = await one.list.run(run, 'panel');
    assert.ok(first.kind === 'done' && first.confirm);
    assert.equal(first.toast, 'Press ↵ again to lock report.pdf');
    assert.deepEqual(await one.list.run(run, 'panel'), {
      kind: 'done',
      hide: false,
      toast: 'report.pdf is now locked',
    });
    assert.deepEqual(one.changes, ['lock true']);
    await one.list.settled();
    const patch = one.patches.at(-1);
    assert.ok(patch?.op === 'set-items');
    assert.equal(patch.payload[0].items[0].subtitle?.split(' · ')[0], 'On');
  });
});
