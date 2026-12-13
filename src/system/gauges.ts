// SPDX-License-Identifier: GPL-3.0-or-later
// The menu bar's gauges and the system alerts, as one round of readings:
// every two seconds while a gauge is shown, every thirty while only alerts
// are on, and none at all otherwise. Each round's gauges are told to the
// launcher's screen only when they change, and drawn there; each gauge's
// menu is worked out as it opens. The network's menu asks for the public
// address then, and only then, and runs `nettop` for the apps moving the
// most; Test Connection runs macOS's own `networkQuality`, and says how it
// went in a notification, whoever is still connected by then.
import { execFile } from 'node:child_process';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

import {
  batteryLines,
  batteryTitle,
  cpuLines,
  GAUGE_NAMES,
  type GaugeId,
  type GaugeLine,
  type GaugeMenu,
  memoryLines,
  NO_READING,
  networkTitle,
  percent,
  rate,
  topCpu,
  topEnergy,
  topMemory,
  topTraffic,
} from '../../shared/system/gauges';
import {
  addressText,
  type InterfaceAddress,
  localAddresses,
  PUBLIC_ADDRESS_URL,
  PUBLIC_ADDRESS_WAIT_MS,
  readConnectionTest,
  readNettop,
  TEST_LIMIT_MS,
  testLine,
} from '../../shared/system/network';
import { appOf } from '../../shared/system/readings';
import type { SystemAlerts } from './alerts';
import type { Part, Reading, Sampler } from './sample';

/** How often the gauges are read while one is shown. */
export const GAUGE_EVERY_MS = 2000;
/** How often the Mac is read while only alerts are on. */
export const ALERTS_EVERY_MS = 30_000;
/** The disk changes slowly, and is read at most this often. */
export const DISK_EVERY_MS = 60_000;
/** While the CPU or battery gauge shows, the processes are kept this often,
 *  so their menus can say which apps used the most without a wait. */
export const PROCESSES_EVERY_MS = 10_000;
/** A menu tells apps' use over at least this long, waiting if it must. */
export const MIN_SPAN_MS = 500;
export const SPAN_WAIT_MS = 1000;
/** The public address is asked for again only after this long. */
export const ADDRESS_KEEP_MS = 60_000;
/** How long `nettop` may take for its two readings, a second apart. */
const NETTOP_LIMIT_MS = 5000;

/** Runs a program to its end; what it printed, or a rejection. */
export type RunCommand = (
  file: string,
  args: readonly string[],
  options: { timeoutMs: number; signal?: AbortSignal },
) => Promise<string>;

/** Asks the echo for the public address. */
export type FetchAddress = (
  url: string,
  init: {
    signal: AbortSignal;
    redirect: 'error';
    credentials: 'omit';
    referrerPolicy: 'no-referrer';
    headers: Record<string, string>;
  },
) => Promise<{ ok: boolean; text(): Promise<string> }>;

export interface SystemGaugesDeps {
  sampler: Sampler;
  alerts: SystemAlerts;
  /** The gauges the person chose to show. */
  shown: () => readonly GaugeId[];
  /** Whether gauges and alerts may run now: the launcher is on. */
  active: () => boolean;
  /** Tells the launcher's screen the gauges as they now are. */
  publish: (lines: GaugeLine[]) => void;
  notify: (title: string, body: string) => void;
  /** Calls `fn` every `ms`, until what it returns is called. */
  every?: (fn: () => void, ms: number) => () => void;
  wait?: (ms: number) => Promise<void>;
  /** Runs `nettop` and `networkQuality`. Without it neither is run: no
   *  apps are listed for the network, and no connection is tested. */
  run?: RunCommand;
  /** Without it the public address is never asked for. */
  fetchAddress?: FetchAddress;
  /** The Mac's interfaces and their addresses, as Node lists them. */
  interfaces?: () => Record<string, InterfaceAddress[] | undefined>;
  now?: () => number;
  log?: (message: string, error: unknown) => void;
}

/** Runs a program with execFile, for what it prints. */
export const runCommand: RunCommand = (file, args, { timeoutMs, signal }) =>
  new Promise((resolve, reject) =>
    execFile(
      file,
      [...args],
      { timeout: timeoutMs, signal, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(String(stdout))),
    ),
  );

const defaultEvery = (fn: () => void, ms: number) => {
  const timer = setInterval(fn, ms);
  // Never what keeps the core running.
  timer.unref();
  return () => clearInterval(timer);
};

export class SystemGauges {
  readonly #deps: SystemGaugesDeps;
  /** The round's period now; null while nothing is read. */
  #period: number | null = null;
  #stopTimer: (() => void) | null = null;
  #reading = false;
  #latest: Reading | null = null;
  #lines: GaugeLine[] = [];
  #told = '[]';
  #diskAt: number | null = null;
  #address: { at: number; value: string } | null = null;
  #test: AbortController | null = null;
  #lastTest: string | null = null;
  #stopped = false;

  constructor(deps: SystemGaugesDeps) {
    this.#deps = deps;
  }

  #now(): number {
    return (this.#deps.now ?? Date.now)();
  }

  /** Which gauges this Mac can show. */
  available(): GaugeId[] {
    return this.#deps.sampler.available();
  }

  /** The gauges to draw: those chosen that this Mac can show, while the
   *  launcher is on. */
  #showing(): GaugeId[] {
    if (this.#stopped || !this.#deps.active()) return [];
    const can = new Set(this.available());
    return this.#deps.shown().filter((id) => can.has(id));
  }

  #alerting(): boolean {
    return !this.#stopped && this.#deps.active() && this.#deps.alerts.wanted();
  }

  /** The gauges as they are drawn now. */
  lines(): GaugeLine[] {
    return this.#lines.map((line) => ({ ...line }));
  }

  /**
   * Starts, changes or stops the rounds of readings for what is shown and
   * on now; called as the launcher turns on or off and as a setting
   * changes. A gauge turned off goes from the menu bar at once, and one
   * turned on shows at once, with a dash until it can tell.
   */
  sync(): void {
    const gauges = this.#showing();
    const alerting = this.#alerting();
    const period =
      gauges.length > 0 ? GAUGE_EVERY_MS : alerting ? ALERTS_EVERY_MS : null;
    if (period !== this.#period) {
      this.#stopTimer?.();
      this.#stopTimer = null;
      this.#period = period;
      if (period !== null) {
        this.#stopTimer = (this.#deps.every ?? defaultEvery)(
          () => this.#round(),
          period,
        );
      }
    }
    if (period === null) {
      // Nothing is read: nothing from before is kept to tell from, nor any
      // process seen, and what was said may be said again once it starts.
      this.#deps.sampler.forgetAll();
      this.#latest = null;
      this.#diskAt = null;
    }
    if (!alerting) this.#deps.alerts.forget();
    // The network's gauge gone, what its menu showed goes with it.
    if (!gauges.includes('network') && this.#test === null) this.forget();
    this.#lines = gauges.map(
      (id) =>
        this.#lines.find((line) => line.id === id) ?? lineOf(id, this.#latest),
    );
    this.#tell();
    // The first round at once, so the next can tell use from it.
    if (period !== null) this.#round();
  }

  /** Stops for good, as the core ends: no more rounds, and a connection
   *  test under way is stopped. */
  stop(): void {
    this.#stopped = true;
    this.#test?.abort();
    this.#test = null;
    this.sync();
  }

  #tell(): void {
    const told = JSON.stringify(this.#lines);
    if (told === this.#told) return;
    this.#told = told;
    try {
      this.#deps.publish(this.lines());
    } catch (error) {
      this.#log('The gauges couldn’t be told:', error);
    }
  }

  /** One round: the readings that what is shown and on needs, the gauges
   *  drawn from them, and the alerts checked. */
  #round(): void {
    if (this.#reading) return;
    this.#reading = true;
    this.#read()
      .catch((error) => this.#log('The Mac couldn’t be read:', error))
      .finally(() => {
        this.#reading = false;
      });
  }

  async #read(): Promise<void> {
    const gauges = this.#showing();
    const alerting = this.#alerting();
    if (gauges.length === 0 && !alerting) return;
    const on = alerting ? this.#deps.alerts.settings() : null;
    const parts = new Set<Part>(gauges);
    if (on?.cpu) parts.add('cpu');
    if (on?.battery && this.available().includes('battery')) {
      parts.add('battery');
    }
    const at = this.#now();
    const diskDue =
      on?.disk === true &&
      (this.#diskAt === null || at - this.#diskAt >= DISK_EVERY_MS);
    if (diskDue) parts.add('disk');
    // What was read before for a part no longer read is no good later.
    const unread = new Set<Part>(['cpu', 'network']);
    for (const part of parts) unread.delete(part);
    this.#deps.sampler.forget(unread);
    const reading = await this.#deps.sampler.read(parts);
    if (diskDue) this.#diskAt = reading.at;
    // Things may have changed while it read: the rest goes by what is so
    // now.
    const showing = this.#showing();
    this.#latest = reading;
    if (showing.includes('cpu') || showing.includes('battery')) {
      const age = this.#deps.sampler.processesAge();
      if (age === null || age >= PROCESSES_EVERY_MS) {
        this.#deps.sampler.keepProcesses();
      }
    }
    this.#lines = showing.map((id) => lineOf(id, reading));
    this.#tell();
    if (this.#alerting()) {
      this.#deps.alerts.check({
        at: reading.at,
        ...(reading.diskFree !== undefined && { diskFree: reading.diskFree }),
        ...(reading.battery !== undefined && { battery: reading.battery }),
        ...(reading.cpu !== undefined && {
          cpuBusy: reading.cpu?.busy ?? null,
        }),
      });
    }
  }

  /** A gauge's menu, as it opens. */
  async menu(id: GaugeId): Promise<GaugeMenu> {
    if (!this.available().includes(id)) {
      throw new Error('This Mac can’t show that gauge.');
    }
    const title = GAUGE_NAMES[id];
    if (id === 'network') return this.#networkMenu();
    const reading = await this.#fresh(id);
    if (id === 'cpu') {
      const use = reading.cpu;
      const span = await this.#apps();
      return {
        id,
        title,
        lines: use ? cpuLines(use) : [NO_READING],
        apps: span ? topCpu(span.apps, span.ms) : [],
      };
    }
    if (id === 'memory') {
      const use = reading.memory;
      const span = this.#deps.sampler.appsSince();
      return {
        id,
        title,
        lines: use ? memoryLines(use) : [NO_READING],
        apps: span ? topMemory(span.apps) : [],
      };
    }
    const power = reading.battery;
    const span = await this.#apps();
    return {
      id,
      title,
      lines: power ? batteryLines(power) : [NO_READING],
      apps: span ? topEnergy(span.apps) : [],
    };
  }

  /** The latest round's reading of a gauge, if it is recent; else one
   *  taken now. */
  async #fresh(id: Exclude<GaugeId, 'network'>): Promise<Reading> {
    const latest = this.#latest;
    if (
      latest &&
      latest[id] !== undefined &&
      latest[id] !== null &&
      this.#now() - latest.at <= 2 * GAUGE_EVERY_MS
    ) {
      return latest;
    }
    const parts = new Set<Part>([id]);
    let reading = await this.#deps.sampler.read(parts);
    // The processor tells its use only against a reading before.
    if (id === 'cpu' && !reading.cpu) {
      await this.#wait(SPAN_WAIT_MS);
      reading = await this.#deps.sampler.read(parts);
    }
    return reading;
  }

  /** Each app's use over a span long enough to mean something. */
  async #apps() {
    let span = this.#deps.sampler.appsSince();
    if (span && span.ms < MIN_SPAN_MS) {
      await this.#wait(SPAN_WAIT_MS);
      span = this.#deps.sampler.appsSince();
    }
    return span && span.ms > 0 ? span : null;
  }

  async #networkMenu(): Promise<GaugeMenu> {
    const latest = this.#latest;
    const recent =
      latest?.network && this.#now() - latest.at <= 2 * GAUGE_EVERY_MS
        ? latest.network
        : null;
    const [traffic, address] = await Promise.all([
      this.#traffic(),
      this.publicAddress(),
    ]);
    const local = localAddresses(
      (this.#deps.interfaces ?? networkInterfaces)(),
    );
    const lines = [
      ...(recent
        ? [`Down: ${rate(recent.down)}`, `Up: ${rate(recent.up)}`]
        : []),
      ...(local.length > 0
        ? local.map((one) => `Local IP: ${one}`)
        : ['Local IP: not connected']),
      `Public IP: ${address ?? 'not known'}`,
    ];
    return {
      id: 'network',
      title: GAUGE_NAMES.network,
      lines,
      apps: traffic,
      test: { running: this.#test !== null, last: this.#lastTest },
    };
  }

  /** The apps moving the most now, as `nettop` saw them over a second. */
  async #traffic() {
    const run = this.#deps.run;
    if (!run) return [];
    let text: string;
    try {
      text = await run(
        '/usr/bin/nettop',
        [
          '-P',
          '-L',
          '2',
          '-s',
          '1',
          '-d',
          '-x',
          '-n',
          '-J',
          'bytes_in,bytes_out',
        ],
        { timeoutMs: NETTOP_LIMIT_MS },
      );
    } catch (error) {
      this.#log('The network’s apps couldn’t be read:', error);
      return [];
    }
    // Each process goes by its app, where it is one of the person's.
    const apps = new Map(
      this.#deps.sampler.processes().map((one) => [one.pid, appOf(one)]),
    );
    return topTraffic(
      readNettop(text).map((one) => ({
        name: apps.get(one.pid) ?? one.name,
        down: one.received,
        up: one.sent,
      })),
    );
  }

  /** The Mac's address as the internet sees it: asked for as the menu
   *  opens, or the launcher's row for it is run, and kept for a minute;
   *  null where it couldn't be had. */
  async publicAddress(): Promise<string | null> {
    const kept = this.#address;
    if (kept && this.#now() - kept.at < ADDRESS_KEEP_MS) return kept.value;
    const fetchAddress = this.#deps.fetchAddress;
    if (!fetchAddress) return null;
    try {
      const response = await fetchAddress(PUBLIC_ADDRESS_URL, {
        signal: AbortSignal.timeout(PUBLIC_ADDRESS_WAIT_MS),
        redirect: 'error',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        headers: { Accept: 'text/plain' },
      });
      if (!response.ok) return null;
      const text = addressText((await response.text()).slice(0, 100));
      if (text === null || isIP(text) === 0) return null;
      this.#address = { at: this.#now(), value: text };
      return text;
    } catch {
      // Offline, or the echo didn't answer in time: it isn't known.
      return null;
    }
  }

  /** Whether a connection test is under way. */
  testing(): boolean {
    return this.#test !== null;
  }

  /**
   * Test Connection: macOS's own test of the connection's speed, which
   * takes a while. How it went is said in a notification and kept for the
   * network's menu. One already under way isn't started again.
   */
  testConnection(): void {
    const run = this.#deps.run;
    if (!run) throw new Error('The connection can’t be tested on this Mac.');
    if (this.#test || this.#stopped) return;
    const test = new AbortController();
    this.#test = test;
    run('/usr/bin/networkQuality', ['-c'], {
      timeoutMs: TEST_LIMIT_MS,
      signal: test.signal,
    })
      .then((text) => readConnectionTest(text))
      .catch((error) => {
        if (!test.signal.aborted) {
          this.#log('The connection couldn’t be tested:', error);
        }
        return null;
      })
      .then((result) => {
        if (this.#test === test) this.#test = null;
        // Stopped as the core ended: there is nobody to tell.
        if (test.signal.aborted) return;
        if (result) {
          this.#lastTest = testLine(result);
          this.#deps.notify('Connection Test', this.#lastTest);
        } else {
          this.#deps.notify(
            'Connection Test Failed',
            'The connection couldn’t be tested. Check that your Mac is online.',
          );
        }
      })
      .catch((error) => this.#log('A connection test couldn’t end:', error));
  }

  /** Forgets the public address and how the last test went, which a reset
   *  leaves nothing of. */
  forget(): void {
    this.#address = null;
    this.#lastTest = null;
  }

  #wait(ms: number): Promise<void> {
    return (
      this.#deps.wait ??
      ((n: number) => new Promise<void>((done) => setTimeout(done, n)))
    )(ms);
  }

  #log(message: string, error: unknown): void {
    (this.#deps.log ?? console.error)(`[system] ${message}`, error);
  }
}

/** A gauge as a reading draws it; a dash where the reading can't tell. */
export function lineOf(id: GaugeId, reading: Reading | null): GaugeLine {
  const name = GAUGE_NAMES[id];
  const line = (title: string, level: number | null): GaugeLine => ({
    id,
    title,
    level,
    label: title === NO_READING ? name : `${name} ${title}`,
  });
  if (id === 'cpu') {
    const use = reading?.cpu;
    return use ? line(percent(use.busy), use.busy) : line(NO_READING, null);
  }
  if (id === 'memory') {
    const use = reading?.memory;
    return use ? line(percent(use.share), use.share) : line(NO_READING, null);
  }
  if (id === 'battery') {
    const power = reading?.battery;
    if (!power) return line(NO_READING, null);
    return line(
      batteryTitle(power),
      power.percent === null ? null : power.percent / 100,
    );
  }
  const net = reading?.network;
  return net
    ? line(networkTitle(net.down, net.up), null)
    : line(NO_READING, null);
}
