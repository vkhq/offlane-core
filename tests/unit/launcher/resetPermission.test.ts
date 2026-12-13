// SPDX-License-Identifier: GPL-3.0-or-later
// Reset a Permission: the app is one found installed, passed by its bundle
// id alone; a reset is done only for a second press in the panel; Screen
// Recording opens its setting. Nothing is reset: tccutil is a fake.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { ViewPatch } from '../../../shared/launcher/views';
import {
  appsNamed,
  PERMISSIONS,
  resetArgs,
} from '../../../shared/system/resetPermission';
import { CARDS } from '../../../src/launcher/system/cards';
import type { PhraseRun } from '../../../src/launcher/system/phrases';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { ReadList } from '../../../src/launcher/system/readList';
import { resetPermissionFeature } from '../../../src/launcher/system/resetPermission';
import { Views } from '../../../src/launcher/views';

const APPS = [
  { name: 'zoom.us', bundleId: 'us.zoom.xos' },
  { name: 'Zoom Rooms', bundleId: 'us.zoom.ZoomRooms' },
  { name: 'Bad', bundleId: '-oops' },
  { name: 'Safari', bundleId: 'com.apple.Safari' },
];

const [CAMERA] = PERMISSIONS;

describe('what is passed on', () => {
  test('a known kind and a checked bundle id', () => {
    assert.deepEqual(resetArgs(CAMERA, 'us.zoom.xos'), [
      'reset',
      'Camera',
      'us.zoom.xos',
    ]);
    assert.deepEqual(resetArgs(CAMERA), ['reset', 'Camera']);
    assert.throws(() => resetArgs(CAMERA, '-oops'));
    assert.throws(() => resetArgs(CAMERA, 'a b'));
    assert.throws(() => resetArgs(PERMISSIONS[2], 'us.zoom.xos'));
  });

  test('the apps with a name, starting with it first', () => {
    assert.deepEqual(
      appsNamed(APPS, 'zoom').map(({ name }) => name),
      ['Zoom Rooms', 'zoom.us'],
    );
    assert.deepEqual(appsNamed(APPS, 'bad'), []);
    assert.deepEqual(appsNamed(APPS, ' '), []);
  });
});

function setup() {
  const patches: ViewPatch[] = [];
  const list = new ReadList({
    views: new Views((patch) => patches.push(patch)),
    byHand: 'Only from the launcher',
  });
  const reset: string[][] = [];
  const settings: string[] = [];
  const feature = resetPermissionFeature({
    apps: () => APPS,
    reset: async (args) => {
      reset.push(args);
      return true;
    },
    openSetting: async (url) => {
      settings.push(url);
      return { kind: 'done', hide: true };
    },
    list,
  });
  return { feature, list, patches, reset, settings };
}

describe('the rows', () => {
  test('reset only for a second press in the panel', async () => {
    const one = setup();
    const match = readPhrase(CARDS, 'reset camera for zoom');
    assert.equal(match?.card, 'reset-permission');
    const [row] = one.feature.rows(match);
    assert.equal(row.title, 'Reset Camera for zoom…');
    await one.feature.run({ action: 'run' } as PhraseRun, match, row);
    await one.list.settled();
    const patch = one.patches[0];
    assert.ok(patch.op === 'set-items');
    const items = patch.payload.flatMap(({ items }) => items);
    assert.deepEqual(
      items.map(({ title }) => title),
      [
        'Reset Camera for Zoom Rooms',
        'Reset Camera for zoom.us',
        'Reset Camera for Every App',
      ],
    );
    const run = { itemId: items[1].id, action: 'run' } as ProcessRun;
    for (const from of ['link', 'hotkey', 'script', 'ai'] as const) {
      await one.list.run(run, from);
      await one.list.run(run, from);
    }
    assert.deepEqual(one.reset, []);
    const first = await one.list.run(run, 'panel');
    assert.ok(first.kind === 'done' && first.confirm);
    assert.deepEqual(await one.list.run(run, 'panel'), {
      kind: 'done',
      hide: false,
      toast: 'zoom.us will ask for the camera again',
    });
    assert.deepEqual(one.reset, [['reset', 'Camera', 'us.zoom.xos']]);
  });

  test('without a name, each app by name, and every app last', async () => {
    const one = setup();
    const match = readPhrase(CARDS, 'reset camera');
    assert.ok(match);
    const [row] = one.feature.rows(match);
    await one.feature.run({ action: 'run' } as PhraseRun, match, row);
    await one.list.settled();
    const patch = one.patches[0];
    assert.ok(patch.op === 'set-items');
    const titles = patch.payload.flatMap(({ items }) =>
      items.map(({ title }) => title),
    );
    assert.ok(titles.length > 2);
    assert.equal(titles.at(-1), 'Reset Camera for Every App');
    const apps = titles.slice(0, -1);
    assert.deepEqual(
      apps,
      apps.toSorted((a, b) => a.localeCompare(b)),
    );
    assert.deepEqual(one.reset, []);
  });

  test('without a name, every permission; Screen Recording opens its setting', async () => {
    const one = setup();
    const all = readPhrase(CARDS, 'reset permissions');
    assert.ok(all);
    assert.deepEqual(
      one.feature.rows(all).map(({ title }) => title),
      ['Reset Camera…', 'Reset Microphone…', 'Screen Recording Settings'],
    );
    const screen = readPhrase(CARDS, 'reset screen recording for zoom');
    assert.ok(screen);
    const [row] = one.feature.rows(screen);
    await one.feature.run({ action: 'run' } as PhraseRun, screen, row);
    assert.deepEqual(one.settings, [PERMISSIONS[2].setting]);
    assert.deepEqual(one.reset, []);
  });
});
