// SPDX-License-Identifier: GPL-3.0-or-later
// Don't Sleep's Until Something Finishes: which processes are commands
// running in a terminal, newest first; the open apps; and keeping the Mac
// awake until one ends, only while it is still the one listed. Every
// process and app is a fake, and nothing is kept awake.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { AwakeRequest } from '../../../src/launcher/features/awake';
import { UntilFinished } from '../../../src/launcher/features/untilFinished';
import { Views } from '../../../src/launcher/views';
import type { RunDone } from '../../../shared/launcher/types';
import type { ProcessInfo } from '../../../shared/system/processes';
import {
  MAX_COMMANDS,
  openApps,
  terminalCommands,
} from '../../../shared/system/untilFinished';

const UID = 501;

const made = (
  pid: number,
  ppid: number,
  name: string,
  extra: Partial<ProcessInfo> = {},
): ProcessInfo => ({
  pid,
  ppid,
  uid: UID,
  started: '2026-12-13T12:00:00',
  name,
  app: null,
  isApp: false,
  script: null,
  folder: null,
  system: false,
  own: false,
  terminal: true,
  ...extra,
});

/** Terminal with two tabs: npm running a build (and the node it started),
 *  and a long copy started later; tmux; a root shell's command; an
 *  editor's terminal; and an app. */
const PROCESSES: ProcessInfo[] = [
  made(1, 0, 'launchd', { uid: 0, system: true }),
  made(500, 1, 'Terminal', { app: 'Terminal', isApp: true }),
  made(510, 500, 'login', { uid: 0, system: true }),
  made(600, 510, 'zsh'),
  made(601, 600, 'node', {
    script: 'npm-cli.js',
    started: '2026-12-13T13:10:00',
  }),
  made(602, 601, 'node', { script: 'build.js' }),
  made(610, 510, '-zsh'),
  made(611, 610, 'cp', { started: '2026-12-13T13:30:00' }),
  made(620, 610, 'tmux'),
  made(630, 610, 'zsh'),
  made(700, 1, 'Code Helper', { app: 'Visual Studio Code' }),
  made(701, 700, 'zsh'),
  made(702, 701, 'cargo', { started: '2026-12-13T11:00:00' }),
  made(800, 1, 'bash', { uid: 0 }),
  made(801, 800, 'make', { uid: 0 }),
  made(900, 1, 'Final Cut Pro', { app: 'Final Cut Pro', isApp: true }),
];

describe('what can be waited for', () => {
  test('commands a shell started, newest first, never a shell or its holders', () => {
    // The login shell's name is read as "zsh" by the reader; here it is
    // the program as named.
    const all = PROCESSES.map((one) =>
      one.name === '-zsh' ? { ...one, name: 'zsh' } : one,
    );
    assert.deepEqual(
      terminalCommands(all, UID).map(({ pid }) => pid),
      [611, 601, 702],
    );
  });

  test('not what an app runs in a shell out of sight', () => {
    const hidden = made(3000, 600, 'git', { terminal: undefined });
    assert.ok(
      !terminalCommands([...PROCESSES, hidden], UID).some(
        ({ pid }) => pid === 3000,
      ),
    );
  });

  test('only so many', () => {
    const many = Array.from({ length: MAX_COMMANDS + 5 }, (_, at) =>
      made(2000 + at, 600, 'sleep'),
    );
    assert.equal(
      terminalCommands([...PROCESSES, ...many], UID).length,
      MAX_COMMANDS,
    );
  });

  test('apps by name, not Offlane’s, each once', () => {
    assert.deepEqual(
      openApps(
        [
          {
            pid: 900,
            bundleId: 'com.apple.FinalCut',
            path: '/Applications/Final Cut Pro.app',
          },
          {
            pid: 950,
            bundleId: 'app.offlane',
            path: '/Applications/Offlane.app',
          },
          {
            pid: 960,
            bundleId: 'com.apple.Safari',
            path: '/Applications/Safari.app',
          },
          {
            pid: 960,
            bundleId: 'com.apple.Safari',
            path: '/Applications/Safari.app',
          },
          { pid: 970, bundleId: 'x', path: '' },
        ],
        'app.offlane',
      ),
      [
        { pid: 900, name: 'Final Cut Pro' },
        { pid: 960, name: 'Safari' },
      ],
    );
  });
});

function setup() {
  let processes = PROCESSES.map((one) =>
    one.name === '-zsh' ? { ...one, name: 'zsh' } : one,
  );
  const reads: string[] = [];
  const asked: AwakeRequest[] = [];
  const views = new Views(() => {});
  const until = new UntilFinished({
    processes: {
      list: async () => {
        reads.push('ps');
        return processes;
      },
      folders: async (pids) => {
        reads.push(`lsof ${pids.join(',')}`);
        return new Map([[601, 'offlane-web']]);
      },
    },
    runningApps: () => [
      {
        pid: 900,
        bundleId: 'com.apple.FinalCut',
        path: '/Applications/Final Cut Pro.app',
      },
    ],
    ownBundleId: 'app.offlane',
    uid: UID,
    stayAwake: (request): RunDone => {
      asked.push(request);
      return { kind: 'done', hide: false, toast: 'Awake' };
    },
    views,
    now: () => new Date(2026, 11, 13, 14, 0, 0).getTime(),
  });
  return {
    until,
    reads,
    asked,
    set: (next: ProcessInfo[]) => {
      processes = next;
    },
  };
}

describe('the list', () => {
  test('reads nothing until it opens; then commands, with folders, and apps', async () => {
    const one = setup();
    assert.deepEqual(one.reads, []);
    const pushed = await one.until.open();
    assert.ok(pushed.kind === 'push' && pushed.view.type === 'list');
    assert.deepEqual(one.reads, ['ps', 'lsof 611,601,702']);
    const [commands, apps] = pushed.view.sections;
    assert.deepEqual(
      commands.items.map(({ title, subtitle }) => [title, subtitle]),
      [
        ['cp', 'running 30 min'],
        ['npm', 'offlane-web · running 50 min'],
        ['cargo', 'running 3 h'],
      ],
    );
    assert.deepEqual(
      apps.items.map(({ title }) => title),
      ['Final Cut Pro'],
    );
    assert.equal(commands.items[0].command, 'caffeinate -di -w 611');
  });

  test('keeps the Mac awake until the one chosen ends', async () => {
    const one = setup();
    const pushed = await one.until.open();
    assert.ok(pushed.kind === 'push' && pushed.view.type === 'list');
    const [commands, apps] = pushed.view.sections;
    const npm = commands.items[1].id;
    assert.equal(one.until.actions(npm)[0].title, 'Don’t Sleep Until It Ends');
    assert.equal(
      one.until.actions(apps.items[0].id)[0].title,
      'Don’t Sleep Until It Quits',
    );
    const done = await one.until.run({
      kind: 'process',
      itemId: npm,
      action: 'stay-awake-until',
      query: '',
    });
    assert.deepEqual(done, {
      kind: 'done',
      hide: false,
      toast: 'Awake',
      pop: true,
    });
    await one.until.run({
      kind: 'process',
      itemId: apps.items[0].id,
      action: 'stay-awake-until',
      query: '',
    });
    assert.deepEqual(one.asked, [
      { app: { pid: 601, name: 'npm' } },
      { app: { pid: 900, name: 'Final Cut Pro' } },
    ]);
  });

  test('not for one that has ended, or whose number is another’s now', async () => {
    const one = setup();
    const pushed = await one.until.open();
    assert.ok(pushed.kind === 'push' && pushed.view.type === 'list');
    const [cp, npm] = pushed.view.sections[0].items;
    one.set([
      ...PROCESSES.filter(({ pid }) => pid !== 611 && pid !== 601),
      made(601, 600, 'python3', { started: '2026-12-13T13:59:00' }),
    ]);
    for (const row of [cp, npm]) {
      const done = await one.until.run({
        kind: 'process',
        itemId: row.id,
        action: 'stay-awake-until',
        query: '',
      });
      assert.equal(
        done.kind === 'done' && done.toast,
        'That has ended already',
      );
    }
    assert.deepEqual(one.asked, []);
  });

  test('no row runs once the panel has hidden', async () => {
    const one = setup();
    const pushed = await one.until.open();
    assert.ok(pushed.kind === 'push' && pushed.view.type === 'list');
    const id = pushed.view.sections[0].items[0].id;
    one.until.clear();
    assert.equal(one.until.has(id), false);
    await assert.rejects(
      one.until.run({
        kind: 'process',
        itemId: id,
        action: 'stay-awake-until',
        query: '',
      }),
    );
  });

  test('hidden while it read: nothing is handed out', async () => {
    const one = setup();
    const opening = one.until.open();
    one.until.clear();
    assert.deepEqual(await opening, { kind: 'done', hide: false });
  });

  test('opened again: only the list open now runs', async () => {
    const one = setup();
    const first = await one.until.open();
    assert.ok(first.kind === 'push' && first.view.type === 'list');
    const old = first.view.sections[0].items[0].id;
    await one.until.open();
    assert.equal(one.until.has(old), false);
  });
});
