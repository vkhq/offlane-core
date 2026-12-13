// SPDX-License-Identifier: GPL-3.0-or-later
// What's Using This: the arguments `lsof` is given, the path never read as
// a flag; what it printed, from fixed texts; the rows offered for what is
// held; and the view, which opens at once, names each process from the
// process list, and ends one only when pressed twice in the panel, never
// for what may not be ended. lsof and the processes are fakes: nothing
// here reads or ends a real process.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import type { GridCell, ViewPatch } from '../../../shared/launcher/views';
import type { EndFrom } from '../../../shared/system/endProcess';
import {
  diskListable,
  inUseArgs,
  inUseKindOf,
  readInUse,
} from '../../../shared/system/inUse';
import type { ProcessInfo } from '../../../shared/system/processes';
import { WhatsUsing } from '../../../src/launcher/features/whatsUsing';
import { CARDS } from '../../../src/launcher/system/cards';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { whatsUsingFeature } from '../../../src/launcher/system/whatsUsing';
import { Views } from '../../../src/launcher/views';
import type { EndNews } from '../../../src/system/endProcess';
import type { RunProgram } from '../../../src/system/processes';

describe('asking lsof', () => {
  test('the path after its option, never as a flag', () => {
    assert.deepEqual(inUseArgs('file', '/Users/a/x.mov'), [
      '-F',
      'p',
      '-w',
      '--',
      '/Users/a/x.mov',
    ]);
    assert.deepEqual(inUseArgs('folder', '/Users/a/Work'), [
      '-F',
      'p',
      '-w',
      '+D',
      '/Users/a/Work',
    ]);
    assert.deepEqual(inUseArgs('disk', '/Volumes/Card'), [
      '-F',
      'p',
      '-w',
      '+f',
      '--',
      '/Volumes/Card',
    ]);
    assert.equal(inUseArgs('file', '-x'), null);
    assert.equal(inUseArgs('file', 'x'), null);
  });

  test('only the process numbers it printed, each once', () => {
    assert.deepEqual(
      readInUse('p812\nfcwd\nn/Volumes/Card\np90\np812\nc secret\n'),
      [812, 90],
    );
    assert.deepEqual(readInUse(''), []);
  });

  test('a disk is a folder right in /Volumes', () => {
    assert.equal(inUseKindOf('/Volumes/Card', true), 'disk');
    assert.equal(inUseKindOf('/Volumes/Card/DCIM', true), 'folder');
    assert.equal(inUseKindOf('/Users/a/x.mov', false), 'file');
    assert.equal(diskListable('Card'), true);
    assert.equal(diskListable('.Trashes'), false);
    assert.equal(diskListable('com.apple.TimeMachine.localsnapshots'), false);
  });

  test('its phrases are read as its card', () => {
    for (const text of ['what’s using this', "disk won't eject", 'lsof']) {
      assert.equal(readPhrase(CARDS, text, 'en-GB')?.card, 'whats-using');
    }
  });
});

describe('the rows', () => {
  test('each file held, a disk and one to choose; a disk first for an eject', () => {
    const feature = whatsUsingFeature({
      held: () => ['/Users/a/x.mov'],
      choose: async () => null,
      openPath: async () => ({ kind: 'done', hide: false }),
      openDisks: async () => ({ kind: 'done', hide: false }),
    });
    const match = (phrase: string) => ({
      card: 'whats-using',
      phrase,
      blanks: {},
    });
    assert.deepEqual(
      feature.rows(match('what is using this')).map(({ title }) => title),
      [
        'What’s Using x.mov',
        'What’s Using a Disk…',
        'What’s Using a File or Folder…',
      ],
    );
    assert.equal(
      feature.rows(match("disk won't eject"))[0].title,
      'What’s Using a Disk…',
    );
  });
});

const proc = (over: Partial<ProcessInfo>): ProcessInfo => ({
  pid: 1,
  ppid: 1,
  uid: 501,
  started: '2026-12-13T10:00:00',
  name: 'x',
  app: null,
  isApp: false,
  script: null,
  folder: null,
  system: false,
  own: false,
  ...over,
});

const PROCESSES: ProcessInfo[] = [
  proc({
    pid: 812,
    name: 'Preview',
    app: 'Preview',
    isApp: true,
    system: true,
  }),
  proc({ pid: 90, name: 'node', script: 'server.js' }),
  proc({ pid: 91, name: 'node', script: 'server.js' }),
  proc({ pid: 5, name: 'mds', uid: 0, system: true }),
];

function setup(stdout = 'p812\np90\np91\np5\n', code = 0) {
  const patches: ViewPatch[] = [];
  const asked: string[][] = [];
  const pressed: { id: string; from: EndFrom }[] = [];
  const handed = new Set<number>();
  const tell = new Set<(news: EndNews) => void>();
  const run: RunProgram = async (file, args) => {
    assert.equal(file, '/usr/sbin/lsof');
    asked.push([...args]);
    return { stdout, code };
  };
  const list = new WhatsUsing({
    run,
    processes: { list: async () => PROCESSES },
    ending: {
      listen: (listener) => {
        tell.add(listener);
        return () => tell.delete(listener);
      },
      hand: (process) => {
        handed.add(process.pid);
        return `ender-${process.pid}`;
      },
      press: async (id, { from }) => {
        pressed.push({ id, from });
        return {
          answer: { kind: 'ask', question: 'Press again to end node' },
          said: { kind: 'done', hide: false, confirm: true, toast: 'asked' },
        };
      },
      forceOffered: () => false,
    },
    endContext: () => ({ uid: 501, ownPids: new Set([4000]) }),
    disks: async () => ['/Volumes/Card'],
    isFolder: async (where) => (where.startsWith('/gone') ? null : false),
    copy: () => {},
    views: new Views((patch) => patches.push(patch)),
    now: () => Date.parse('2026-12-13T12:00:00'),
  });
  return {
    list,
    patches,
    asked,
    pressed,
    handed,
    told: (news: EndNews) => tell.forEach((listener) => listener(news)),
  };
}

const settle = async () => {
  for (let at = 0; at < 10; at += 1) {
    await new Promise((done) => setImmediate(done));
  }
};

const cellsOf = (patches: ViewPatch[]): GridCell[] => {
  const last = patches.at(-1);
  assert.ok(last?.op === 'set-cells');
  return last.payload[0].cells;
};

const press = (
  list: WhatsUsing,
  cell: GridCell,
  action: ProcessRun['action'],
  from: EndFrom = 'panel',
) => list.run({ itemId: cell.id, action, query: '' } as ProcessRun, from);

describe('the view', () => {
  test('opens at once, then names each process from the process list', async () => {
    const one = setup();
    const pushed = (await one.list.openPath('/Users/a/x.mov')) as RunResult;
    assert.ok(pushed.kind === 'push' && pushed.view.type === 'grid');
    assert.equal(pushed.view.title, 'What’s Using x.mov');
    assert.equal(pushed.view.empty, 'Looking for what has it open…');
    await settle();
    assert.deepEqual(one.asked, [['-F', 'p', '-w', '--', '/Users/a/x.mov']]);
    const cells = cellsOf(one.patches);
    assert.deepEqual(
      cells.map(({ title, bar }) => [title, bar?.columns[0]]),
      [
        ['Preview', 'App · 2 h · Part of macOS'],
        ['mds', 'Process · 2 h · Part of macOS'],
        ['server.js', 'Process · 2 h · Number 90'],
        ['server.js', 'Process · 2 h · Number 91'],
      ],
    );
    // Only what may be ended is handed to the ender.
    assert.deepEqual([...one.handed].sort(), [90, 91]);
    assert.equal(cells[0].keys?.[0].action, 'copy-pid');
    assert.equal(cells[2].keys?.[0].action, 'end-process');
  });

  test('ends only for a press in the panel, through the ender', async () => {
    const one = setup();
    await one.list.openPath('/Users/a/x.mov');
    await settle();
    const node = cellsOf(one.patches)[2];
    for (const from of ['link', 'hotkey', 'script', 'ai'] as const) {
      const said = await press(one.list, node, 'end-process', from);
      assert.equal(
        said.kind === 'done' && said.toast,
        'Processes can only be ended from the launcher',
      );
    }
    assert.deepEqual(one.pressed, []);
    await press(one.list, node, 'end-process');
    assert.deepEqual(one.pressed, [{ id: 'ender-90', from: 'panel' }]);
    await assert.rejects(
      press(one.list, cellsOf(one.patches)[0], 'end-process'),
    );
  });

  test('a row goes once it has ended, and the last says nothing has it', async () => {
    const one = setup('p90\np91\n');
    await one.list.openPath('/Users/a/x.mov');
    await settle();
    const [first, second] = cellsOf(one.patches);
    one.told({ kind: 'still-running', id: 'ender-90', name: 'server.js' });
    assert.ok(one.list.has(first.id));
    one.told({ kind: 'ended', id: 'ender-90', name: 'server.js' });
    assert.deepEqual(
      cellsOf(one.patches).map(({ id }) => id),
      [second.id],
    );
    assert.equal(one.list.has(first.id), false);
    one.told({ kind: 'ended', id: 'ender-91', name: 'server.js' });
    const last = one.patches.at(-1);
    assert.ok(last?.op === 'replace' && last.payload.type === 'grid');
    assert.equal(last.payload.empty, 'Nothing of yours has it open');
  });

  test('nothing found says so', async () => {
    const one = setup('', 1);
    await one.list.openPath('/Users/a/x.mov');
    await settle();
    const last = one.patches.at(-1);
    assert.ok(last?.op === 'replace' && last.payload.type === 'grid');
    assert.equal(last.payload.empty, 'Nothing of yours has it open');
  });

  test('a disk is chosen from a list, and asked of as a disk', async () => {
    const one = setup('p90\n');
    const disks = await one.list.openDisks();
    assert.ok(disks.kind === 'push' && disks.view.type === 'list');
    const [card] = disks.view.sections[0].items;
    assert.equal(card.title, 'Card');
    await one.list.run(
      { itemId: card.id, action: 'run', query: '' } as ProcessRun,
      'panel',
    );
    await settle();
    assert.deepEqual(one.asked, [
      ['-F', 'p', '-w', '+f', '--', '/Volumes/Card'],
    ]);
  });

  test('a read that ends after the panel hid is dropped', async () => {
    const one = setup();
    await one.list.openPath('/Users/a/x.mov');
    one.list.clear();
    await settle();
    assert.equal(
      one.patches.some(({ op }) => op === 'set-cells'),
      false,
    );
  });

  test('a file that has gone says so', async () => {
    const one = setup();
    const said = await one.list.openPath('/gone/x.mov');
    assert.equal(
      said.kind === 'done' && said.toast,
      'x.mov isn’t there any more',
    );
  });
});
