// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { Pins } from '../../main/launcher/service/features/pins';
import type { FileKind } from '../../shared/fileKinds';
import { LauncherStore } from '../../main/launcher/service/store';
import { firstSelected } from '../../shared/launcher/finished';
import type { HeldRow } from '../../shared/launcher/held';
import {
  arrangePins,
  MAX_PINS,
  pinnable,
  pinRows,
} from '../../shared/launcher/pins';
import type { LauncherItem } from '../../shared/launcher/types';

const dir = mkdtempSync(path.join(tmpdir(), 'launcher-pins-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const newFile = () => path.join(dir, `launcher-${++n}.json`);

/** Rows held now, by id, as main handed them out. */
const heldNow = new Map<string, HeldRow>();
const heldKinds: FileKind[] = ['video'];

function make(filePath = newFile()) {
  const store = new LauncherStore(filePath, () => 1);
  const pins = new Pins({
    store,
    nameOf: (id) =>
      id.startsWith('app:') ? undefined : id === 'tool:gone' ? null : id,
    actionName: (key) => (key.startsWith('gone') ? null : `Do ${key}`),
    heldRow: (id) => {
      const row = heldNow.get(id);
      return row ? { row, kinds: heldKinds } : null;
    },
  });
  return { store, pins, filePath };
}

const row = (key: string, more: Partial<HeldRow> = {}): HeldRow => {
  const [toolId, choice] = key.split(':');
  return {
    id: `held:h1:${key}`,
    toolId,
    ...(choice && { choice }),
    title: key,
    section: 'now',
    does: 'run',
    ...more,
  };
};

describe('pins and hidden items', () => {
  test('only tools, commands and apps, by ids with no path', () => {
    for (const id of [
      'tool:trim-video',
      'command:history',
      'app:com.apple.Safari',
    ]) {
      assert.equal(pinnable(id), true, id);
    }
    for (const id of [
      'file:/Users/me/a.mov',
      'app:/Applications/Safari.app',
      'output:x',
      'held:h1:mute-video',
      'run:x',
      'quicklink:x',
      7,
    ]) {
      assert.equal(pinnable(id), false, String(id));
    }
  });

  test('pin, then ⌘⇧P again unpins; at most five', () => {
    const { pins } = make();
    assert.equal(pins.run('tool:a', 'pin').kind, 'done');
    assert.deepEqual(pins.state().pinned, ['tool:a']);
    assert.equal(pins.offers('tool:a', 'pin'), false);
    assert.equal(pins.offers('tool:a', 'unpin'), true);
    pins.run('tool:a', 'pin');
    assert.deepEqual(pins.state().pinned, []);
    for (let i = 0; i < MAX_PINS; i += 1) pins.run(`tool:t${i}`, 'pin');
    const over = pins.run('tool:extra', 'pin');
    assert.match(
      over.kind === 'done' ? (over.toast ?? '') : '',
      /Up to 5 can be pinned/,
    );
    assert.equal(pins.state().pinned.length, MAX_PINS);
  });

  test('hidden, it is pinned nowhere, and Settings brings it back', () => {
    const { pins } = make();
    pins.run('app:com.apple.Safari', 'pin');
    pins.run('app:com.apple.Safari', 'hide-item');
    assert.deepEqual(pins.state(), {
      pinned: [],
      hidden: ['app:com.apple.Safari'],
    });
    const listed = pins.rows();
    assert.deepEqual(
      listed.map(({ id, what }) => [id, what]),
      [['app:com.apple.Safari', 'hidden']],
    );
    pins.remove('app:com.apple.Safari');
    assert.deepEqual(pins.state(), { pinned: [], hidden: [] });
  });

  test('a held row is pinned for its kind of file, up to five', () => {
    const { pins } = make();
    heldNow.set('held:h1:convert-video:mp4', row('convert-video:mp4'));
    pins.run('held:h1:convert-video:mp4', 'pin');
    assert.deepEqual(pins.pinnedFor('video'), ['convert-video:mp4']);
    assert.deepEqual(pins.pinnedFor('audio'), []);
    assert.equal(pins.state().pinned.length, 0);
    pins.run('held:h1:convert-video:mp4', 'hide-item');
    assert.deepEqual(pins.pinnedFor('video'), []);
    assert.deepEqual([...pins.hiddenActions()], ['convert-video:mp4']);
    pins.remove('hidden-action:convert-video:mp4');
    assert.deepEqual([...pins.hiddenActions()], []);
  });

  test('a stale or forged held row, or a File row, can’t be pinned', () => {
    const { pins } = make();
    heldNow.set('held:h1:file-reveal', {
      id: 'held:h1:file-reveal',
      file: 'reveal',
      title: 'Reveal in Finder',
      section: 'file',
      does: 'run',
    });
    for (const id of ['held:h1:file-reveal', 'held:old:mute-video', 'x']) {
      assert.throws(() => pins.run(id, 'pin'), /can’t be pinned/, id);
      assert.equal(pins.offers(id, 'pin'), false);
    }
  });

  test('an id that no longer exists is dropped quietly on load', () => {
    const filePath = newFile();
    writeFileSync(
      filePath,
      JSON.stringify({
        v: 1,
        pins: {
          items: ['tool:gone', 'tool:here', 'app:com.x', 'file:/etc/passwd'],
          actions: { video: ['gone-tool', 'mute-video'], nope: ['x'] },
        },
        hidden: { items: 'not a list', actions: ['mute-video', '../x'] },
      }),
    );
    const { pins, store } = make(filePath);
    // What can't be read at all is left out as the file is read.
    assert.deepEqual(store.pins(), {
      items: ['tool:gone', 'tool:here', 'app:com.x'],
      actions: { video: ['gone-tool', 'mute-video'] },
    });
    assert.deepEqual(store.hidden(), { items: [], actions: ['mute-video'] });
    pins.prune((id) => (id === 'tool:gone' ? false : undefined));
    // An app whose being there isn't known yet stays.
    assert.deepEqual(store.pins(), {
      items: ['tool:here', 'app:com.x'],
      actions: { video: ['mute-video'] },
    });
  });

  test('a wrong part of launcher.json starts empty; the rest stays', () => {
    const filePath = newFile();
    writeFileSync(
      filePath,
      JSON.stringify({
        v: 1,
        frecency: { 'tool:a': [1, 1] },
        pins: 'broken',
        hidden: { items: ['tool:b'] },
      }),
    );
    const { store } = make(filePath);
    assert.deepEqual(store.pins(), { items: [], actions: {} });
    assert.deepEqual(store.hidden(), { items: ['tool:b'], actions: [] });
    assert.deepEqual(store.snapshot().frecency, { 'tool:a': [1, 1] });
  });

  test('launcher.json keeps no path', () => {
    const { pins, store, filePath } = make();
    pins.run('app:com.apple.Safari', 'pin');
    pins.run('tool:trim-video', 'hide-item');
    heldNow.set('held:h1:mute-video', row('mute-video'));
    pins.run('held:h1:mute-video', 'pin');
    store.flush();
    const written = readFileSync(filePath, 'utf8');
    assert.ok(!written.includes('/'), written);
  });
});

describe('pinned rows for held files', () => {
  test('first in their section, in pin order; nothing else moves', () => {
    const rows = [
      row('compress-video'),
      row('convert-video:mp4'),
      row('convert-video:webm', { typed: true }),
      row('trim-video', { section: 'adjust', does: 'open' }),
      row('mute-video', { last: true }),
    ];
    const pinned = pinRows(
      rows,
      ['convert-video:webm', 'mute-video'],
      new Set(['convert-video:mp4']),
    );
    assert.deepEqual(
      pinned.map(({ toolId, choice }) => `${toolId}:${choice ?? ''}`),
      ['convert-video:webm', 'mute-video:', 'compress-video:', 'trim-video:'],
    );
    // Shown before typing; and what was done last is still marked.
    assert.equal(pinned[0].typed, undefined);
    assert.equal(pinned[1].last, true);
  });
});

describe('the empty launcher', () => {
  const item = (id: string, source: LauncherItem['source'] = 'tool') => ({
    id,
    source,
    title: id,
    actions: [],
  });
  const sections = [
    { heading: 'Just Finished', items: [] as LauncherItem[] },
    { heading: 'Suggestions', items: [item('tool:a'), item('app:x', 'app')] },
    { heading: 'Commands', items: [item('command:b', 'command')] },
  ];
  const found = [
    item('tool:a'),
    item('app:x', 'app'),
    item('command:b', 'command'),
  ];

  test('Pinned comes before the suggestions, not listed twice', () => {
    const shown = arrangePins(
      sections,
      { pinned: ['command:b', 'app:gone', 'tool:a'], hidden: [] },
      found,
      true,
    );
    assert.deepEqual(
      shown.map(({ heading, items }) => [heading, items.map(({ id }) => id)]),
      [
        ['Just Finished', []],
        ['Pinned', ['command:b', 'tool:a']],
        ['Suggestions', ['app:x']],
        ['Commands', []],
      ],
    );
  });

  test('a run just finished is still what is selected', () => {
    const run = { ...item('run:1', 'run'), fresh: true as const };
    const shown = arrangePins(
      [{ heading: 'Just Finished', items: [run] }, ...sections.slice(1)],
      { pinned: ['tool:a'], hidden: [] },
      found,
      true,
    );
    const rows = shown.flatMap(({ items }) => items);
    assert.equal(rows[firstSelected(rows)].id, 'run:1');
  });

  test('hidden items are left out everywhere; pins only when empty', () => {
    const shown = arrangePins(
      sections,
      { pinned: ['tool:a'], hidden: ['app:x', 'command:b'] },
      found,
      false,
    );
    assert.deepEqual(
      shown.map(({ items }) => items.map(({ id }) => id)),
      [[], ['tool:a'], []],
    );
  });
});
