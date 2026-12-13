// SPDX-License-Identifier: GPL-3.0-or-later
// Kill by Name: which processes a name names, an app once with its helpers
// left out; the list, read only once its row is run; ending by hand only,
// asked twice; nothing ended by the name itself, even for one match; and
// macOS's own, another user's and Offlane's never ended. Every process and
// ending is a fake.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import type { ListView, ViewPatch } from '../../../shared/launcher/views';
import { NOT_BY_HAND } from '../../../shared/system/endProcess';
import {
  isNamed,
  MAX_NAMED,
  namedProcesses,
} from '../../../shared/system/killByName';
import type { ProcessInfo } from '../../../shared/system/processes';
import { KillByName } from '../../../src/launcher/features/killByName';
import { CARDS } from '../../../src/launcher/system/cards';
import { killFeature } from '../../../src/launcher/system/kill';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { Views } from '../../../src/launcher/views';
import type { EndNews } from '../../../src/system/endProcess';

const UID = 501;
const CORE = 900;
const NOW = new Date(2026, 11, 13, 12, 0, 0).getTime();

const proc = (
  pid: number,
  name: string,
  more: Partial<ProcessInfo> = {},
): ProcessInfo => ({
  pid,
  ppid: 1,
  uid: UID,
  started: '2026-12-13T10:00:00',
  name,
  app: null,
  isApp: false,
  script: null,
  folder: null,
  system: false,
  own: false,
  ...more,
});

const CHROME = proc(1200, 'Google Chrome', {
  app: 'Google Chrome',
  isApp: true,
});
const PROCESSES = [
  proc(CORE, 'Offlane', { own: true, app: 'Offlane', isApp: true }),
  CHROME,
  proc(1201, 'Google Chrome Helper (Renderer)', { app: 'Google Chrome' }),
  proc(2300, 'node', { script: 'server.js' }),
  proc(2301, 'node', { started: '2026-12-13T11:30:00' }),
  proc(2302, 'nodemon'),
  proc(2400, 'node', { uid: 502 }),
  proc(2500, 'node', { ppid: CORE }),
  proc(357, 'WindowServer', { uid: 88, system: true }),
  proc(2600, 'pnode'),
];

describe('which processes a name names', () => {
  test('at the start of a word of its program, app or shown name', () => {
    assert.ok(isNamed(CHROME, 'chrome'));
    assert.ok(isNamed(CHROME, 'Google Chrome'));
    assert.ok(isNamed(proc(1, 'node', { script: 'server.js' }), 'server'));
    assert.ok(!isNamed(proc(1, 'pnode'), 'node'));
    assert.ok(!isNamed(CHROME, 'rome'));
    assert.ok(!isNamed(CHROME, '  '));
  });

  test('an app once, its helpers left out; apps first', () => {
    assert.deepEqual(
      namedProcesses(PROCESSES, 'chrome').map(({ pid }) => pid),
      [1200],
    );
    assert.deepEqual(
      namedProcesses(PROCESSES, 'node').map(({ pid }) => pid),
      [2301, 2400, 2500, 2302, 2300],
    );
  });

  test('a helper whose app isn’t named is listed itself', () => {
    assert.deepEqual(
      namedProcesses(PROCESSES, 'helper').map(({ pid }) => pid),
      [1201],
    );
  });

  test('no more than the most a list shows', () => {
    const many = Array.from({ length: MAX_NAMED + 20 }, (_, at) =>
      proc(5000 + at, 'node'),
    );
    assert.equal(namedProcesses(many, 'node').length, MAX_NAMED);
  });
});

function setup(options: { read?: () => Promise<ProcessInfo[]> } = {}) {
  const pressed: [string, boolean][] = [];
  const handed: number[] = [];
  const copied: string[] = [];
  let reads = 0;
  const patches: ViewPatch[] = [];
  const tell = new Set<(news: EndNews) => void>();
  const views = new Views((patch) => patches.push(patch));
  const kill = new KillByName({
    processes: {
      withFolders: async (wanted) => {
        reads += 1;
        const all = await (options.read?.() ?? Promise.resolve(PROCESSES));
        return all.map((one) =>
          wanted(one) && one.pid === 2300 ? { ...one, folder: 'site' } : one,
        );
      },
    },
    ending: {
      listen: (listener) => {
        tell.add(listener);
        return () => tell.delete(listener);
      },
      hand: (process) => {
        handed.push(process.pid);
        return `ender:${process.pid}`;
      },
      forceOffered: (id) => pressed.filter(([one]) => one === id).length >= 2,
      press: async (id, { force = false }) => {
        pressed.push([id, force]);
        return pressed.filter(([one]) => one === id).length === 1
          ? {
              answer: { kind: 'ask', question: `End ${id}?` },
              said: {
                kind: 'done',
                hide: false,
                confirm: true,
                toast: `End ${id}?`,
              },
            }
          : {
              answer: { kind: 'ending', name: id },
              said: { kind: 'done', hide: false, toast: `Ending ${id}…` },
            };
      },
    },
    endContext: () => ({ uid: UID, ownPids: new Set([CORE]) }),
    copy: (text) => copied.push(text),
    views,
    now: () => NOW,
  });
  return {
    kill,
    pressed,
    handed,
    copied,
    patches,
    reads: () => reads,
    told: (news: EndNews) => tell.forEach((listener) => listener(news)),
  };
}

const listOf = (result: RunResult) => {
  assert.ok(result.kind === 'push' && result.view.type === 'list');
  return result.view as ListView;
};

const rowsOf = (view: ListView) =>
  Object.fromEntries(
    view.sections.map(({ title, items }) => [
      title,
      items.map(({ title: name, subtitle, actions }) => [
        name,
        subtitle,
        actions.join(' '),
      ]),
    ]),
  );

const find = (view: ListView, subtitle: string): LauncherItem => {
  const row = view.sections
    .flatMap(({ items }) => items)
    .find((item) => item.subtitle === subtitle);
  assert.ok(row);
  return row;
};

describe('the list', () => {
  test('what runs with the name; only what may be ended offers it', async () => {
    const one = setup();
    const view = listOf(await one.kill.open('node'));
    assert.equal(view.title, 'Kill by Name');
    assert.deepEqual(rowsOf(view), {
      'Apps and Processes': [
        ['node', '30 min', 'end-process copy-pid'],
        ['node', '2 h · Offlane’s own', 'copy-pid'],
        ['nodemon', '2 h', 'end-process copy-pid'],
        ['server.js', 'node · in site · 2 h', 'end-process copy-pid'],
      ],
      'macOS and Other Users': [['node', '2 h · Another user’s', 'copy-pid']],
    });
    assert.deepEqual(one.handed.sort(), [2300, 2301, 2302]);
    for (const { items } of view.sections) {
      for (const { id, source } of items) {
        assert.match(id, /^process:[0-9a-f-]{36}$/);
        assert.equal(source, 'process');
      }
    }
    // Listing ends nothing.
    assert.deepEqual(one.pressed, []);
  });

  test('a row goes once it has ended, and offers Force End once it hasn’t', async () => {
    const one = setup();
    const view = listOf(await one.kill.open('node'));
    const server = find(view, 'node · in site · 2 h');
    const items = () => {
      const patch = one.patches.at(-1);
      assert.ok(patch?.op === 'set-items');
      return patch.payload.flatMap((section) => section.items);
    };
    for (let press = 0; press < 2; press += 1) {
      await one.kill.run(
        {
          kind: 'process',
          itemId: server.id,
          action: 'end-process',
          query: '',
        },
        'panel',
      );
    }
    one.told({ kind: 'still-running', id: 'ender:2300', name: 'server.js' });
    assert.deepEqual(items().find(({ id }) => id === server.id)?.actions, [
      'end-process',
      'force-end-process',
      'copy-pid',
    ]);
    one.told({ kind: 'ended', id: 'ender:2300', name: 'server.js' });
    assert.ok(items().length > 0);
    assert.ok(items().every(({ id }) => id !== server.id));
    assert.equal(one.kill.has(server.id), false);
    // Another list's ending changes nothing here, nor one after it hid.
    const told = one.patches.length;
    one.told({ kind: 'ended', id: 'ender:9999', name: 'other' });
    one.kill.clear();
    one.told({ kind: 'ended', id: 'ender:2301', name: 'node' });
    assert.equal(one.patches.length, told);
  });

  test('read only once its row is run, which ends nothing, even for one', async () => {
    const one = setup();
    const feature = killFeature((name) => one.kill.open(name));
    const match = readPhrase(CARDS, 'killall chrome');
    assert.ok(match);
    const [row] = feature.rows(match);
    assert.equal(row.title, 'Find “chrome”');
    assert.equal(row.command, 'pgrep -l chrome');
    assert.deepEqual(row.actions, ['run']);
    assert.equal(one.reads(), 0);
    const view = listOf(await feature.run({} as never, match, row));
    assert.equal(one.reads(), 1);
    assert.deepEqual(rowsOf(view), {
      'Apps and Processes': [
        ['Google Chrome', 'App · 2 h', 'end-process copy-pid'],
      ],
    });
    assert.deepEqual(one.pressed, []);
  });

  test('says so when nothing has the name, or it can’t be read', async () => {
    const one = setup();
    assert.deepEqual(await one.kill.open('zoom.us'), {
      kind: 'done',
      hide: false,
      toast: 'Nothing called zoom.us is running',
    });
    const broken = setup({
      read: () => Promise.reject(new Error('ps ended with 1')),
    });
    const said = await broken.kill.open('node');
    assert.ok(said.kind === 'done' && !said.toast?.includes('ps'));
  });

  test('ending is asked twice, by hand only; Force End once it didn’t', async () => {
    const one = setup();
    const view = listOf(await one.kill.open('chrome'));
    const [chrome] = view.sections[0].items;
    const run = (
      action: ProcessRun['action'],
      from: 'panel' | 'hotkey' | 'link',
    ) =>
      one.kill.run(
        { kind: 'process', itemId: chrome.id, action, query: '' },
        from,
      );
    for (const from of ['link', 'hotkey'] as const) {
      assert.deepEqual(await run('end-process', from), {
        kind: 'done',
        hide: false,
        toast: NOT_BY_HAND,
      });
    }
    assert.deepEqual(one.pressed, []);
    assert.equal(one.kill.actions(chrome.id)[0].title, 'Quit App');
    const asked = await run('end-process', 'panel');
    assert.ok(asked.kind === 'done' && asked.confirm);
    await run('end-process', 'panel');
    assert.deepEqual(
      one.kill.actions(chrome.id).map(({ id, title }) => [id, title]),
      [
        ['end-process', 'Quit App'],
        ['force-end-process', 'Force Quit'],
        ['copy-pid', 'Copy Process ID'],
      ],
    );
    await run('force-end-process', 'panel');
    assert.deepEqual(one.pressed.at(-1), ['ender:1200', true]);
  });

  test('another user’s, macOS’s and Offlane’s are never ended', async () => {
    const one = setup();
    for (const name of ['node', 'windowserver', 'offlane']) {
      const view = listOf(await one.kill.open(name));
      for (const row of view.sections.flatMap(({ items }) => items)) {
        if (row.actions.includes('end-process')) continue;
        await assert.rejects(
          one.kill.run(
            {
              kind: 'process',
              itemId: row.id,
              action: 'end-process',
              query: '',
            },
            'panel',
          ),
        );
      }
    }
    const view = listOf(await one.kill.open('node'));
    const theirs = find(view, '2 h · Another user’s');
    await one.kill.run(
      { kind: 'process', itemId: theirs.id, action: 'copy-pid', query: '' },
      'link',
    );
    assert.deepEqual(one.copied, ['2400']);
    assert.deepEqual(one.pressed, []);
  });

  test('no row runs once the panel has hidden, or while it read', async () => {
    const one = setup();
    const view = listOf(await one.kill.open('chrome'));
    const [chrome] = view.sections[0].items;
    one.kill.clear();
    assert.equal(one.kill.has(chrome.id), false);
    await assert.rejects(
      one.kill.run(
        {
          kind: 'process',
          itemId: chrome.id,
          action: 'end-process',
          query: '',
        },
        'panel',
      ),
    );
    const opening = one.kill.open('node');
    one.kill.clear();
    assert.deepEqual(await opening, { kind: 'done', hide: false });
  });
});
