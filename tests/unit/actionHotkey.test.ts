// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type ActionHotkeyDeps,
  ActionHotkeys,
} from '../../src/launcher/actionHotkey';
import type { QuickStart } from '../../src/launcher/features/quickrun';
import type { FileKind } from '../../shared/fileKinds';
import { actionItemId, actionOf } from '../../shared/launcher/actionHotkeys';
import { readBindings } from '../../shared/launcher/bindings';
import { HEAVY_FILES } from '../../shared/launcher/confirm';
import { type ToolInfo, toolsForKinds } from '../../shared/launcher/fileTools';
import type { Launch } from '../../shared/launcher/launch';
import {
  PILL_HEIGHT,
  PILL_WIDTH,
  pillEnded,
  pillPlace,
  pillView,
} from '../../shared/launcher/pill';

const tools: ToolInfo[] = [
  { id: 'mute-video', name: 'Mute Video', accepts: ['video'] },
  { id: 'trim-video', name: 'Trim Video', accepts: ['video'], oneFile: true },
  { id: 'convert-audio', name: 'Convert Audio', accepts: ['audio'] },
];
const words = { doing: 'Doing', done: 'Done' };
const launches = new Map<string, Launch>([
  [
    'mute-video',
    {
      kind: 'instant',
      action: 'Mute Video',
      words,
      refuses: ({ audioTracks }) =>
        audioTracks === 0 ? 'This video has no sound' : null,
    },
  ],
  ['trim-video', { kind: 'editor', action: 'Trim' }],
  [
    'convert-audio',
    {
      kind: 'choice',
      action: 'Convert',
      words,
      choices: ['MP3', 'WAV'].map((format) => ({
        id: format.toLowerCase(),
        title: `Convert to ${format}`,
        values: { format },
        pointless: ({ ext }) =>
          ext === format.toLowerCase() ? `Already ${format}` : null,
      })),
    },
  ],
]);

const kindOf = (file: string): FileKind =>
  /\.(mov|mp4)$/.test(file)
    ? 'video'
    : /\.(mp3|wav)$/.test(file)
      ? 'audio'
      : 'file';

/** An action hotkey's deps, noting what each did. */
function make(selected: string[], more: Partial<ActionHotkeyDeps> = {}) {
  const started: QuickStart[] = [];
  const opened: [string, readonly string[]][] = [];
  const asked: (readonly string[])[] = [];
  const pills: string[] = [];
  const learnt: unknown[][] = [];
  const workers: (() => void)[] = [];
  let ended = false;
  const deps: ActionHotkeyDeps = {
    finderOn: () => true,
    selected: async () => selected,
    kindsOf: async (paths) => paths.map(kindOf),
    rows: {
      toolsFor: (kinds) => toolsForKinds(kinds, tools, [], {}, 0),
      launchOf: (id) => launches.get(id),
    },
    sizeOf: async (paths) => paths.length * 1000,
    start: (start, { worked }) => {
      started.push(start);
      workers.push(worked);
      return `run${started.length}`;
    },
    running: () => !ended,
    recordKind: (...args) => void learnt.push(args),
    openTool: async (toolId, paths) => {
      opened.push([toolId, paths]);
      return { kind: 'done', hide: true };
    },
    ask: async (paths) => {
      asked.push(paths);
      return { kind: 'done', hide: false };
    },
    pill: (runId) => void pills.push(runId),
    ...more,
  };
  return {
    hotkeys: new ActionHotkeys(deps),
    started,
    opened,
    asked,
    pills,
    learnt,
    /** Each run started has ended, and worked. */
    worked: () => workers.forEach((worked) => worked()),
    end: () => void (ended = true),
  };
}

describe('a hotkey on an action', () => {
  test('runs it on Finder’s selection, with a pill, no panel', async () => {
    const { hotkeys, started, pills, learnt, worked } = make([
      '/m/a.mp3',
      '/m/b.mp3',
    ]);
    const result = await hotkeys.press(actionItemId('convert-audio:wav'));
    assert.deepEqual(result, { kind: 'done', hide: false });
    assert.deepEqual(started, [
      {
        toolId: 'convert-audio',
        choice: 'wav',
        paths: ['/m/a.mp3', '/m/b.mp3'],
        label: '2 audio files',
      },
    ]);
    assert.deepEqual(pills, ['run1']);
    // Learnt only once it has worked: a refused run is no use of it.
    assert.deepEqual(learnt, []);
    worked();
    assert.deepEqual(learnt, [['audio', 'convert-audio', 'wav']]);
  });

  test('a second press while it runs starts nothing for those files', async () => {
    const one = make(['/v/a.mov']);
    await one.hotkeys.press('action:mute-video');
    await one.hotkeys.press('action:mute-video');
    assert.equal(one.started.length, 1);
    // Once it has ended, it can be run again.
    one.end();
    await one.hotkeys.press('action:mute-video');
    assert.equal(one.started.length, 2);
  });

  test('only what the launcher would offer for these files now', async () => {
    // Already WAV: not offered, so not run; said.
    const wav = make(['/m/a.wav']);
    await assert.rejects(
      wav.hotkeys.press('action:convert-audio:wav'),
      /Already WAV/,
    );
    assert.equal(wav.started.length, 0);
    // A video with no sound: the launcher's refusal.
    const silent = make(['/v/s.mov'], {
      learn: async (files) =>
        files.map((file) => ({
          name: 's.mov',
          ext: 'mov',
          kind: file.kind,
          count: 1,
          audioTracks: 0,
        })),
    });
    await assert.rejects(
      silent.hotkeys.press('action:mute-video'),
      /This video has no sound/,
    );
    assert.equal(silent.started.length, 0);
  });

  test('a tool that opens, or files it doesn’t take, go as now', async () => {
    const trim = make(['/v/a.mov']);
    await trim.hotkeys.press('action:trim-video');
    assert.deepEqual(trim.opened, [['trim-video', ['/v/a.mov']]]);
    const wrong = make(['/d/notes.txt']);
    await wrong.hotkeys.press('action:mute-video');
    assert.deepEqual(wrong.opened, [['mute-video', []]]);
    assert.equal(trim.started.length + wrong.started.length, 0);
  });

  test('nothing selected, or Finder not asked: the tool opens', async () => {
    const none = make([]);
    await none.hotkeys.press('action:mute-video');
    const off = make(['/v/a.mov'], { finderOn: () => false });
    await off.hotkeys.press('action:mute-video');
    assert.deepEqual(none.opened, [['mute-video', []]]);
    assert.deepEqual(off.opened, [['mute-video', []]]);
  });

  test('a heavy run shows the panel to ask', async () => {
    const many = Array.from(
      { length: HEAVY_FILES + 1 },
      (_, at) => `/v/${at}.mov`,
    );
    const heavy = make(many);
    await heavy.hotkeys.press('action:mute-video');
    assert.equal(heavy.started.length, 0);
    assert.equal(heavy.asked.length, 1);
    // What was asked for is selected there.
    assert.deepEqual(heavy.learnt, [['video', 'mute-video', undefined]]);
  });

  test('its id names a tool and a choice, never a file', () => {
    assert.deepEqual(actionOf('action:convert-audio:mp3'), {
      key: 'convert-audio:mp3',
      toolId: 'convert-audio',
      choice: 'mp3',
    });
    for (const id of ['action:', 'action:/bin/sh', 'tool:x', 'action:a:b:c']) {
      assert.equal(actionOf(id), null, id);
    }
    // Kept with the other hotkeys.
    assert.deepEqual(
      readBindings({ 'action:mute-video': { hotkey: 'Control+Alt+M' } }, []),
      { 'action:mute-video': { hotkey: 'Control+Alt+M' } },
    );
  });
});

describe('the pill', () => {
  const area = { x: 0, y: 25, width: 1440, height: 850 };

  test('near the pointer, on its display, inside the work area', () => {
    assert.deepEqual(pillPlace({ x: 100, y: 100 }, area), { x: 118, y: 118 });
    // At the right and bottom edges: kept inside, above the pointer.
    const corner = pillPlace({ x: 1430, y: 870 }, area);
    assert.equal(corner.x, 1440 - PILL_WIDTH);
    assert.ok(corner.y + PILL_HEIGHT <= 875);
    assert.ok(corner.y < 870);
    // A second display, to the left.
    const left = pillPlace(
      { x: -1000, y: 300 },
      { x: -1920, y: 0, width: 1920, height: 1080 },
    );
    assert.ok(left.x >= -1920 && left.x + PILL_WIDTH <= 0);
  });

  test('says the run as its card does, and when it has ended', () => {
    const job = {
      id: 'r',
      toolId: 'mute-video',
      label: 'a.mov',
      title: 'Muting a.mov',
      detail: '40%',
      state: 'running' as const,
      progress: 40,
      made: 0,
    };
    assert.deepEqual(pillView(job), {
      title: 'Muting a.mov',
      detail: '40%',
      state: 'running',
      progress: 40,
    });
    assert.equal(pillEnded(pillView(job)), false);
    assert.equal(pillEnded(pillView({ ...job, state: 'done' })), true);
    assert.equal(pillEnded(null), true);
  });
});
