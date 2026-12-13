// SPDX-License-Identifier: GPL-3.0-or-later
// Top in the launcher: `ps`'s use read from fixed text, the board's reading
// joined to it, an app and its helpers as one, the map's blocks and the
// lists' bars, the order held still after a key, and the reading shared
// only while the view is open: it stops when the view closes and when the
// panel hides. Quitting is asked twice, and only from the panel. Every
// reading, process and ending is a fake.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { HOLD_ORDER_MS } from '../../../shared/launcher/holdOrder';
import {
  TOP_FILTER,
  topCell,
  topCells,
  topEndable,
  topModeOf,
  topOffers,
  topOrder,
} from '../../../shared/launcher/topView';
import type { RunResult } from '../../../shared/launcher/types';
import type { GridCell, ViewPatch } from '../../../shared/launcher/views';
import { NOT_BY_HAND } from '../../../shared/system/endProcess';
import type { ProcessInfo } from '../../../shared/system/processes';
import type { ProcessUsage } from '../../../shared/system/readings';
import {
  groupTop,
  readPsUsage,
  type TopGroup,
  topProcesses,
} from '../../../shared/system/top';
import type { HeldProcess } from '../../../shared/system/holds';
import {
  HOLD_BY_HAND,
  TOP_WATCHER,
  TopList,
} from '../../../src/launcher/features/top';
import { Holds } from '../../../src/launcher/system/holds';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { Views } from '../../../src/launcher/views';
import type { LiveProcesses } from '../../../src/system/activity';

const UID = 501;

/** What `ps -axww -o pid=,uid=,pcpu=,rss=,comm=` printed: macOS's window
 *  server, a root daemon, Chrome's helper again (the board has it), and
 *  a program whose path has spaces. */
const PS = [
  '  150    88  20.5  58368 /System/Library/PrivateFrameworks/SkyLight.framework/Resources/WindowServer',
  '  301     0   0.0   4096 /usr/libexec/logd',
  ' 1201   501  10.0 102400 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper',
  ' 1400   501   3.0  20480 /Users/me/My Tools/run server',
  'garbage line',
  '',
].join('\n');

const usage = (
  pid: number,
  path: string,
  cpuNs: number,
  memory: number,
  energyNj: number | null = null,
): ProcessUsage => ({
  pid,
  name: path.split('/').at(-1) ?? '',
  path,
  cpuNs,
  memory,
  energyNj,
});

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const HELPER =
  '/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper';
const CODE = '/Applications/Visual Studio Code.app/Contents/MacOS/Electron';
const OFFLANE = '/Applications/Offlane.app/Contents/MacOS/Offlane';

/** The board's reading two seconds apart: Chrome busy, Code less, node new
 *  since the reading before, and Offlane itself. */
const LIVE: LiveProcesses = {
  before: [
    usage(1200, CHROME, 1e9, 0, 1e9),
    usage(1201, HELPER, 2e9, 0, 0),
    usage(1300, CODE, 5e9, 0, 0),
    usage(1500, OFFLANE, 0, 0, 0),
  ],
  after: [
    usage(1200, CHROME, 1.4e9, 900e6, 3e9),
    usage(1201, HELPER, 2.6e9, 1000e6, 1e9),
    usage(1300, CODE, 5.2e9, 2400e6, 1e9),
    usage(1350, '/opt/homebrew/bin/node', 0.1e9, 80e6, null),
    usage(1500, OFFLANE, 0.02e9, 150e6, 0),
  ],
  span: 2000,
};

const reading = (ps = readPsUsage(PS)) =>
  topProcesses({
    ...LIVE,
    ps,
    uid: UID,
    ownApps: ['/Applications/Offlane.app'],
  });

describe('the readings', () => {
  test('ps’s use, a program with spaces in its path too', () => {
    assert.deepEqual(
      readPsUsage(PS).map(({ pid, uid, cpu, memory, program }) => [
        pid,
        uid,
        cpu,
        memory,
        program.split('/').at(-1),
      ]),
      [
        [150, 88, 0.205, 58368 * 1024, 'WindowServer'],
        [301, 0, 0, 4096 * 1024, 'logd'],
        [1201, 501, 0.1, 102400 * 1024, 'Google Chrome Helper'],
        [1400, 501, 0.03, 20480 * 1024, 'run server'],
      ],
    );
  });

  test('the person’s own from the board, over its span; the rest from ps', () => {
    const all = reading();
    const by = new Map(all.map((one) => [one.pid, one]));
    assert.equal(all.length, 8);
    // The board's figure, not ps's, for a process both have.
    assert.equal(by.get(1201)?.cpu, 0.3);
    assert.equal(by.get(1200)?.energy, 1);
    // New since the reading before: from nothing.
    assert.equal(by.get(1350)?.cpu, 0.05);
    assert.equal(by.get(150)?.system, true);
    assert.equal(by.get(150)?.mine, false);
    assert.equal(by.get(1500)?.own, true);
    assert.equal(by.get(1400)?.name, 'run server');
  });

  test('an app run from a copy of itself, and a file named by its version', () => {
    const clone =
      '/private/var/folders/f0/x/X/com.google.Chrome.code_sign_clone/code_sign_clone.D/Google Chrome.app.bundle/Contents/MacOS/Google Chrome';
    const all = topProcesses({
      before: null,
      after: [
        usage(1200, clone, 0, 900e6),
        usage(1201, HELPER, 0, 1000e6),
        usage(1600, '/Users/me/.local/share/tool/versions/2.1.332', 0, 300e6),
      ],
      span: 2000,
      ps: readPsUsage(
        `1200 501 1.0 1 ${CHROME}\n1201 501 1.0 1 ${HELPER}\n1600 501 1.0 1 tool --token=x\n`,
      ),
      uid: UID,
      ownApps: [],
    });
    const groups = groupTop(all);
    assert.deepEqual(
      groups.map(({ key, name, mainPid }) => [key, name, mainPid]),
      [
        ['app:Google Chrome', 'Google Chrome', 1200],
        ['pid:1600', 'tool', 1600],
      ],
    );
  });

  test('an app and its helpers are one; a process in no app is apart', () => {
    const groups = new Map(groupTop(reading()).map((one) => [one.key, one]));
    const chrome = groups.get('app:Google Chrome');
    assert.ok(chrome);
    assert.equal(chrome.count, 2);
    assert.equal(chrome.mainPid, 1200);
    assert.equal(chrome.memory, 1900e6);
    assert.equal(chrome.appPath, '/Applications/Google Chrome.app');
    assert.equal(topEndable(chrome), true);
    assert.equal(groups.get('pid:150')?.system, true);
    assert.equal(topEndable(groups.get('pid:150') as TopGroup), false);
    assert.equal(topEndable(groups.get('app:Offlane') as TopGroup), false);
    assert.equal(topEndable(groups.get('pid:301') as TopGroup), false);
    // Every process apart, for All Processes.
    assert.equal(groupTop(reading(), true).length, 8);
  });

  test('each choice’s order, and energy only where it is kept', () => {
    const groups = groupTop(reading());
    assert.deepEqual(
      topOrder(groups, 'cpu')
        .slice(0, 3)
        .map(({ name }) => name),
      ['Google Chrome', 'WindowServer', 'Visual Studio Code'],
    );
    assert.equal(topOrder(groups, 'map')[0].name, 'Visual Studio Code');
    assert.deepEqual(
      topOrder(groups, 'energy').map(({ name }) => name),
      ['Google Chrome', 'Visual Studio Code'],
    );
    // A name is looked for among all of them, however small.
    const many = Array.from({ length: 300 }, (_, at) => ({
      ...groups[0],
      key: `pid:${5000 + at}`,
      name: at === 299 ? 'tiny' : `big ${at}`,
      memory: at === 299 ? 1 : 1e9,
    }));
    assert.ok(topOrder(many, 'map').every(({ name }) => name !== 'tiny'));
    assert.deepEqual(
      topOrder(many, 'map', 'tiny').map(({ name }) => name),
      ['tiny'],
    );
    assert.equal(topModeOf('energy'), 'energy');
    assert.equal(topModeOf('nonsense'), 'map');
    assert.equal(TOP_FILTER.value, 'map');
  });

  test('a block and a bar, and what each may do', () => {
    const groups = new Map(groupTop(reading()).map((one) => [one.key, one]));
    const chrome = groups.get('app:Google Chrome') as TopGroup;
    const offers = topOffers(chrome, true);
    assert.deepEqual(offers.slice(0, 3), [
      'switch-to-app',
      'open-activity-board',
      'end-process',
    ]);
    const cell = topCell(chrome, { id: 'x', mode: 'cpu', offers, most: 0.6 });
    assert.deepEqual(cell.block, {
      weight: 1900e6,
      heat: 0.5,
      lines: ['Google Chrome', '1.9 GB · 50%'],
    });
    assert.deepEqual(cell.bar, {
      share: 0.5 / 0.6,
      columns: ['50%', '1.9 GB', '2 processes'],
    });
    assert.deepEqual(
      cell.keys?.map(({ keys, action, label }) => [
        keys.join(''),
        action,
        label,
      ]),
      [
        ['↵', 'switch-to-app', 'Show App'],
        ['⌘⌫', 'end-process', 'Quit'],
      ],
    );
    assert.equal(cell.command, 'top -o cpu');
    const server = groups.get('pid:150') as TopGroup;
    const its = topOffers(server, topEndable(server));
    assert.ok(!its.includes('end-process'));
    assert.deepEqual(
      topCell(server, { id: 'y', mode: 'memory', offers: its, most: 1 }).bar
        ?.columns[2],
      'Part of macOS',
    );
  });

  test('the map joins blocks too small to read into Others', () => {
    const big = { ...groupTop(reading())[0], memory: 1e9 };
    const small = (n: number): TopGroup => ({
      ...big,
      key: `pid:${n}`,
      name: `tiny ${n}`,
      memory: 1e6,
    });
    const groups = [big, small(1), small(2), small(3)];
    const cells = topCells(
      groups.map((group, at) => ({
        group,
        cell: topCell(group, {
          id: String(at),
          mode: 'map',
          offers: [],
          most: 1,
        }),
      })),
      'map',
      'others',
    );
    assert.deepEqual(
      cells.map(({ id, title }) => [id, title]),
      [
        ['0', big.name],
        ['others', 'Others'],
      ],
    );
    assert.equal(cells[1].block?.weight, 3e6);
    assert.deepEqual(cells[1].block?.lines, ['Others', '3 more']);
  });
});

/** Top with a fake board, ps and ender, and a clock of its own; with
 *  holds, a fake owner of them that only records. */
function setup(withHolds = false) {
  let now = 1_000_000;
  const watched: boolean[] = [];
  const listeners = new Set<(live: LiveProcesses) => void>();
  const patches: ViewPatch[] = [];
  const pressed: [string, boolean, string][] = [];
  const opened: string[] = [];
  const stayed = new Set<string>();
  let psReads = 0;
  let ps = PS;
  const views = new Views((patch) => patches.push(patch));
  const processes: ProcessInfo[] = [1200, 1300].map((pid) => ({
    pid,
    ppid: 1,
    uid: UID,
    started: '2026-12-13T12:00:00',
    name: pid === 1200 ? 'Google Chrome' : 'Electron',
    app: pid === 1200 ? 'Google Chrome' : 'Visual Studio Code',
    isApp: true,
    script: null,
    folder: null,
    system: false,
    own: false,
  }));
  const kept: HeldProcess[] = [];
  const signals: [number, string][] = [];
  const holds = new Holds({
    signal: (pid, signal) => {
      signals.push([pid, signal]);
      return true;
    },
    slow: async (pid, on) => {
      signals.push([pid, on ? 'slow' : 'full']);
      return true;
    },
    processes: { list: async () => processes },
    kept: {
      get: () => kept,
      set: (held) => {
        kept.splice(0, kept.length, ...held);
      },
    },
  });
  const top = new TopList({
    ...(withHolds && {
      holds,
      endContext: () => ({ uid: UID, ownPids: new Set([1500]) }),
    }),
    board: {
      watch: (connection, on) => {
        assert.equal(connection, TOP_WATCHER);
        watched.push(on);
      },
      listen: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    psUsage: async () => {
      psReads += 1;
      return readPsUsage(ps);
    },
    processes: { list: async () => processes },
    ending: {
      hand: (process) => `ender:${process.pid}`,
      forceOffered: (id) => stayed.has(id),
      press: async (id, { from, force = false }) => {
        pressed.push([id, force, from]);
        const asked = pressed.filter(([one]) => one === id).length % 2 === 1;
        return asked
          ? {
              answer: { kind: 'ask', question: `Press again to end ${id}` },
              said: { kind: 'done', hide: false, confirm: true },
            }
          : {
              answer: { kind: 'ending', name: id },
              said: { kind: 'done', hide: false, toast: `Ending ${id}…` },
            };
      },
    },
    views,
    uid: UID,
    ownApps: () => ['/Applications/Offlane.app'],
    openApp: async (path) => void opened.push(path),
    hidePanel: async () => {},
    openBoard: async () => ({ kind: 'done', hide: false }),
    copy: () => {},
    stayAwakeUntil: async () => ({ kind: 'done', hide: false }),
    now: () => now,
  });
  const emit = async (live: LiveProcesses = LIVE) => {
    for (const listener of listeners) listener(live);
    await new Promise((resolve) => setImmediate(resolve));
  };
  const lastCells = (): GridCell[] => {
    const patch = patches.at(-1);
    assert.ok(patch?.op === 'set-cells');
    return patch.payload.flatMap(({ cells }) => cells);
  };
  return {
    top,
    views,
    watched,
    listeners,
    patches,
    pressed,
    stayed,
    opened,
    emit,
    lastCells,
    kept,
    signals,
    psReads: () => psReads,
    setPs: (text: string) => {
      ps = text;
    },
    tick: (ms: number) => {
      now += ms;
    },
  };
}

const viewOf = (result: RunResult) => {
  assert.ok(result.kind === 'push' && result.view.type === 'grid');
  return { viewId: result.viewId, view: result.view };
};

describe('the view', () => {
  test('shares the board’s reading while open, as a map', async () => {
    const one = setup();
    const pushed = viewOf(one.top.open());
    assert.equal(pushed.view.look, 'map');
    assert.deepEqual(pushed.view.looks?.cpu, { look: 'bars', columns: 1 });
    assert.deepEqual(one.watched, [true]);
    assert.equal(one.listeners.size, 1);
    await one.emit();
    assert.equal(one.psReads(), 1);
    assert.equal(one.lastCells()[0].title, 'Visual Studio Code');
  });

  test('stops reading when the view closes', async () => {
    const one = setup();
    one.top.open();
    await one.emit();
    // The panel hid, or the page dropped its views: the next reading
    // finds the view gone, and the board is let go of.
    one.views.clear();
    await one.emit();
    assert.deepEqual(one.watched, [true, false]);
    assert.equal(one.listeners.size, 0);
  });

  test('stops reading when the panel hides', async () => {
    const one = setup();
    one.top.open();
    await one.emit();
    one.top.clear();
    assert.deepEqual(one.watched, [true, false]);
    assert.equal(one.listeners.size, 0);
    await one.emit();
    assert.equal(one.psReads(), 1);
  });

  test('stops reading when the person is back in the main search', () => {
    const one = setup();
    one.top.open();
    one.top.stop();
    assert.deepEqual(one.watched, [true, false]);
  });

  test('another order asked for with ⌘P is shown at once', async () => {
    const one = setup();
    const { viewId } = viewOf(one.top.open());
    await one.emit();
    assert.equal(one.lastCells()[0].title, 'Visual Studio Code');
    const sections = await one.views.searchGrid(viewId, '', 'cpu');
    assert.equal(sections[0].cells[0].title, 'Google Chrome');
  });

  test('the order holds for a while after any key', async () => {
    const one = setup();
    const { viewId } = viewOf(one.top.open());
    // By processor, then long enough for that key's hold to pass.
    await one.views.searchGrid(viewId, '', 'cpu');
    one.tick(HOLD_ORDER_MS + 1);
    await one.emit();
    const first = one.lastCells().map(({ title }) => title);
    assert.equal(first[0], 'Google Chrome');
    // A key: the ⌘K panel for the first. Then WindowServer gets busier.
    one.top.actions(one.lastCells()[0].id);
    one.setPs(PS.replace('20.5', '95.0'));
    one.tick(1000);
    await one.emit();
    assert.deepEqual(
      one.lastCells().map(({ title }) => title),
      first,
    );
    // Once it has held long enough, the reading's own order.
    one.tick(HOLD_ORDER_MS);
    await one.emit();
    assert.equal(one.lastCells()[0].title, 'WindowServer');
  });

  test('a row keeps its id, and ↵ brings its app forward', async () => {
    const one = setup();
    one.top.open();
    await one.emit();
    const chrome = one
      .lastCells()
      .find(({ title }) => title === 'Google Chrome');
    assert.ok(chrome);
    await one.emit();
    assert.equal(
      one.lastCells().find(({ title }) => title === 'Google Chrome')?.id,
      chrome.id,
    );
    const run = (
      action: ProcessRun['action'],
      from: 'panel' | 'link' = 'panel',
    ) =>
      one.top.run(
        { kind: 'process', itemId: chrome.id, action, query: '' },
        from,
      );
    await run('switch-to-app');
    assert.deepEqual(one.opened, ['/Applications/Google Chrome.app']);
  });

  test('a row is let go of once what it stood for has ended', async () => {
    const one = setup();
    one.top.open();
    await one.emit();
    const chrome = one
      .lastCells()
      .find(({ title }) => title === 'Google Chrome');
    assert.ok(chrome);
    // Chrome quits: neither it nor its helper is read again.
    const gone = (list: readonly ProcessUsage[] | null) =>
      (list ?? []).filter(({ pid }) => pid !== 1200 && pid !== 1201);
    one.setPs(
      PS.split('\n')
        .filter((line) => !line.includes('Google Chrome Helper'))
        .join('\n'),
    );
    await one.emit({
      before: gone(LIVE.before) as ProcessUsage[],
      after: gone(LIVE.after) as ProcessUsage[],
      span: LIVE.span,
    });
    assert.equal(one.top.has(chrome.id), false);
  });

  test('quitting is asked twice, and never from a link', async () => {
    const one = setup();
    one.top.open();
    await one.emit();
    const chrome = one
      .lastCells()
      .find(({ title }) => title === 'Google Chrome');
    assert.ok(chrome);
    const run = (from: 'panel' | 'link') =>
      one.top.run(
        {
          kind: 'process',
          itemId: chrome.id,
          action: 'end-process',
          query: '',
        },
        from,
      );
    assert.deepEqual(await run('link'), {
      kind: 'done',
      hide: false,
      toast: NOT_BY_HAND,
    });
    assert.deepEqual(one.pressed, []);
    const first = await run('panel');
    assert.equal(first.kind === 'done' && first.confirm, true);
    assert.equal(
      one.lastCells().find(({ id }) => id === chrome.id)?.asks,
      'Press again to end ender:1200',
    );
    await run('panel');
    assert.deepEqual(one.pressed, [
      ['ender:1200', false, 'panel'],
      ['ender:1200', false, 'panel'],
    ]);
    // ⌘K names it as an app.
    assert.equal(
      one.top.actions(chrome.id).find(({ id }) => id === 'end-process')?.title,
      'Quit App',
    );
  });

  test('one that stays when asked to quit says so, and ⌘⌫ still only asks', async () => {
    const one = setup();
    one.top.open();
    await one.emit();
    const chrome = () => {
      const found = one
        .lastCells()
        .find(({ title }) => title === 'Google Chrome');
      assert.ok(found);
      return found;
    };
    const { id } = chrome();
    for (let press = 0; press < 2; press++) {
      await one.top.run(
        { kind: 'process', itemId: id, action: 'end-process', query: '' },
        'panel',
      );
    }
    await one.emit();
    assert.doesNotMatch(chrome().block?.lines[1] ?? '', /Didn’t/);
    one.stayed.add('ender:1200');
    await one.emit();
    assert.match(chrome().block?.lines[1] ?? '', / · Didn’t quit$/);
    assert.equal(chrome().bar?.columns[2], 'Didn’t quit');
    assert.deepEqual(
      chrome().keys?.map(({ action }) => action),
      ['switch-to-app', 'end-process'],
    );
    assert.ok(
      one.top.actions(id).some(({ id: one }) => one === 'force-end-process'),
    );
  });

  test('macOS’s own offers nothing that ends it', async () => {
    const one = setup();
    const { viewId } = viewOf(one.top.open());
    await one.views.searchGrid(viewId, '', 'cpu');
    await one.emit();
    const server = one
      .lastCells()
      .find(({ title }) => title === 'WindowServer');
    assert.ok(server);
    assert.ok(
      !one.top.actions(server.id).some(({ id }) => id === 'end-process'),
    );
    await assert.rejects(
      one.top.run(
        {
          kind: 'process',
          itemId: server.id,
          action: 'end-process',
          query: '',
        },
        'panel',
      ),
    );
  });

  test('no row runs once the panel has hidden', async () => {
    const one = setup();
    one.top.open();
    await one.emit();
    const id = one.lastCells()[0].id;
    one.top.clear();
    assert.equal(one.top.has(id), false);
  });
});

describe('Slow Down and Pause', () => {
  const chromeOf = async (one: ReturnType<typeof setup>) => {
    one.top.open();
    await one.emit();
    const chrome = one
      .lastCells()
      .find(({ title }) => title === 'Google Chrome');
    assert.ok(chrome);
    return chrome;
  };
  const press = (
    one: ReturnType<typeof setup>,
    itemId: string,
    action: ProcessRun['action'],
    from: 'panel' | 'link' | 'hotkey' | 'script' | 'ai' = 'panel',
  ) => one.top.run({ kind: 'process', itemId, action, query: '' }, from);

  test('offered only where holds can be made, and only for what may end', async () => {
    const without = setup();
    const plain = await chromeOf(without);
    assert.ok(!without.top.actions(plain.id).some(({ id }) => id === 'hold'));
    const one = setup(true);
    const chrome = await chromeOf(one);
    assert.deepEqual(
      one.top
        .actions(chrome.id)
        .filter(({ id }) => id === 'adjust' || id === 'hold')
        .map(({ title }) => title),
      ['Slow Down', 'Pause'],
    );
    const { viewId } = viewOf(one.top.open());
    await one.views.searchGrid(viewId, '', 'cpu');
    await one.emit();
    const server = one
      .lastCells()
      .find(({ title }) => title === 'WindowServer');
    assert.ok(server);
    assert.ok(!one.top.actions(server.id).some(({ id }) => id === 'hold'));
  });

  test('never from a link, a hotkey, a script or an AI app', async () => {
    const one = setup(true);
    const chrome = await chromeOf(one);
    for (const from of ['link', 'hotkey', 'script', 'ai'] as const) {
      for (const action of ['hold', 'adjust'] as const) {
        assert.deepEqual(await press(one, chrome.id, action, from), {
          kind: 'done',
          hide: false,
          toast: HOLD_BY_HAND,
        });
      }
    }
    // Resume is offered only once it is paused.
    await assert.rejects(press(one, chrome.id, 'undo'));
    assert.deepEqual(one.signals, []);
    assert.deepEqual(one.kept, []);
  });

  test('pausing is asked twice, kept, and resumed at once', async () => {
    const one = setup(true);
    const chrome = await chromeOf(one);
    const first = await press(one, chrome.id, 'hold');
    assert.equal(first.kind === 'done' && first.confirm, true);
    assert.deepEqual(one.signals, []);
    const second = await press(one, chrome.id, 'hold');
    assert.equal(
      second.kind === 'done' && second.toast,
      'Google Chrome is paused',
    );
    assert.deepEqual(one.signals, [[1200, 'SIGSTOP']]);
    assert.deepEqual(
      one.kept.map(({ pid, paused }) => [pid, paused]),
      [[1200, true]],
    );
    // The row says so, and offers Resume in place of Pause.
    assert.match(
      one.lastCells().find(({ id }) => id === chrome.id)?.block?.lines[1] ?? '',
      / · Paused$/,
    );
    assert.ok(one.top.actions(chrome.id).some(({ id }) => id === 'undo'));
    await press(one, chrome.id, 'undo');
    assert.deepEqual(one.signals.at(-1), [1200, 'SIGCONT']);
    assert.deepEqual(one.kept, []);
  });

  test('slowing down is asked twice, and put back from the same row', async () => {
    const one = setup(true);
    const chrome = await chromeOf(one);
    await press(one, chrome.id, 'adjust');
    await press(one, chrome.id, 'adjust');
    assert.deepEqual(one.signals, [[1200, 'slow']]);
    assert.equal(
      one.top.actions(chrome.id).find(({ id }) => id === 'adjust')?.title,
      'Back to Full Speed',
    );
    await press(one, chrome.id, 'adjust');
    assert.deepEqual(one.signals.at(-1), [1200, 'full']);
    assert.deepEqual(one.kept, []);
  });
});
