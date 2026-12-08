// SPDX-License-Identifier: GPL-3.0-or-later
// The menu bar's gauges and System Alerts as they run: when the Mac is read,
// what the screen is told, each gauge's menu, the public address asked for
// only as the network's menu opens, and Test Connection. The native part,
// the clock, the timer, fetch and the programs run are all fakes.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type AlertSettings,
  DEFAULT_ALERTS,
} from '../../../shared/system/alerts';
import type { GaugeId, GaugeLine } from '../../../shared/system/gauges';
import type {
  CpuTicks,
  InterfaceCounts,
  PowerSource,
  ProcessUsage,
} from '../../../shared/system/readings';
import type { LauncherNative } from '../../../src/native/launcher';
import { SystemAlerts } from '../../../src/system/alerts';
import {
  ADDRESS_KEEP_MS,
  ALERTS_EVERY_MS,
  type FetchAddress,
  GAUGE_EVERY_MS,
  type RunCommand,
  SystemGauges,
} from '../../../src/system/gauges';
import { Sampler } from '../../../src/system/sample';

const settle = () => new Promise<void>((done) => setImmediate(done));

const OFF: AlertSettings = { disk: false, battery: false, cpu: false };

interface Options {
  shown?: GaugeId[];
  alerts?: AlertSettings;
  active?: boolean;
  battery?: PowerSource | null;
  native?: boolean;
  run?: RunCommand | null;
  fetchAddress?: FetchAddress | null;
  diskFree?: number | null;
}

function made(options: Options = {}) {
  const state = {
    now: 1_000_000,
    shown: options.shown ?? [],
    alerts: options.alerts ?? OFF,
    active: options.active ?? true,
    ticks: { user: 0, system: 0, idle: 0, nice: 0 } as CpuTicks,
    net: [
      { name: 'en0', up: true, loopback: false, received: 0, sent: 0 },
    ] as InterfaceCounts[],
    processes: [] as ProcessUsage[],
    battery:
      options.battery === undefined
        ? ({
            onBattery: true,
            percent: 50,
            charging: false,
            charged: false,
            minutesLeft: 135,
            minutesToFull: -1,
          } as PowerSource)
        : options.battery,
    diskFree: options.diskFree === undefined ? 100e9 : options.diskFree,
  };
  const reads: string[] = [];
  const native = {
    cpuTicks: () => {
      reads.push('cpu');
      return { ...state.ticks };
    },
    memoryCounts: () => {
      reads.push('memory');
      return {
        total: 16e9,
        pageSize: 16384,
        free: 0,
        internal: 400_000,
        purgeable: 0,
        external: 0,
        wired: 100_000,
        compressed: 0,
      };
    },
    powerSource: () => state.battery,
    networkCounts: () => {
      reads.push('network');
      return state.net.map((one) => ({ ...one }));
    },
    processUsage: () => {
      reads.push('processes');
      return state.processes.map((one) => ({ ...one }));
    },
  } as unknown as LauncherNative;
  const timers: { fn: () => void; ms: number; stopped: boolean }[] = [];
  const told: GaugeLine[][] = [];
  const notes: { title: string; body: string }[] = [];
  const fetched: string[] = [];
  const ran: string[][] = [];
  const disks: number[] = [];
  const sampler = new Sampler({
    native: () => (options.native === false ? null : native),
    now: () => state.now,
    diskFree: async () => {
      disks.push(state.now);
      return state.diskFree;
    },
  });
  const alerts = new SystemAlerts({
    on: () => state.alerts,
    notify: (title, body) => notes.push({ title, body }),
  });
  const run: RunCommand =
    options.run === undefined
      ? async (file, args) => {
          ran.push([file, ...args]);
          return '';
        }
      : (options.run ?? (async () => '')); // replaced below where null
  const fetchAddress: FetchAddress =
    options.fetchAddress ??
    (async (url) => {
      fetched.push(url);
      return { ok: true, text: async () => '81.2.69.160\n' };
    });
  const gauges = new SystemGauges({
    sampler,
    alerts,
    shown: () => state.shown,
    active: () => state.active,
    publish: (lines) => told.push(lines),
    notify: (title, body) => notes.push({ title, body }),
    every: (fn, ms) => {
      const timer = { fn, ms, stopped: false };
      timers.push(timer);
      return () => {
        timer.stopped = true;
      };
    },
    wait: async (ms) => {
      state.now += ms;
    },
    ...(options.run !== null && { run }),
    ...(options.fetchAddress !== null && { fetchAddress }),
    interfaces: () => ({
      en0: [{ address: '192.168.1.40', family: 'IPv4', internal: false }],
    }),
    now: () => state.now,
    log: () => {},
  });
  /** The timer running now, if one is. */
  const timer = () => timers.filter((one) => !one.stopped).at(-1) ?? null;
  /** A round of the timer, a period later, with the Mac busy by `busy`. */
  const tick = async (busy = 0.25, bytes = 0) => {
    const live = timer();
    assert.ok(live, 'a timer runs');
    state.now += live.ms;
    const ticks = live.ms / 10;
    state.ticks = {
      user: state.ticks.user + ticks * busy,
      system: state.ticks.system,
      idle: state.ticks.idle + ticks * (1 - busy),
      nice: state.ticks.nice,
    };
    state.net = state.net.map((one) => ({
      ...one,
      received: one.received + bytes,
      sent: one.sent + bytes / 10,
    }));
    live.fn();
    await settle();
  };
  return {
    gauges,
    state,
    reads,
    timers,
    timer,
    tick,
    told,
    notes,
    fetched,
    ran,
    disks,
  };
}

describe('when the Mac is read', () => {
  test('with no gauge shown and no alert on, nothing is read at all', async () => {
    const t = made();
    t.gauges.sync();
    await settle();
    assert.equal(t.timer(), null);
    assert.deepEqual(t.reads, []);
    assert.deepEqual(t.disks, []);
  });

  test('with the launcher off, nothing is read, whatever is chosen', async () => {
    const t = made({ shown: ['cpu'], alerts: DEFAULT_ALERTS, active: false });
    t.gauges.sync();
    await settle();
    assert.equal(t.timer(), null);
    assert.deepEqual(t.reads, []);
  });

  test('a gauge shown reads every two seconds', () => {
    const t = made({ shown: ['cpu'] });
    t.gauges.sync();
    assert.equal(t.timer()?.ms, GAUGE_EVERY_MS);
  });

  test('alerts alone read every thirty seconds', () => {
    const t = made({ alerts: DEFAULT_ALERTS });
    t.gauges.sync();
    assert.equal(t.timer()?.ms, ALERTS_EVERY_MS);
  });

  test('only what is shown is read', async () => {
    const t = made({ shown: ['memory'] });
    t.gauges.sync();
    await settle();
    await t.tick();
    assert.deepEqual([...new Set(t.reads)], ['memory']);
  });

  test('turning the last gauge off stops the readings', async () => {
    const t = made({ shown: ['cpu'] });
    t.gauges.sync();
    const first = t.timer();
    t.state.shown = [];
    t.gauges.sync();
    assert.equal(first?.stopped, true);
    assert.equal(t.timer(), null);
  });
});

describe('what the screen is told', () => {
  test('a gauge turned on shows at once, with a dash until it can tell', async () => {
    const t = made({ shown: ['cpu'] });
    t.gauges.sync();
    assert.deepEqual(t.told[0], [
      { id: 'cpu', title: '–', level: null, label: 'CPU' },
    ]);
    await settle();
    await t.tick(0.25);
    assert.deepEqual(t.told.at(-1), [
      { id: 'cpu', title: '25%', level: 0.25, label: 'CPU 25%' },
    ]);
  });

  test('nothing is told again while nothing changed', async () => {
    const t = made({ shown: ['cpu'] });
    t.gauges.sync();
    await settle();
    await t.tick(0.25);
    const count = t.told.length;
    await t.tick(0.25);
    await t.tick(0.25);
    assert.equal(t.told.length, count);
    await t.tick(0.5);
    assert.equal(t.told.length, count + 1);
  });

  test('every gauge says what it reads', async () => {
    const t = made({ shown: ['cpu', 'memory', 'battery', 'network'] });
    t.gauges.sync();
    await settle();
    await t.tick(0.1, 2_400_000);
    assert.deepEqual(
      t.told.at(-1)?.map(({ title }) => title),
      ['10%', '51%', '2:15', '↓ 1.2 MB/s ↑ 120 KB/s'],
    );
  });

  test('a gauge turned off leaves at once', async () => {
    const t = made({ shown: ['cpu', 'memory'] });
    t.gauges.sync();
    await settle();
    t.state.shown = ['memory'];
    t.gauges.sync();
    assert.deepEqual(
      t.told.at(-1)?.map(({ id }) => id),
      ['memory'],
    );
  });

  test('the launcher turned off takes every gauge away', async () => {
    const t = made({ shown: ['cpu'] });
    t.gauges.sync();
    await settle();
    t.state.active = false;
    t.gauges.sync();
    assert.deepEqual(t.told.at(-1), []);
    assert.deepEqual(t.gauges.lines(), []);
  });

  test('a battery gauge on a Mac without one isn’t shown', async () => {
    const t = made({ shown: ['battery', 'cpu'], battery: null });
    assert.deepEqual(t.gauges.available(), ['cpu', 'memory', 'network']);
    t.gauges.sync();
    assert.deepEqual(
      t.told.at(-1)?.map(({ id }) => id),
      ['cpu'],
    );
  });

  test('without the native part no gauge can show', () => {
    const t = made({ shown: ['cpu'], native: false });
    assert.deepEqual(t.gauges.available(), []);
    t.gauges.sync();
    assert.equal(t.timer(), null);
  });
});

describe('the menus', () => {
  const safari = '/Applications/Safari.app/Contents/MacOS/Safari';
  const mail = '/System/Applications/Mail.app/Contents/MacOS/Mail';

  test('the CPU’s menu has its details and the apps that used the most', async () => {
    const t = made({ shown: ['cpu'] });
    t.state.processes = [
      {
        pid: 1,
        name: 'Safari',
        path: safari,
        cpuNs: 0,
        memory: 0,
        energyNj: null,
      },
      { pid: 2, name: 'Mail', path: mail, cpuNs: 0, memory: 0, energyNj: null },
    ];
    t.gauges.sync();
    await settle();
    // The processes kept as the gauge showed; then a round of use.
    t.state.processes = [
      {
        pid: 1,
        name: 'Safari',
        path: safari,
        cpuNs: 5e9,
        memory: 0,
        energyNj: null,
      },
      {
        pid: 2,
        name: 'Mail',
        path: mail,
        cpuNs: 1e9,
        memory: 0,
        energyNj: null,
      },
    ];
    await t.tick(0.3);
    const menu = await t.gauges.menu('cpu');
    assert.equal(menu.title, 'CPU');
    assert.deepEqual(menu.lines, ['User: 30%', 'System: 0%', 'Idle: 70%']);
    assert.deepEqual(
      menu.apps.map(({ name }) => name),
      ['Safari', 'Mail'],
    );
    assert.equal(menu.test, undefined);
  });

  test('a menu opened before there is a span waits a moment to measure', async () => {
    const t = made({ shown: ['memory'] });
    t.state.processes = [
      {
        pid: 1,
        name: 'Safari',
        path: safari,
        cpuNs: 0,
        memory: 2e9,
        energyNj: null,
      },
    ];
    const before = t.state.now;
    const menu = await t.gauges.menu('battery');
    assert.ok(t.state.now > before);
    assert.equal(menu.lines[0], '50%, on battery');
  });

  test('the memory’s menu lists what each app holds', async () => {
    const t = made({ shown: ['memory'] });
    t.state.processes = [
      {
        pid: 1,
        name: 'Safari',
        path: safari,
        cpuNs: 0,
        memory: 2e9,
        energyNj: null,
      },
      {
        pid: 2,
        name: 'Mail',
        path: mail,
        cpuNs: 0,
        memory: 3e8,
        energyNj: null,
      },
    ];
    const menu = await t.gauges.menu('memory');
    assert.deepEqual(menu.apps, [
      { name: 'Safari', value: '2.0 GB' },
      { name: 'Mail', value: '300 MB' },
    ]);
  });

  test('a gauge this Mac can’t show has no menu', async () => {
    const t = made({ battery: null });
    await assert.rejects(t.gauges.menu('battery'), /can’t show that gauge/);
  });
});

describe('the public address', () => {
  test('it is never asked for by the rounds, nor by another menu', async () => {
    const t = made({ shown: ['cpu', 'network'], alerts: DEFAULT_ALERTS });
    t.gauges.sync();
    await settle();
    for (let i = 0; i < 5; i += 1) await t.tick(0.5, 1000);
    await t.gauges.menu('cpu');
    await t.gauges.menu('memory');
    assert.deepEqual(t.fetched, []);
  });

  test('it is asked for once as the network’s menu opens, and kept a minute', async () => {
    const t = made({ shown: ['network'] });
    const menu = await t.gauges.menu('network');
    assert.deepEqual(t.fetched, ['https://api.ipify.org']);
    assert.ok(menu.lines.includes('Public IP: 81.2.69.160'));
    assert.ok(menu.lines.includes('Local IP: 192.168.1.40'));
    await t.gauges.menu('network');
    assert.equal(t.fetched.length, 1);
    t.state.now += ADDRESS_KEEP_MS;
    await t.gauges.menu('network');
    assert.equal(t.fetched.length, 2);
  });

  test('offline, or an answer that is no address, says it isn’t known', async () => {
    const offline = made({
      fetchAddress: async () => {
        throw new Error('offline');
      },
    });
    assert.ok(
      (await offline.gauges.menu('network')).lines.includes(
        'Public IP: not known',
      ),
    );
    const odd = made({
      fetchAddress: async () => ({ ok: true, text: async () => '999.1.1.1' }),
    });
    assert.ok(
      (await odd.gauges.menu('network')).lines.includes('Public IP: not known'),
    );
    const refused = made({
      fetchAddress: async () => ({ ok: false, text: async () => '1.2.3.4' }),
    });
    assert.ok(
      (await refused.gauges.menu('network')).lines.includes(
        'Public IP: not known',
      ),
    );
  });

  test('a reset forgets it, so it is asked for again', async () => {
    const t = made();
    await t.gauges.menu('network');
    t.gauges.forget();
    await t.gauges.menu('network');
    assert.equal(t.fetched.length, 2);
  });

  test('the network gauge turned off forgets it, and the last test', async () => {
    const t = made({
      shown: ['network'],
      run: async (file) =>
        file.endsWith('networkQuality')
          ? JSON.stringify({ dl_throughput: 1e8, ul_throughput: 1e7 })
          : '',
    });
    t.gauges.sync();
    await t.gauges.menu('network');
    t.gauges.testConnection();
    await settle();
    await settle();
    t.state.shown = [];
    t.gauges.sync();
    t.state.shown = ['network'];
    t.gauges.sync();
    const menu = await t.gauges.menu('network');
    assert.equal(t.fetched.length, 2);
    assert.deepEqual(menu.test, { running: false, last: null });
  });
});

describe('the network’s apps', () => {
  test('nettop’s processes are told by their apps', async () => {
    const safari = '/Applications/Safari.app/Contents/MacOS/Safari';
    const t = made({
      run: async (file) => {
        assert.equal(file, '/usr/bin/nettop');
        return [
          'time,,bytes_in,bytes_out,',
          't,Safari.10,0,0,',
          'time,,bytes_in,bytes_out,',
          't,Safari.10,1000000,1000,',
          't,Safari Helper.11,200000,1000,',
          't,mDNSResponder.90,4000,0,',
        ].join('\n');
      },
    });
    t.state.processes = [
      {
        pid: 10,
        name: 'Safari',
        path: safari,
        cpuNs: 0,
        memory: 0,
        energyNj: null,
      },
      {
        pid: 11,
        name: 'Safari Helper',
        path: '/Applications/Safari.app/Contents/XPCServices/H.xpc/H',
        cpuNs: 0,
        memory: 0,
        energyNj: null,
      },
    ];
    const menu = await t.gauges.menu('network');
    assert.deepEqual(menu.apps, [
      { name: 'Safari', value: '↓ 1.2 MB/s ↑ 2.0 KB/s' },
      { name: 'mDNSResponder', value: '↓ 4.0 KB/s ↑ 0 KB/s' },
    ]);
  });

  test('nettop failing lists no apps, and the menu still opens', async () => {
    const t = made({
      run: async () => {
        throw new Error('timed out');
      },
    });
    const menu = await t.gauges.menu('network');
    assert.deepEqual(menu.apps, []);
    assert.ok(menu.lines.length > 0);
  });
});

describe('Test Connection', () => {
  const result = JSON.stringify({
    dl_throughput: 245_000_000,
    ul_throughput: 22_000_000,
  });

  test('how it went is said, and kept for the menu', async () => {
    const runs: string[] = [];
    const t = made({
      run: async (file, args) => {
        runs.push([file, ...args].join(' '));
        return file.endsWith('networkQuality') ? result : '';
      },
    });
    t.gauges.testConnection();
    assert.equal(t.gauges.testing(), true);
    await settle();
    await settle();
    assert.deepEqual(t.notes, [
      { title: 'Connection Test', body: '245 Mbps down, 22 Mbps up' },
    ]);
    assert.equal(t.gauges.testing(), false);
    assert.ok(runs.includes('/usr/bin/networkQuality -c'));
    const menu = await t.gauges.menu('network');
    assert.deepEqual(menu.test, {
      running: false,
      last: '245 Mbps down, 22 Mbps up',
    });
  });

  test('one under way isn’t started again', async () => {
    let started = 0;
    let finish: (text: string) => void = () => {};
    const t = made({
      run: (file) => {
        if (!file.endsWith('networkQuality')) return Promise.resolve('');
        started += 1;
        return new Promise((done) => {
          finish = done;
        });
      },
    });
    t.gauges.testConnection();
    t.gauges.testConnection();
    assert.equal(started, 1);
    assert.equal((await t.gauges.menu('network')).test?.running, true);
    finish(result);
    await settle();
    await settle();
    t.gauges.testConnection();
    assert.equal(started, 2);
  });

  test('a test that fails says so plainly', async () => {
    const t = made({
      run: async () => {
        throw new Error('networkQuality: no route to host /private/var/x');
      },
    });
    t.gauges.testConnection();
    await settle();
    await settle();
    assert.equal(t.notes.length, 1);
    assert.equal(t.notes[0].title, 'Connection Test Failed');
    assert.doesNotMatch(t.notes[0].body, /\/|networkQuality/);
  });

  test('stopped as the core ends, it says nothing', async () => {
    let signal: AbortSignal | undefined;
    const t = made({
      run: (_file, _args, options) => {
        signal = options.signal;
        return new Promise((_done, fail) =>
          options.signal?.addEventListener('abort', () =>
            fail(new Error('aborted')),
          ),
        );
      },
    });
    t.gauges.testConnection();
    t.gauges.stop();
    await settle();
    await settle();
    assert.equal(signal?.aborted, true);
    assert.deepEqual(t.notes, []);
  });

  test('where nothing can be run, it is refused', () => {
    const t = made({ run: null });
    assert.throws(() => t.gauges.testConnection(), /can’t be tested/);
  });
});

describe('System Alerts as the Mac is read', () => {
  test('a disk nearly full is said once, and read at most once a minute', async () => {
    const t = made({ alerts: { ...OFF, disk: true }, diskFree: 5e9 });
    t.gauges.sync();
    await settle();
    for (let i = 0; i < 6; i += 1) await t.tick();
    assert.deepEqual(t.notes, [
      {
        title: 'Disk Almost Full',
        body: 'Only 5.0 GB is free on your startup disk.',
      },
    ]);
    // At the start and then every other round of thirty seconds.
    assert.equal(t.disks.length, 4);
  });

  test('a low battery is said while the gauges show', async () => {
    const t = made({
      shown: ['cpu'],
      alerts: { ...OFF, battery: true },
      battery: {
        onBattery: true,
        percent: 9,
        charging: false,
        charged: false,
        minutesLeft: 20,
        minutesToFull: -1,
      },
    });
    t.gauges.sync();
    await settle();
    await t.tick();
    await t.tick();
    assert.deepEqual(
      t.notes.map(({ title }) => title),
      ['Battery Low'],
    );
  });

  test('a busy CPU is said after two minutes of readings', async () => {
    const t = made({ alerts: { ...OFF, cpu: true } });
    t.gauges.sync();
    await settle();
    for (let i = 0; i < 3; i += 1) await t.tick(0.95);
    assert.deepEqual(t.notes, []);
    await t.tick(0.95);
    assert.deepEqual(
      t.notes.map(({ title }) => title),
      ['CPU Busy'],
    );
  });

  test('alerts turned off say nothing, and stop the readings', async () => {
    const t = made({ alerts: { ...OFF, disk: true }, diskFree: 5e9 });
    t.state.alerts = OFF;
    t.gauges.sync();
    await settle();
    assert.equal(t.timer(), null);
    assert.deepEqual(t.notes, []);
  });

  test('stopped, nothing more is read', async () => {
    const t = made({ shown: ['cpu'], alerts: DEFAULT_ALERTS });
    t.gauges.sync();
    await settle();
    t.gauges.stop();
    assert.equal(t.timer(), null);
    assert.deepEqual(t.gauges.lines(), []);
  });
});
