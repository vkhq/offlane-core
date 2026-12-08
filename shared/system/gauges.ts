// SPDX-License-Identifier: GPL-3.0-or-later
// The menu bar's gauges: which there are, what each says in the menu bar,
// and what its menu lists. The words are made here, from readings worked out
// in readings.ts, so every face shows the same. Pure: no Electron, Node or
// React.
import type { AppUsage, MemoryUse, PowerSource } from './readings';

export const GAUGES = ['cpu', 'memory', 'battery', 'network'] as const;
export type GaugeId = (typeof GAUGES)[number];

export const isGaugeId = (value: unknown): value is GaugeId =>
  typeof value === 'string' && (GAUGES as readonly string[]).includes(value);

/** What each is called, in Settings and at the top of its menu. */
export const GAUGE_NAMES: Record<GaugeId, string> = {
  cpu: 'CPU',
  memory: 'Memory',
  battery: 'Battery',
  network: 'Network',
};

/** The gauges asked for, each once, in the order they show in. */
export function gaugesOf(value: unknown): GaugeId[] {
  if (!Array.isArray(value)) return [];
  return GAUGES.filter((id) => value.includes(id));
}

/** A gauge in the menu bar, as it is drawn now. */
export interface GaugeLine {
  id: GaugeId;
  /** What it says beside its symbol: "12%", "2:15", "↓ 1.2 MB/s ↑ 4 KB/s".
   *  "–" until there are two readings to tell from. */
  title: string;
  /** How full it is, from 0 to 1, for a face that draws a bar; null where
   *  that means nothing (the network). */
  level: number | null;
  /** For VoiceOver: "CPU 12%". */
  label: string;
}

/** A row of a gauge's menu: an app and what it used. */
export interface GaugeApp {
  name: string;
  value: string;
}

/** A gauge's menu, as it is opened. */
export interface GaugeMenu {
  id: GaugeId;
  /** "CPU", at its top. */
  title: string;
  /** The details, each a line the menu shows as it is. */
  lines: string[];
  /** The apps that used the most, at most five, the most first; none
   *  where nothing could be measured. */
  apps: GaugeApp[];
  /** The network's alone: a connection test is under way, and how the last
   *  one went, if one has run. Its menu offers Test Connection while none
   *  is running. */
  test?: { running: boolean; last: string | null };
}

/** The most rows a gauge's menu lists. */
export const TOP_APPS = 5;

/** Until there is something to tell. */
export const NO_READING = '–';

/** A share as a whole percentage, from 0 to 1. */
export function percent(share: number): string {
  return `${Math.round(Math.min(1, Math.max(0, share)) * 100)}%`;
}

/** Bytes as Finder says them, in powers of 1000: "812 KB", "1.2 GB". */
export function bytes(n: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB', 'TB'];
  let value = Math.max(0, n);
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  if (unit === 0)
    return `${Math.round(value)} ${value === 1 ? 'byte' : 'bytes'}`;
  // One decimal below 10, and none from there, as a menu has little room;
  // never "1000 KB", which is 1.0 MB.
  const shown = value < 9.95 ? value.toFixed(1) : String(Math.round(value));
  if (shown === '1000' && unit < units.length - 1) {
    return `1.0 ${units[unit + 1]}`;
  }
  return `${shown} ${units[unit]}`;
}

/** A speed in bytes a second: "0 KB/s", "12 KB/s", "1.2 MB/s". Below a
 *  kilobyte it says 0 KB/s, so the title doesn't change width for noise. */
export function rate(bytesPerSecond: number): string {
  if (!(bytesPerSecond >= 1000)) {
    return bytesPerSecond >= 500 ? '1 KB/s' : '0 KB/s';
  }
  return `${bytes(bytesPerSecond)}/s`;
}

/** Minutes as hours and minutes, as a clock: "2:05". */
export function hoursMinutes(minutes: number): string {
  const whole = Math.max(0, Math.round(minutes));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

/** What the battery gauge says: the time left on battery, the charge on
 *  power. */
export function batteryTitle(power: PowerSource): string {
  if (power.onBattery) {
    if (power.minutesLeft >= 0) return hoursMinutes(power.minutesLeft);
    return power.percent === null ? NO_READING : percent(power.percent / 100);
  }
  return power.percent === null ? NO_READING : percent(power.percent / 100);
}

/** The battery's details, for its menu. */
export function batteryLines(power: PowerSource): string[] {
  const charge = power.percent === null ? null : percent(power.percent / 100);
  const lines: string[] = [];
  if (power.onBattery) {
    lines.push(charge ? `${charge}, on battery` : 'On battery');
    lines.push(
      power.minutesLeft >= 0
        ? `Time left: ${hoursMinutes(power.minutesLeft)}`
        : 'Time left: working it out',
    );
  } else if (power.charged || (!power.charging && power.percent === 100)) {
    lines.push(charge ? `${charge}, charged` : 'Charged');
  } else if (power.charging) {
    lines.push(charge ? `${charge}, charging` : 'Charging');
    if (power.minutesToFull > 0) {
      lines.push(`Time to full: ${hoursMinutes(power.minutesToFull)}`);
    }
  } else {
    lines.push(charge ? `${charge}, not charging` : 'Not charging');
  }
  lines.push(`Power source: ${power.onBattery ? 'Battery' : 'Power Adapter'}`);
  return lines;
}

/** The memory's details, for its menu. */
export function memoryLines(use: MemoryUse): string[] {
  return [
    `Used: ${bytes(use.used)} of ${bytes(use.total)}`,
    `App memory: ${bytes(use.apps)}`,
    `Wired: ${bytes(use.wired)}`,
    `Compressed: ${bytes(use.compressed)}`,
    `Cached files: ${bytes(use.cached)}`,
  ];
}

/** The processor's details, for its menu. */
export function cpuLines(use: {
  user: number;
  system: number;
  idle: number;
}): string[] {
  return [
    `User: ${percent(use.user)}`,
    `System: ${percent(use.system)}`,
    `Idle: ${percent(use.idle)}`,
  ];
}

/** The network's title: what comes down, then what goes up. */
export function networkTitle(down: number, up: number): string {
  return `↓ ${rate(down)} ↑ ${rate(up)}`;
}

/** The apps that used the most of one measure, most first, at most five;
 *  those that used none are left out. Ties go by name, so the menu doesn't
 *  shuffle. */
export function topApps<T extends { name: string }>(
  apps: readonly T[],
  measure: (app: T) => number,
  say: (value: number, app: T) => string,
): GaugeApp[] {
  return apps
    .map((app) => ({ app, value: measure(app) }))
    .filter(({ value }) => Number.isFinite(value) && value > 0)
    .sort((a, b) => b.value - a.value || a.app.name.localeCompare(b.app.name))
    .slice(0, TOP_APPS)
    .map(({ app, value }) => ({ name: app.name, value: say(value, app) }));
}

/** The apps that used the most processor time over `ms`, as a share of one
 *  core, as Activity Monitor counts: two busy cores make 200%. */
export function topCpu(apps: readonly AppUsage[], ms: number): GaugeApp[] {
  if (!(ms > 0)) return [];
  return topApps(
    apps,
    (app) => app.cpuNs / (ms * 1e6),
    (share) => `${Math.round(share * 100)}%`,
  ).filter(({ value }) => value !== '0%');
}

/** The apps holding the most memory now. */
export function topMemory(apps: readonly AppUsage[]): GaugeApp[] {
  return topApps(
    apps,
    (app) => app.memory,
    (n) => bytes(n),
  );
}

/**
 * The apps that used the most energy, each as its share of all the apps
 * used. Where macOS keeps no energy, processor time stands in for it, as
 * the larger part of what an app costs the battery.
 */
export function topEnergy(apps: readonly AppUsage[]): GaugeApp[] {
  const kept = apps.some((app) => app.energyNj !== null);
  const of = (app: AppUsage) => (kept ? (app.energyNj ?? 0) : app.cpuNs);
  const all = apps.reduce((sum, app) => sum + of(app), 0);
  if (!(all > 0)) return [];
  return topApps(apps, of, (n) => percent(n / all)).filter(
    ({ value }) => value !== '0%',
  );
}

/** One app's traffic, as the network's menu lists it. */
export interface AppTraffic {
  name: string;
  /** Bytes a second. */
  down: number;
  up: number;
}

/** The apps moving the most over the network, both ways together; an
 *  app's processes are added up. */
export function topTraffic(apps: readonly AppTraffic[]): GaugeApp[] {
  const byName = new Map<string, AppTraffic>();
  for (const one of apps) {
    const was = byName.get(one.name) ?? { name: one.name, down: 0, up: 0 };
    was.down += Math.max(0, one.down);
    was.up += Math.max(0, one.up);
    byName.set(one.name, was);
  }
  return topApps(
    [...byName.values()],
    (app) => app.down + app.up,
    (_total, app) => networkTitle(app.down, app.up),
  );
}
