// SPDX-License-Identifier: GPL-3.0-or-later
// Apps Using the Network: each app's traffic from fixed `nettop` text, an
// app and its helpers as one; read only once its row is run, again while
// its view is open, and no more once the view closes, the person is back
// in the main search or the panel hides; the order held after a key; ↵
// copies a process number. nettop is never run: the runner is a fake.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { GridSection, ViewPatch } from '../../../shared/launcher/views';
import { readNettop } from '../../../shared/system/network';
import {
  NETTOP_ARGS,
  NETTOP_FILE,
  networkCell,
  networkUse,
} from '../../../shared/system/networkUse';
import type { ProcessInfo } from '../../../shared/system/processes';
import { NetworkUseList } from '../../../src/launcher/features/networkUse';
import { CARDS } from '../../../src/launcher/system/cards';
import { networkUseFeature } from '../../../src/launcher/system/networkUse';
import { Views } from '../../../src/launcher/views';

const proc = (
  pid: number,
  name: string,
  more: Partial<ProcessInfo> = {},
): ProcessInfo => ({
  pid,
  ppid: 1,
  uid: 501,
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
  proc(812, 'Safari', { app: 'Safari', isApp: true }),
  proc(900, 'com.apple.WebKit.Networking', { app: 'Safari' }),
  proc(1300, 'node', { script: 'server.js' }),
  proc(1, 'launchd', { uid: 0, system: true }),
];

/** What nettop printed: the second block is what moved in a second. */
const nettop = (safari: number, node: number) =>
  [
    'time,,bytes_in,bytes_out,',
    '10:00:00.000000,launchd.1,9000,9000,',
    '10:00:00.000000,Safari.812,123456789,555,',
    'time,,bytes_in,bytes_out,',
    '10:00:01.000000,launchd.1,0,0,',
    `10:00:01.000000,Safari.812,${safari},3000,`,
    '10:00:01.000000,com.apple.WebKit.Networking.900,40000,1000,',
    `10:00:01.000000,node.1300,${node},500,`,
    '10:00:01.000000,mDNSResponder.400,2000,0,',
  ].join('\n');

describe('what each app moves', () => {
  test('an app and its helpers as one, the busiest first; the idle left out', () => {
    assert.deepEqual(
      networkUse(readNettop(nettop(1_200_000, 5000)), PROCESSES),
      [
        {
          key: 'app:Safari',
          name: 'Safari',
          mainPid: 812,
          down: 1_240_000,
          up: 4000,
        },
        {
          key: 'pid:1300',
          name: 'server.js',
          mainPid: 1300,
          down: 5000,
          up: 500,
        },
        // ps no longer lists it: nettop's own name.
        {
          key: 'pid:400',
          name: 'mDNSResponder',
          mainPid: 400,
          down: 2000,
          up: 0,
        },
      ],
    );
  });

  test('as a row of bars, with words beside it', () => {
    const [safari] = networkUse(readNettop(nettop(1_200_000, 5000)), PROCESSES);
    assert.deepEqual(networkCell(safari, 'process:x', 2_488_000), {
      id: 'process:x',
      title: 'Safari',
      glyph: 'S',
      bar: { share: 0.5, columns: ['↓ 1.2 MB/s', '↑ 4.0 KB/s'] },
    });
    assert.equal(networkCell(safari, 'x', 0).bar?.share, 0);
  });
});

function setup(options: { fail?: boolean } = {}) {
  let reads = 0;
  let now = 0;
  let node = 5000;
  const patches: ViewPatch[] = [];
  const views = new Views((patch) => patches.push(patch));
  const waits: (() => void)[] = [];
  const copied: string[] = [];
  const list = new NetworkUseList({
    run: async (file, args, limits) => {
      assert.equal(file, NETTOP_FILE);
      assert.deepEqual(args, NETTOP_ARGS);
      assert.ok(limits.timeoutMs > 0 && limits.maxBytes > 0);
      reads += 1;
      if (options.fail) throw new Error('nettop didn’t finish (too slow)');
      return { stdout: nettop(1_200_000, node), code: 0 };
    },
    processes: { list: async () => PROCESSES },
    views,
    copy: (text) => copied.push(text),
    wait: () => new Promise((done) => waits.push(done)),
    now: () => now,
  });
  /** Lets the wait between readings end, and the next reading in. */
  const next = async () => {
    waits.shift()?.();
    await settle();
  };
  return {
    list,
    views,
    patches,
    copied,
    reads: () => reads,
    next,
    tick: (ms: number) => {
      now += ms;
    },
    setNode: (n: number) => {
      node = n;
    },
  };
}

const settle = () => new Promise((done) => setImmediate(done));

const cellsOf = (patch: ViewPatch | undefined): GridSection[] => {
  assert.ok(patch?.op === 'set-cells');
  return patch.payload;
};

describe('the live view', () => {
  test('read only once its row is run', async () => {
    const one = setup();
    const feature = networkUseFeature(() => one.list.open());
    const match = readPhrase(CARDS, 'who’s using wifi');
    assert.equal(match?.card, 'network-use');
    assert.ok(match);
    const [row] = feature.rows(match);
    assert.equal(
      row.command,
      'nettop -P -L 2 -s 1 -d -x -n -J bytes_in,bytes_out',
    );
    await settle();
    assert.equal(one.reads(), 0);
    const pushed = await feature.run({} as never, match, row);
    assert.ok(pushed.kind === 'push' && pushed.view.type === 'grid');
    assert.equal(pushed.view.look, 'bars');
    await settle();
    assert.equal(one.reads(), 1);
    const [section] = cellsOf(one.patches.at(-1));
    assert.deepEqual(
      section.cells.map(({ title }) => title),
      ['Safari', 'server.js', 'mDNSResponder'],
    );
    for (const { id } of section.cells) assert.ok(one.list.has(id));
  });

  test('read again while open; not once it closes, stops or the panel hides', async () => {
    for (const end of ['closed', 'stop', 'clear'] as const) {
      const one = setup();
      one.list.open();
      await settle();
      await one.next();
      assert.equal(one.reads(), 2, end);
      if (end === 'closed') one.views.clear();
      if (end === 'stop') one.list.stop();
      if (end === 'clear') one.list.clear();
      await one.next();
      await one.next();
      assert.ok(one.reads() <= 3, end);
      const was = one.reads();
      await one.next();
      await one.next();
      assert.equal(one.reads(), was, end);
    }
  });

  test('the order holds for a while after a key', async () => {
    const one = setup();
    one.list.open();
    await settle();
    const [first] = cellsOf(one.patches.at(-1));
    const node = first.cells[1];
    one.list.actions(node.id);
    one.setNode(5_000_000);
    await one.next();
    const [held] = cellsOf(one.patches.at(-1));
    assert.equal(held.cells[0].title, 'Safari');
    assert.equal(held.cells[1].id, node.id);
    assert.equal(held.cells[1].bar?.share, 1);
    one.tick(5000);
    await one.next();
    const [moved] = cellsOf(one.patches.at(-1));
    assert.equal(moved.cells[0].title, 'server.js');
    assert.equal(moved.cells[0].id, node.id);
  });

  test('↵ copies a row’s process number; nothing else is offered', async () => {
    const one = setup();
    one.list.open();
    await settle();
    const [section] = cellsOf(one.patches.at(-1));
    const [safari] = section.cells;
    assert.deepEqual(
      one.list.actions(safari.id).map(({ id }) => id),
      ['copy-pid'],
    );
    one.list.run({
      kind: 'process',
      itemId: safari.id,
      action: 'copy-pid',
      query: '',
    });
    assert.deepEqual(one.copied, ['812']);
    assert.throws(() =>
      one.list.run({
        kind: 'process',
        itemId: safari.id,
        action: 'end-process',
        query: '',
      }),
    );
    one.list.clear();
    assert.equal(one.list.has(safari.id), false);
  });

  test('once read, an empty list says nothing uses the network', async () => {
    const one = setup();
    one.list.open();
    await settle();
    const patch = one.patches.find(({ op }) => op === 'replace');
    assert.ok(patch?.op === 'replace' && patch.payload.type === 'grid');
    assert.equal(patch.payload.empty, 'No app is using the network now');
    assert.equal(patch.payload.sections[0].cells[0].title, 'Safari');
  });

  test('one that can’t be read says so, and stops', async () => {
    const one = setup({ fail: true });
    one.list.open();
    await settle();
    const patch = one.patches.at(-1);
    assert.ok(patch?.op === 'replace' && patch.payload.type === 'grid');
    assert.equal(patch.payload.empty, 'What each app moves couldn’t be read');
    await one.next();
    assert.equal(one.reads(), 1);
  });
});
