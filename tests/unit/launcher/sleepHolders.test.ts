// SPDX-License-Identifier: GPL-3.0-or-later
// What's Keeping My Mac Awake: holds read from fixed `pmset -g assertions`
// text, without the names apps give them; the list of who holds the Mac
// awake and for how long; ending one by hand, asked twice, never from a
// link; macOS's own never ended; and Offlane's own Don't Sleep stopped as
// its own row would. Every reading, process and ending is a fake.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import type { ListView, ViewPatch } from '../../../shared/launcher/views';
import { NOT_BY_HAND } from '../../../shared/system/endProcess';
import type { ProcessInfo } from '../../../shared/system/processes';
import {
  holdText,
  readSleepHolders,
} from '../../../shared/system/sleepHolders';
import { SleepHolders } from '../../../src/launcher/features/sleepHolders';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { awakeWhyFeature } from '../../../src/launcher/system/awakeWhy';
import { Views } from '../../../src/launcher/views';
import type { EndNews } from '../../../src/system/endProcess';

const UID = 501;
const CORE = 900;

/** What pmset printed on a Mac kept awake by a video, a build, Offlane's
 *  own Don't Sleep and macOS's sound, with the person using it. */
const PMSET = `2026-12-13 12:00:00 +0000
Assertion status system-wide:
   BackgroundTask                 1
   ApplePushServiceTask           0
   UserIsActive                   1
   PreventUserIdleDisplaySleep    1
   PreventSystemSleep             0
   ExternalMedia                  0
   PreventUserIdleSystemSleep     1
   NetworkClientActive            0
Listed by owning process:
   pid 357(WindowServer): [0x0000a8e400098a49] 00:00:12 UserIsActive named: "com.apple.iohideventsystem.queue.tickle"
\tTimeout will fire in 588 secs Action=TimeoutActionRelease
   pid 1200(Google Chrome): [0x0000a8e400098a50] 00:05:00 PreventUserIdleDisplaySleep named: "Video Wake Lock"
   pid 1200(Google Chrome): [0x0000a8e400098a51] 00:07:30 PreventUserIdleSystemSleep named: "Playing audio"
   pid 2200(caffeinate): [0x0000a8e400098a52] 02:15:00 PreventUserIdleSystemSleep named: "caffeinate command-line tool"
\tDetails: caffeinate asserting forever
\tLocalized=THE CAFFEINATE TOOL IS PREVENTING SLEEP.
   pid 2300(node): 00:00:40 PreventUserIdleSystemSleep named: "secret-plans.txt"
   pid 410(coreaudiod): [0x0000a8e400098a53] 00:07:30 PreventUserIdleSystemSleep named: "com.apple.audio.context.preventuseridlesleep"
   pid 520(backupd): [0x0000a8e400098a54] 00:01:00 BackgroundTask named: "com.apple.backupd"
   pid 9999(ended): [0x0000a8e400098a55] 00:01:00 PreventSystemSleep named: "gone"
Kernel Assertions: 0x4=USB
   id=500  level=255 0x4=USB mod=12/13/2026, 11:00 AM description=com.apple.usb.externaldevice.14100000 owner=USB3.1 Hub
Idle sleep preventers: IODisplayWrangler
`;

describe('reading pmset', () => {
  test('each holder once, what it holds, the longest held first', () => {
    assert.deepEqual(readSleepHolders(PMSET), [
      { pid: 2200, name: 'caffeinate', kinds: ['mac'], heldMs: 8_100_000 },
      {
        pid: 410,
        name: 'coreaudiod',
        kinds: ['mac'],
        heldMs: 450_000,
      },
      {
        pid: 1200,
        name: 'Google Chrome',
        kinds: ['screen', 'mac'],
        heldMs: 450_000,
      },
      { pid: 520, name: 'backupd', kinds: ['task'], heldMs: 60_000 },
      { pid: 9999, name: 'ended', kinds: ['mac'], heldMs: 60_000 },
      // From an older macOS, without the number in brackets.
      { pid: 2300, name: 'node', kinds: ['mac'], heldMs: 40_000 },
    ]);
  });

  test('never keeps the name an app gives its hold', () => {
    const kept = JSON.stringify(readSleepHolders(PMSET));
    assert.ok(!kept.includes('secret-plans'));
    assert.ok(!kept.includes('Video Wake Lock'));
  });

  test('nothing from text that isn’t pmset’s', () => {
    assert.deepEqual(readSleepHolders(''), []);
    assert.deepEqual(
      readSleepHolders('   pid 12(x): 00:00:01 PreventSystemSleep named: ""'),
      [],
    );
  });

  test('in words', () => {
    assert.equal(holdText(['screen', 'mac']), 'Keeps the screen on');
    assert.equal(holdText(['mac']), 'Keeps the Mac awake');
    assert.equal(holdText(['task']), 'Finishing a task');
  });
});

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

const PROCESSES = [
  proc(CORE, 'Offlane', { own: true }),
  proc(1200, 'Google Chrome', { app: 'Google Chrome', isApp: true }),
  proc(2200, 'caffeinate', { ppid: CORE }),
  proc(2000, 'Terminal', { app: 'Terminal', isApp: true }),
  proc(2100, 'zsh', { ppid: 2000 }),
  proc(2300, 'node', { script: 'build.js', folder: 'site', ppid: 2100 }),
  proc(410, 'coreaudiod', { uid: 202, system: true }),
  proc(520, 'backupd', { uid: 0, system: true }),
];

function setup(
  options: { awake?: boolean; read?: () => Promise<string> } = {},
) {
  const pressed: [string, boolean][] = [];
  const handed: number[] = [];
  const copied: string[] = [];
  let sleptAgain = 0;
  let reads = 0;
  const patches: ViewPatch[] = [];
  const tell = new Set<(news: EndNews) => void>();
  const views = new Views((patch) => patches.push(patch));
  const holders = new SleepHolders({
    readHolders: async () => {
      reads += 1;
      return readSleepHolders(await (options.read?.() ?? PMSET));
    },
    processes: { list: async () => PROCESSES },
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
    staysAwake: () => options.awake ?? true,
    letSleep: async () => {
      sleptAgain += 1;
      return { kind: 'done', hide: false, toast: 'Your Mac can sleep again' };
    },
    copy: (text) => copied.push(text),
    views,
  });
  return {
    holders,
    views,
    pressed,
    handed,
    copied,
    patches,
    told: (news: EndNews) => tell.forEach((listener) => listener(news)),
    reads: () => reads,
    sleptAgain: () => sleptAgain,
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

const find = (view: ListView, title: string): LauncherItem => {
  const row = view.sections
    .flatMap(({ items }) => items)
    .find((item) => item.title === title);
  assert.ok(row);
  return row;
};

describe('the list', () => {
  test('who holds the Mac awake, for how long; macOS’s apart', async () => {
    const one = setup();
    const view = listOf(await one.holders.open());
    assert.equal(view.title, 'What’s Keeping My Mac Awake');
    assert.deepEqual(rowsOf(view), {
      'Apps and Processes': [
        [
          'Don’t Sleep',
          'Offlane · Keeps the Mac awake · for 2 h',
          'end-process',
        ],
        [
          'Google Chrome',
          'Keeps the screen on · for 7 min',
          'end-process copy-pid',
        ],
        [
          'build.js',
          'Keeps the Mac awake · for 40 s · started by Terminal',
          'end-process copy-pid',
        ],
      ],
      macOS: [
        ['coreaudiod', 'Keeps the Mac awake · for 7 min', 'copy-pid'],
        ['backupd', 'Finishing a task · for 1 min', 'copy-pid'],
      ],
    });
    // Only what may be ended is handed to the ender.
    assert.deepEqual(one.handed.sort(), [1200, 2300]);
    for (const { items } of view.sections) {
      for (const { id, source } of items) {
        assert.match(id, /^process:[0-9a-f-]{36}$/);
        assert.equal(source, 'process');
      }
    }
  });

  test('a row goes once what it was has ended', async () => {
    const one = setup();
    const view = listOf(await one.holders.open());
    const build = find(view, 'build.js');
    one.told({ kind: 'ended', id: 'ender:2300', name: 'build.js' });
    const patch = one.patches.at(-1);
    assert.ok(patch?.op === 'set-items');
    assert.deepEqual(
      patch.payload.flatMap(({ items }) => items.map(({ title }) => title)),
      ['Don’t Sleep', 'Google Chrome', 'coreaudiod', 'backupd'],
    );
    assert.equal(one.holders.has(build.id), false);
  });

  test('read only once run, through the phrase’s row', async () => {
    const one = setup();
    const feature = awakeWhyFeature(() => one.holders.open());
    const [row] = feature.rows({
      card: 'awake-why',
      text: 'why won’t my mac sleep',
    } as never);
    assert.equal(row.command, 'pmset -g assertions');
    assert.equal(one.reads(), 0);
    await feature.run({} as never, {} as never, row);
    assert.equal(one.reads(), 1);
  });

  test('says so when nothing holds it, or it can’t be read', async () => {
    const none = setup({ read: async () => 'Listed by owning process:\n' });
    assert.deepEqual(await none.holders.open(), {
      kind: 'done',
      hide: false,
      toast: 'Nothing is keeping your Mac awake',
    });
    const broken = setup({
      read: () => Promise.reject(new Error('pmset ended with 1')),
    });
    const said = await broken.holders.open();
    assert.ok(said.kind === 'done' && !said.toast?.includes('pmset'));
  });

  test('ending is asked twice, by hand only; Force End once it didn’t', async () => {
    const one = setup();
    const view = listOf(await one.holders.open());
    const chrome = find(view, 'Google Chrome');
    const run = (
      action: ProcessRun['action'],
      from: 'panel' | 'hotkey' | 'link',
    ) =>
      one.holders.run(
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
    assert.equal(one.holders.actions(chrome.id)[0].title, 'Quit App');
    const asked = await run('end-process', 'panel');
    assert.ok(asked.kind === 'done' && asked.confirm);
    await run('end-process', 'panel');
    assert.deepEqual(
      one.holders.actions(chrome.id).map(({ id, title }) => [id, title]),
      [
        ['end-process', 'Quit App'],
        ['force-end-process', 'Force Quit'],
        ['copy-pid', 'Copy Process ID'],
      ],
    );
    await run('force-end-process', 'panel');
    assert.deepEqual(one.pressed.at(-1), ['ender:1200', true]);
  });

  test('macOS’s own is never ended', async () => {
    const one = setup();
    const view = listOf(await one.holders.open());
    const audio = find(view, 'coreaudiod');
    await assert.rejects(
      one.holders.run(
        { kind: 'process', itemId: audio.id, action: 'end-process', query: '' },
        'panel',
      ),
    );
    await one.holders.run(
      { kind: 'process', itemId: audio.id, action: 'copy-pid', query: '' },
      'link',
    );
    assert.deepEqual(one.copied, ['410']);
    assert.deepEqual(one.pressed, []);
  });

  test('Offlane’s own Don’t Sleep is let go as its own row would', async () => {
    const one = setup();
    const view = listOf(await one.holders.open());
    const own = find(view, 'Don’t Sleep');
    assert.deepEqual(
      one.holders.actions(own.id).map(({ title }) => title),
      ['Let the Mac Sleep Again'],
    );
    const run = (from: 'panel' | 'link') =>
      one.holders.run(
        { kind: 'process', itemId: own.id, action: 'end-process', query: '' },
        from,
      );
    assert.deepEqual(await run('link'), {
      kind: 'done',
      hide: false,
      toast: NOT_BY_HAND,
    });
    assert.equal(one.sleptAgain(), 0);
    const done = await run('panel');
    assert.ok(done.kind === 'done' && done.pop);
    assert.equal(one.sleptAgain(), 1);
    assert.deepEqual(one.pressed, []);
  });

  test('a caffeinate of Offlane’s while Don’t Sleep is off is never ended', async () => {
    const one = setup({ awake: false });
    const view = listOf(await one.holders.open());
    const its = find(view, 'caffeinate');
    assert.deepEqual(its.actions, ['copy-pid']);
  });

  test('no row runs once the panel has hidden', async () => {
    const one = setup();
    const view = listOf(await one.holders.open());
    const chrome = find(view, 'Google Chrome');
    one.holders.clear();
    assert.equal(one.holders.has(chrome.id), false);
    await assert.rejects(
      one.holders.run(
        {
          kind: 'process',
          itemId: chrome.id,
          action: 'end-process',
          query: '',
        },
        'panel',
      ),
    );
  });

  test('hidden while it read: nothing is handed out', async () => {
    const one = setup();
    const opening = one.holders.open();
    one.holders.clear();
    assert.deepEqual(await opening, { kind: 'done', hide: false });
    assert.deepEqual(one.handed, []);
  });
});
