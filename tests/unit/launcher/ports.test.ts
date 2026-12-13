// SPDX-License-Identifier: GPL-3.0-or-later
// Ports in the launcher: the phrases' rows, which read nothing; the
// switchboard's tiles, their keys and what they say; and ending a server
// from it, asked twice and only by a press in the panel, through the real
// ender with every process, signal and port a fake. No real process is
// read, signalled or ended.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  nextFreePort,
  PORT_FILTER,
  portCell,
  portMatches,
  portName,
  portOffers,
  portSections,
  type PortShown,
  stateOf,
  tileKeys,
} from '../../../shared/launcher/portsView';
import { isProcessItemId } from '../../../shared/launcher/processRows';
import { readPhrase } from '../../../shared/launcher/systemPhrases';
import { CONFIRM_MS } from '../../../shared/launcher/confirm';
import type { RunResult } from '../../../shared/launcher/types';
import type { GridSection, ViewPatch } from '../../../shared/launcher/views';
import {
  type EndContext,
  NOT_BY_HAND,
} from '../../../shared/system/endProcess';
import type { ProcessInfo } from '../../../shared/system/processes';
import {
  AIRPLAY_SETTING,
  PortsList,
} from '../../../src/launcher/features/ports';
import { Ending } from '../../../src/launcher/system/ending';
import { CARDS } from '../../../src/launcher/system/cards';
import { PhraseRows } from '../../../src/launcher/system/phrases';
import {
  ProcessLists,
  type ProcessRun,
} from '../../../src/launcher/system/processLists';
import { Views } from '../../../src/launcher/views';
import { type EndSignal, ProcessEnder } from '../../../src/system/endProcess';

const UID = 501;
const NOW = new Date(2026, 11, 13, 14, 0, 0).getTime();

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
  ...extra,
});

/** A terminal running npm, which runs a server on 3000; Postgres; an
 *  editor's helper on 9277; AirPlay Receiver on 5000; the printer's 631,
 *  seen only by netstat; and the core. */
function machine() {
  const processes = [
    made(1, 0, 'launchd', { uid: 0, system: true }),
    made(500, 1, 'Terminal', { app: 'Terminal', isApp: true }),
    made(600, 500, 'zsh'),
    made(700, 600, 'node', { script: 'npm-cli.js', folder: 'offlane-web' }),
    made(701, 700, 'node', { script: 'next', folder: 'offlane-web' }),
    made(800, 1, 'postgres', { started: '2026-12-10T09:00:00' }),
    made(900, 1, 'Code Helper', { app: 'Visual Studio Code' }),
    made(950, 1, 'ControlCenter', {
      app: 'ControlCenter',
      isApp: true,
      system: true,
    }),
    made(990, 1, 'cupsd', { uid: 0, system: true }),
    made(1100, 1, 'Electron', { own: true }),
  ];
  const entries: PortShown[] = [
    {
      port: 3000,
      hosts: ['127.0.0.1', '::1'],
      reach: 'local',
      process: processes[4],
      seenBy: 'lsof',
      group: 'servers',
      airPlay: false,
    },
    {
      port: 5432,
      hosts: ['127.0.0.1'],
      reach: 'local',
      process: processes[5],
      seenBy: 'lsof',
      group: 'servers',
      airPlay: false,
    },
    {
      port: 9277,
      hosts: ['127.0.0.1'],
      reach: 'local',
      process: processes[6],
      seenBy: 'lsof',
      group: 'apps',
      airPlay: false,
    },
    {
      port: 5000,
      hosts: ['*'],
      reach: 'network',
      process: processes[7],
      seenBy: 'lsof',
      group: 'macos',
      airPlay: true,
    },
    {
      port: 631,
      hosts: ['127.0.0.1'],
      reach: 'local',
      process: null,
      seenBy: 'netstat',
      group: 'macos',
      airPlay: false,
    },
  ];
  return { processes, entries };
}

const CONTEXT: EndContext = { uid: UID, ownPids: new Set([1100]) };

/** The service's parts around Ports, every one a fake that writes down
 *  what it was asked. */
function setup() {
  let { processes, entries } = machine();
  const reads: string[] = [];
  const signals: [number, EndSignal][] = [];
  const opened: string[] = [];
  const copied: string[] = [];
  const told: string[] = [];
  const awake: number[] = [];
  const patches: ViewPatch[] = [];
  const ticks: (() => void)[] = [];
  const laters = new Set<{ fn: () => void; ms: number }>();
  let stopped = 0;
  let alive = new Set(processes.map(({ pid }) => pid));
  const kill = (pid: number) => {
    alive = new Set([...alive].filter((one) => one !== pid));
    processes = processes.filter((one) => one.pid !== pid);
    entries = entries.filter((one) => one.process?.pid !== pid);
  };
  let onSignal: (pid: number) => void = kill;
  /** Holds the ender's waits, while a test does something meanwhile. */
  let gate: Promise<void> | null = null;
  const ending = new Ending();
  const ender = new ProcessEnder({
    processes: { list: async () => processes },
    uid: UID,
    ownPids: () => CONTEXT.ownPids,
    signal: (pid, signal) => {
      signals.push([pid, signal]);
      const there = alive.has(pid);
      // What a signal does: by default, the process ends.
      if (there) onSignal(pid);
      return there;
    },
    alive: (pid) => alive.has(pid),
    quitApp: () => 'not-an-app',
    listeners: async (port) =>
      entries
        .filter((one) => one.port === port)
        .map((one) => one.process?.pid ?? 0),
    tell: (news) => ending.told(news),
    wait: () => gate ?? Promise.resolve(),
    now: () => NOW,
  });
  ending.use(ender);
  const views = new Views((patch) => patches.push(patch));
  const ports = new PortsList({
    ports: {
      read: async () => {
        reads.push('read');
        return { entries, processes };
      },
    },
    ending,
    endContext: () => CONTEXT,
    views,
    open: async (url) => void opened.push(url),
    hidePanel: async () => {},
    copy: (text) => void copied.push(text),
    stayAwakeUntil: async (one) => {
      awake.push(one.pid);
      return { kind: 'done', hide: false };
    },
    tell: (title) => void told.push(title),
    every: (fn) => {
      ticks.push(fn);
      return () => {
        stopped += 1;
      };
    },
    now: () => NOW,
    later: (fn, ms) => {
      const one = { fn, ms };
      laters.add(one);
      return () => void laters.delete(one);
    },
  });
  const lists = new ProcessLists([ports]);
  const run = async (
    itemId: string,
    action: ProcessRun['action'],
    from: 'panel' | 'link' | 'hotkey' = 'panel',
  ) => lists.run({ kind: 'process', itemId, action, query: '' }, from);
  return {
    ports,
    lists,
    ender,
    views,
    run,
    reads,
    signals,
    opened,
    copied,
    told,
    awake,
    patches,
    ticks,
    laters,
    stopped: () => stopped,
    set: (next: { entries?: PortShown[]; processes?: ProcessInfo[] }) => {
      entries = next.entries ?? entries;
      processes = next.processes ?? processes;
    },
    kill,
    onSignal: (fn: (pid: number) => void) => {
      onSignal = fn;
    },
    /** Holds the ender's waits until what it answers is called. */
    holdWaits: () => {
      let release = () => {};
      gate = new Promise((resolve) => {
        release = () => {
          gate = null;
          resolve();
        };
      });
      return release;
    },
  };
}

/** The cells a push or patch carries, by port. */
const cellsOf = (sections: GridSection[]) =>
  new Map(
    sections
      .flatMap(({ cells }) => cells)
      .map((cell) => [cell.tile?.heading, cell]),
  );

const pushedCells = (result: RunResult) => {
  assert.equal(result.kind, 'push');
  if (result.kind !== 'push' || result.view.type !== 'grid') {
    throw new Error('not a grid');
  }
  return {
    viewId: result.viewId,
    view: result.view,
    cells: cellsOf(result.view.sections),
  };
};

describe('the switchboard’s tiles', () => {
  const { entries } = machine();
  const [server, postgres, editor, airPlay, printer] = entries;

  test('a server is named by its script, with its folder and how long it has run', () => {
    const cell = portCell(server, {
      id: 'x',
      now: NOW,
      offers: portOffers(server, { endable: true }),
      chain: [
        { name: 'Terminal' },
        { name: 'zsh' },
        { name: 'npm', end: true },
        { name: 'next' },
      ],
    });
    assert.deepEqual(cell.tile, {
      heading: '3000',
      name: 'next',
      note: 'offlane-web · 2 h',
      state: 'private',
      stateText: 'This Mac only',
    });
    assert.equal(cell.glyph, '3000');
    assert.equal(cell.command, 'lsof -nP -iTCP:3000 -sTCP:LISTEN');
    assert.equal(cell.side?.chain.find((one) => one.end)?.name, 'npm');
    assert.equal(cell.side?.text, 'This Mac only.');
  });

  test('an app’s helper is named by its app; macOS’s own by what reaches it', () => {
    assert.equal(portName(editor), 'Visual Studio Code');
    assert.equal(portName(airPlay), 'AirPlay Receiver');
    assert.equal(portName(printer), 'Unknown');
    assert.deepEqual(stateOf(airPlay), {
      state: 'system',
      stateText: 'Part of macOS',
    });
    assert.deepEqual(stateOf({ ...postgres, reach: 'network' }), {
      state: 'network',
      stateText: 'Open to your network',
    });
  });

  test('↵ opens a server, or ends it once asked to free its port', () => {
    assert.deepEqual(portOffers(server, { endable: true }), [
      'open-local',
      'end-process',
      'copy-address',
      'copy-pid',
      'stay-awake-until',
    ]);
    assert.deepEqual(
      portOffers(server, { endable: true, freeing: true }).slice(0, 2),
      ['end-process', 'open-local'],
    );
    assert.deepEqual(tileKeys(portOffers(server, { endable: true })), [
      { keys: ['↵'], action: 'open-local', label: 'Open in Browser' },
      { keys: ['⌘', '⌫'], action: 'end-process', label: 'End' },
      { keys: ['⌘', 'C'], action: 'copy-address', label: 'Copy' },
    ]);
  });

  test('one that may not be ended offers nothing that ends it', () => {
    const offers = portOffers(printer, { endable: false, freeing: true });
    assert.equal(offers[0], 'open-local');
    for (const ending of [
      'end-process',
      'force-end-process',
      'end-parent',
      'stay-awake-until',
    ] as const) {
      assert.ok(!offers.includes(ending), ending);
    }
    assert.ok(!offers.includes('copy-pid'));
  });

  test('AirPlay Receiver opens its setting, never ends', () => {
    assert.deepEqual(portOffers(airPlay, { endable: true }), [
      'open-airplay-setting',
      'copy-address',
    ]);
  });

  test('Force End and ending what starts it, once they are needed', () => {
    const offers = portOffers(server, {
      endable: true,
      force: true,
      parent: true,
    });
    assert.ok(offers.includes('end-parent'));
    assert.ok(offers.includes('force-end-process'));
    assert.ok(!offers.includes('end-process'));
    assert.equal(tileKeys(offers)[1].action, 'force-end-process');
  });

  test('a search by number, with or without a colon, or by name or folder', () => {
    assert.equal(portMatches(server, '30'), true);
    assert.equal(portMatches(server, ':3000'), true);
    assert.equal(portMatches(server, '5432'), false);
    assert.equal(portMatches(server, 'offlane'), true);
    assert.equal(portMatches(editor, 'visual code'), true);
    assert.equal(portMatches(editor, 'postgres'), false);
    assert.equal(portMatches(editor, '  '), true);
  });

  test('the parts of the list, in order, and ⌘P choosing one', () => {
    const tiles = entries.map((entry) => ({
      entry,
      cell: portCell(entry, {
        id: String(entry.port),
        now: NOW,
        offers: [],
        chain: [],
      }),
    }));
    assert.deepEqual(
      portSections(tiles).map(({ title, cells }) => [
        title,
        cells.map(({ id }) => id),
      ]),
      [
        ['Your Servers', ['3000', '5432']],
        ['Apps', ['9277']],
        ['macOS', ['5000', '631']],
      ],
    );
    assert.deepEqual(
      portSections(tiles, 'apps').map(({ title }) => title),
      ['Apps'],
    );
    assert.deepEqual(
      PORT_FILTER.options.map(({ value }) => value),
      ['all', 'servers', 'apps', 'macos'],
    );
  });

  test('the next free port', () => {
    assert.equal(nextFreePort(3000, new Set([3000, 3001, 3002])), 3003);
    assert.equal(nextFreePort(8080, new Set()), 8081);
    assert.equal(nextFreePort(65535, new Set()), null);
  });
});

describe('the phrases’ rows', () => {
  test('read nothing as they are typed', () => {
    const one = setup();
    const rows = new PhraseRows({
      cards: CARDS,
      features: {
        ports: one.ports.all,
        port: one.ports.one,
        'free-port': one.ports.free,
      },
      locale: () => 'en-GB',
    });
    for (const text of [
      'ports',
      'port 3000',
      ':3000',
      'kill 3000',
      'EADDRINUSE: address already in use :::3000',
    ]) {
      assert.ok(rows.search(text), text);
    }
    assert.deepEqual(one.reads, []);
    assert.deepEqual(one.signals, []);
  });

  test('kill 3000 frees it, shows it, or uses the next', () => {
    const one = setup();
    const match = readPhrase(CARDS, 'kill 3000');
    assert.ok(match);
    assert.deepEqual(
      one.ports.free
        .rows(match)
        .map(({ title, subtitle, command }) => [title, subtitle, command]),
      [
        [
          'Free Port 3000',
          'Ends what is using it, asked twice',
          'kill $(lsof -ti tcp:3000)',
        ],
        [
          'See What’s on Port 3000',
          'It may be the server you want',
          'lsof -nP -iTCP:3000 -sTCP:LISTEN',
        ],
        ['Use Port 3001 Instead', 'Copies PORT=3001', undefined],
      ],
    );
  });

  test('Use Port 3001 Instead copies the next port that is free', async () => {
    const one = setup();
    const { entries } = machine();
    one.set({ entries: [...entries, { ...entries[0], port: 3001 }] });
    const match = readPhrase(CARDS, 'kill 3000');
    assert.ok(match);
    const row = one.ports.free.rows(match)[2];
    const done = await one.ports.free.run(
      {
        kind: 'phrase',
        itemId: row.id,
        card: 'free-port',
        row: 'other',
        action: 'copy-free-port',
        query: 'kill 3000',
      },
      match,
      row,
    );
    assert.deepEqual(one.copied, ['PORT=3002']);
    assert.equal(
      done.kind === 'done' && done.toast,
      'Copied PORT=3002: 3001 is in use too',
    );
  });
});

describe('the view', () => {
  test('opens every port, live, until it closes', async () => {
    const one = setup();
    const pushed = pushedCells(await one.ports.open());
    assert.equal(pushed.view.look, 'tiles');
    assert.equal(pushed.view.detail, 'side');
    assert.deepEqual(
      [...pushed.cells.keys()],
      ['3000', '5432', '9277', '5000', '631'],
    );
    for (const cell of pushed.cells.values())
      assert.ok(isProcessItemId(cell.id));
    assert.equal(one.reads.length, 1);
    one.ticks[0]();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(one.reads.length, 2);
    // The same process keeps its id as it is read again.
    const patched = one.patches.at(-1);
    assert.ok(patched?.op === 'set-cells');
    assert.equal(
      cellsOf(patched.payload).get('3000')?.id,
      pushed.cells.get('3000')?.id,
    );
    // The panel hides: the views go, and nothing is read again.
    one.views.clear();
    one.ticks[0]();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(one.stopped(), 1);
    assert.equal(one.reads.length, 3);
    one.ticks[0]();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(one.reads.length, 3);
  });

  test('stops reading when the person is back in the main search', async () => {
    const one = setup();
    await one.ports.open();
    one.ports.stop();
    assert.equal(one.stopped(), 1);
    one.ticks[0]();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(one.reads.length, 1);
  });

  test('freeing a port, ↵ ends it from the first time it is drawn', async () => {
    const one = setup();
    const first = (cell?: { keys?: { action: string }[] }) =>
      cell?.keys?.[0]?.action;
    const freeing = pushedCells(await one.ports.open(5432, true));
    assert.equal(first(freeing.cells.get('5432')), 'end-process');
    const seeing = pushedCells(await one.ports.open(5432));
    assert.equal(first(seeing.cells.get('5432')), 'open-local');
  });

  test('one port, and a port nothing listens on', async () => {
    const one = setup();
    const pushed = pushedCells(await one.ports.open(5432));
    assert.deepEqual([...pushed.cells.keys()], ['5432']);
    assert.equal(pushed.view.title, 'Port 5432');
    const none = await one.ports.open(4000);
    assert.deepEqual(none, {
      kind: 'done',
      hide: false,
      toast: 'Nothing is listening on port 4000',
    });
  });

  test('↵ opens a server in the browser; AirPlay opens its setting', async () => {
    const one = setup();
    const { cells } = pushedCells(await one.ports.open());
    await one.run(cells.get('3000')?.id ?? '', 'open-local');
    await one.run(cells.get('5000')?.id ?? '', 'open-airplay-setting');
    assert.deepEqual(one.opened, ['http://localhost:3000', AIRPLAY_SETTING]);
    await assert.rejects(one.run(cells.get('5000')?.id ?? '', 'end-process'));
    await assert.rejects(one.run(cells.get('631')?.id ?? '', 'end-process'));
  });

  test('ending is asked twice, naming it, and then the right one ends', async () => {
    const one = setup();
    const { cells } = pushedCells(await one.ports.open(3000, true));
    const id = cells.get('3000')?.id ?? '';
    assert.equal(one.ports.actions(id)[0].id, 'end-process');
    const first = await one.run(id, 'end-process');
    assert.deepEqual(first, {
      kind: 'done',
      hide: false,
      confirm: true,
      toast: 'Press again to end next on port 3000',
    });
    assert.deepEqual(one.signals, []);
    // The tile says so while it waits.
    const patched = one.patches.at(-1);
    assert.ok(patched?.op === 'set-cells');
    assert.equal(
      cellsOf(patched.payload).get('3000')?.asks,
      'Press again to end next on port 3000',
    );
    const second = await one.run(id, 'end-process');
    assert.deepEqual(second, {
      kind: 'done',
      hide: false,
      toast: 'Ending next on port 3000…',
    });
    assert.deepEqual(one.signals, [[701, 'SIGTERM']]);
    await one.ender.idle();
  });

  test('the question goes once a second press no longer counts', async () => {
    const one = setup();
    const { cells } = pushedCells(await one.ports.open());
    const id = cells.get('3000')?.id ?? '';
    await one.run(id, 'end-process');
    const asks = () => {
      const patch = one.patches.at(-1);
      assert.ok(patch?.op === 'set-cells');
      return cellsOf(patch.payload).get('3000')?.asks;
    };
    assert.ok(asks());
    const [lapse] = one.laters;
    assert.equal(lapse.ms, CONFIRM_MS);
    lapse.fn();
    assert.equal(asks(), undefined);
    // The panel hiding leaves no timer behind.
    one.laters.clear();
    await one.run(cells.get('5432')?.id ?? '', 'end-process');
    assert.equal(one.laters.size, 1);
    one.ports.clear();
    assert.equal(one.laters.size, 0);
  });

  test('a press elsewhere between the two asks again', async () => {
    const one = setup();
    const { cells } = pushedCells(await one.ports.open());
    const id = cells.get('3000')?.id ?? '';
    await one.run(id, 'end-process');
    await one.run(cells.get('5432')?.id ?? '', 'end-process');
    const again = await one.run(id, 'end-process');
    assert.equal(again.kind === 'done' && again.confirm, true);
    assert.deepEqual(one.signals, []);
  });

  test('a link or a hotkey never ends one, even handed out', async () => {
    const one = setup();
    const { cells } = pushedCells(await one.ports.open());
    const id = cells.get('3000')?.id ?? '';
    for (const from of ['link', 'hotkey'] as const) {
      for (let press = 0; press < 2; press += 1) {
        const said = await one.run(id, 'end-process', from);
        assert.deepEqual(said, {
          kind: 'done',
          hide: false,
          toast: NOT_BY_HAND,
        });
      }
    }
    assert.deepEqual(one.signals, []);
  });

  test('a server that comes back offers what starts it', async () => {
    const one = setup();
    const { cells } = pushedCells(await one.ports.open());
    const id = cells.get('3000')?.id ?? '';
    await one.run(id, 'end-process');
    // It ends, and npm starts another on the same port.
    one.onSignal((pid) => {
      one.kill(pid);
      const { processes, entries } = machine();
      const again = made(702, 700, 'node', {
        script: 'next',
        folder: 'offlane-web',
      });
      one.set({
        processes: [...processes.filter((p) => p.pid !== 701), again],
        entries: [{ ...entries[0], process: again }, ...entries.slice(1)],
      });
    });
    await one.run(id, 'end-process');
    await one.ender.idle();
    await new Promise((resolve) => setImmediate(resolve));
    const patched = one.patches.at(-1);
    assert.ok(patched?.op === 'set-cells');
    const cell = cellsOf(patched.payload).get('3000');
    assert.ok(cell);
    assert.match(cell.side?.text ?? '', /came back: npm started it again/);
    assert.equal(
      cell.keys?.find((key) => key.keys.includes('⌫'))?.action,
      'end-parent',
    );
  });

  test('a server that comes back once the panel has hidden is told', async () => {
    const one = setup();
    const { cells } = pushedCells(await one.ports.open());
    const id = cells.get('3000')?.id ?? '';
    await one.run(id, 'end-process');
    one.onSignal((pid) => {
      one.kill(pid);
      const { processes, entries } = machine();
      const again = made(702, 700, 'node', { script: 'next' });
      one.set({
        processes: [...processes.filter((p) => p.pid !== 701), again],
        entries: [{ ...entries[0], process: again }, ...entries.slice(1)],
      });
    });
    const release = one.holdWaits();
    await one.run(id, 'end-process');
    one.ports.clear();
    one.ender.clear();
    release();
    await one.ender.idle();
    assert.deepEqual(one.told, ['Port 3000 Is in Use Again']);
    // Nothing of that show is kept for the next.
    const next = pushedCells(await one.ports.open());
    assert.doesNotMatch(next.cells.get('3000')?.side?.text ?? '', /came back/);
  });

  test('opened again while it read: only the last is read on', async () => {
    const one = setup();
    const first = one.ports.open();
    const second = one.ports.open();
    assert.deepEqual(await first, { kind: 'done', hide: false });
    assert.equal((await second).kind, 'push');
    assert.equal(one.ticks.length, 1);
  });

  test('hidden while it read: nothing is handed out or read again', async () => {
    const one = setup();
    const opening = one.ports.open();
    one.ports.clear();
    assert.deepEqual(await opening, { kind: 'done', hide: false });
    assert.equal(one.ticks.length, 0);
  });

  test('nothing handed out runs once the panel has hidden', async () => {
    const one = setup();
    const { cells } = pushedCells(await one.ports.open());
    const id = cells.get('3000')?.id ?? '';
    assert.equal(one.lists.has(id), true);
    one.ports.clear();
    one.ender.clear();
    assert.equal(one.lists.has(id), false);
    await assert.rejects(one.run(id, 'end-process'));
  });

  test('Don’t Sleep Until It Ends waits on its process', async () => {
    const one = setup();
    const { cells } = pushedCells(await one.ports.open());
    await one.run(cells.get('5432')?.id ?? '', 'stay-awake-until');
    assert.deepEqual(one.awake, [800]);
  });
});
