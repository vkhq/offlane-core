// SPDX-License-Identifier: GPL-3.0-or-later
// The Activity Board's readings: what the Mac's counters say at one moment,
// and the maths that turns two such moments into what the board draws: the
// processor's and the graphics processor's use, the power each part draws,
// memory, the battery's health, how warm the Mac runs, the disk and the
// network, and the apps that used the most. Counters only ever rise, so use
// is told from two of them; one that went back (the Mac restarted a part, or
// a channel came and went) tells nothing rather than something wrong. A part
// this Mac can't read is null, which the board shows as not available. Pure:
// no Electron, Node or React, so the app's pages could use it too.
import { bytes } from './gauges';
import {
  appOf,
  type AppUsage,
  appUsage,
  type CpuTicks,
  cpuUse,
  type InterfaceCounts,
  type MemoryCounts,
  type MemoryUse,
  memoryUse,
  networkStep,
  type PowerSource,
  type ProcessUsage,
} from './readings';

/** How often the board is read while it is open. */
export const LIVE_EVERY_MS = 2000;
/** How often a reading is kept for the board's history. */
export const HISTORY_EVERY_MS = 60_000;
/** How long the history goes back. */
export const HISTORY_KEEP_MS = 24 * 60 * 60 * 1000;
/** The most readings the history holds: a day of them, and a few over for
 *  a clock that moved. */
export const HISTORY_SIZE = HISTORY_KEEP_MS / HISTORY_EVERY_MS + 60;
/** The most readings one page of the history gives, and how many unless
 *  fewer are asked for. */
export const HISTORY_PAGE_MAX = 360;
/** The most apps listed for each measure. */
export const ACTIVITY_TOP_APPS = 10;
/** A battery that holds less than this of what it held new is worn. */
export const WORN_BELOW = 0.8;

/** One channel of macOS's energy counters: how much it has used since the
 *  Mac started, in `unit` ("mJ", "uJ" or "nJ"). */
export interface EnergyChannel {
  name: string;
  unit: string;
  value: number;
}

/** One of the graphics processor's states, and how long it has spent in it
 *  since the Mac started, in whatever unit macOS keeps (only shares of the
 *  whole are told from it). */
export interface GpuState {
  name: string;
  residency: number;
}

/** What macOS's reporting counters say: each part's energy, and the
 *  graphics processor's time in each of its states. Either list is empty
 *  where this Mac has no such channel. */
export interface ReportCounters {
  energy: EnergyChannel[];
  gpuStates: GpuState[];
}

/** The internal battery's health, as its controller says it; each null
 *  where it doesn't. Capacities are in mAh. */
export interface BatteryHealthCounts {
  cycleCount: number | null;
  designCapacity: number | null;
  /** What it holds when full now. */
  maxCapacity: number | null;
  /** Hundredths of a degree Celsius. */
  temperature: number | null;
}

export const THERMAL_STATES = [
  'nominal',
  'fair',
  'serious',
  'critical',
] as const;
/** How warm the Mac runs, as macOS says: from nominal, where nothing is held
 *  back, to critical, where it is slowed hard to cool down. */
export type ThermalState = (typeof THERMAL_STATES)[number];

/** macOS's own number for its thermal state as a name; null for anything
 *  else. */
export function thermalOf(value: unknown): ThermalState | null {
  return typeof value === 'number' && Number.isInteger(value)
    ? (THERMAL_STATES[value] ?? null)
    : null;
}

/** Every disk's bytes read and written, since the Mac started. */
export interface DiskCounts {
  read: number;
  written: number;
}

/** The startup disk's size and what is free on it, in bytes. */
export interface DiskSpace {
  free: number;
  total: number;
}

/** What the Mac's counters said at one moment; a part that couldn't be
 *  read is null. */
export interface ActivityCounters {
  at: number;
  cpu: CpuTicks | null;
  memory: MemoryCounts | null;
  power: PowerSource | null;
  battery: BatteryHealthCounts | null;
  network: InterfaceCounts[] | null;
  report: ReportCounters | null;
  disk: DiskCounts | null;
  space: DiskSpace | null;
  thermal: ThermalState | null;
  /** The person's own processes. */
  processes: ProcessUsage[] | null;
}

/** The power each part draws, in watts; a part this Mac has no counter
 *  for is null. */
export interface PowerDraw {
  cpu: number | null;
  gpu: number | null;
  /** The Neural Engine. */
  ane: number | null;
  /** The memory. */
  dram: number | null;
  /** Those that could be read, added up. */
  total: number;
}

/** The battery as the board shows it. */
export interface BatteryState {
  /** 0 to 100; null where it couldn't be read. */
  percent: number | null;
  onBattery: boolean;
  charging: boolean;
  /** -1 while macOS works it out. */
  minutesLeft: number;
  cycleCount: number | null;
  /** What it holds when full now, of what it held new, from 0 to 1. */
  health: number | null;
  /** It holds less than four fifths of what it held new. */
  worn: boolean;
  designCapacity: number | null;
  maxCapacity: number | null;
  /** In degrees Celsius. */
  temperature: number | null;
}

/** What the Mac did over one span, as the board draws it. A measure that
 *  is null isn't available: this Mac can't read it, or it needs a reading
 *  before to tell from. */
export interface ActivitySample {
  at: number;
  /** How long since the reading it was told from, in milliseconds; 0 for
   *  the first, which tells only what needs no reading before. */
  span: number;
  cpu: { busy: number; user: number; system: number } | null;
  /** The graphics processor's busy share, from 0 to 1. */
  gpu: number | null;
  power: PowerDraw | null;
  memory: MemoryUse | null;
  /** Null on a Mac without a battery. */
  battery: BatteryState | null;
  thermal: ThermalState | null;
  disk: {
    free: number | null;
    total: number | null;
    /** Bytes a second; null without a reading before. */
    read: number | null;
    written: number | null;
  } | null;
  /** Bytes a second each way. */
  network: { down: number; up: number } | null;
}

/** An app on the board, beside what it used. */
export interface ActivityApp {
  name: string;
  /** Its .app bundle, for Quit; null for a program that isn't in one. */
  path: string | null;
  /** The processor as a share of one core (1.5 is a core and a half),
   *  memory in bytes, or energy in watts. */
  value: number;
  /** The value as the board shows it: "150%", "1.2 GB", "3.4 W". */
  text: string;
}

/** The apps that used the most of each measure, the most first. */
export interface ActivityApps {
  cpu: ActivityApp[];
  memory: ActivityApp[];
  energy: ActivityApp[];
}

/** A reading while the board is open: what the Mac did, and the apps. */
export interface ActivityLive extends ActivitySample {
  apps: ActivityApps;
}

/** One page of the board's history, the oldest first. */
export interface ActivityHistoryPage {
  samples: ActivitySample[];
  /** What to ask for as `after` for the next page; null at the end. */
  next: number | null;
}

/** Joules in one of an energy channel's units; null for a unit not known,
 *  whose channel is passed over rather than read wrong. */
export function joulesPer(unit: string): number | null {
  switch (unit.trim()) {
    case 'J':
      return 1;
    case 'mJ':
      return 1e-3;
    case 'uJ':
    case 'µJ':
      return 1e-6;
    case 'nJ':
      return 1e-9;
    default:
      return null;
  }
}

/**
 * Which channels each part's energy is read from, the first kind that this
 * Mac has winning: the whole part's own counter where there is one, and its
 * clusters added up where there isn't, never both, which would count it
 * twice.
 */
const PARTS: Record<Exclude<keyof PowerDraw, 'total'>, readonly RegExp[]> = {
  cpu: [/^CPU Energy$/i, /^[EPM]CPU\d*$/],
  gpu: [/^GPU Energy$/i, /^GPU\d*$/],
  ane: [/^ANE Energy$/i, /^ANE\d*$/],
  dram: [/^DRAM Energy$/i, /^DRAM\d*$/],
};

/** How much energy each channel used between two readings, in joules, by
 *  name; a channel that went back, or whose unit isn't known, is left out. */
function energyUsed(
  before: readonly EnergyChannel[],
  after: readonly EnergyChannel[],
): Map<string, number> {
  const was = new Map(before.map((one) => [one.name, one]));
  const used = new Map<string, number>();
  for (const one of after) {
    const old = was.get(one.name);
    const scale = joulesPer(one.unit);
    if (!old || scale === null || old.unit !== one.unit) continue;
    if (!Number.isFinite(old.value) || !Number.isFinite(one.value)) continue;
    const step = one.value - old.value;
    if (step < 0) continue;
    used.set(one.name, (used.get(one.name) ?? 0) + step * scale);
  }
  return used;
}

/** The power each part drew between two readings `ms` apart; null where
 *  no part could be told. */
export function powerDraw(
  before: ReportCounters,
  after: ReportCounters,
  ms: number,
): PowerDraw | null {
  if (!(ms > 0)) return null;
  const used = energyUsed(before.energy, after.energy);
  const seconds = ms / 1000;
  const draw: PowerDraw = {
    cpu: null,
    gpu: null,
    ane: null,
    dram: null,
    total: 0,
  };
  let any = false;
  for (const part of Object.keys(PARTS) as (keyof typeof PARTS)[]) {
    for (const pattern of PARTS[part]) {
      const names = [...used.keys()].filter((name) => pattern.test(name));
      if (names.length === 0) continue;
      const joules = names.reduce((sum, name) => sum + used.get(name)!, 0);
      draw[part] = joules / seconds;
      draw.total += draw[part];
      any = true;
      break;
    }
  }
  return any ? draw : null;
}

/** States in which the graphics processor does nothing. */
const GPU_IDLE = /^(off|idle|down)$/i;

/** The graphics processor's busy share between two readings: the time
 *  spent in any state but idle, of all of it. Null where it has no states,
 *  or no time passed. */
export function gpuBusy(
  before: readonly GpuState[],
  after: readonly GpuState[],
): number | null {
  const was = new Map(before.map((one) => [one.name, one.residency]));
  let busy = 0;
  let total = 0;
  for (const one of after) {
    const old = was.get(one.name);
    if (old === undefined) continue;
    const step = one.residency - old;
    if (!Number.isFinite(step) || step < 0) return null;
    total += step;
    if (!GPU_IDLE.test(one.name.trim())) busy += step;
  }
  return total > 0 ? busy / total : null;
}

/** The battery as the board shows it, from its charge and its health. */
export function batteryState(
  power: PowerSource,
  health: BatteryHealthCounts | null,
): BatteryState {
  const design = positive(health?.designCapacity);
  const max = positive(health?.maxCapacity);
  const share = design !== null && max !== null ? max / design : null;
  const temperature = health?.temperature;
  return {
    percent: power.percent,
    onBattery: power.onBattery,
    charging: power.charging,
    minutesLeft: power.minutesLeft,
    cycleCount:
      typeof health?.cycleCount === 'number' &&
      Number.isInteger(health.cycleCount) &&
      health.cycleCount >= 0
        ? health.cycleCount
        : null,
    // A new battery can hold a little over what it was made for, which is
    // told as it is, but never more than half again: past that it is a
    // reading gone wrong.
    health: share !== null && share <= 1.5 ? share : null,
    worn: share !== null && share < WORN_BELOW,
    designCapacity: design,
    maxCapacity: max,
    temperature:
      typeof temperature === 'number' && Number.isFinite(temperature)
        ? temperature / 100
        : null,
  };
}

function positive(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : null;
}

/** A per-second rate of a counter between two readings `ms` apart; null
 *  where it went back or no time passed. */
function perSecond(before: number, after: number, ms: number): number | null {
  if (!(ms > 0) || !Number.isFinite(before) || !Number.isFinite(after)) {
    return null;
  }
  const step = after - before;
  return step >= 0 ? step / (ms / 1000) : null;
}

/**
 * What the Mac did between two readings. Without one before (`before` null,
 * or one not earlier), only what needs none is told: memory, the battery,
 * how warm it runs and the disk's space.
 */
export function activitySample(
  before: ActivityCounters | null,
  after: ActivityCounters,
): ActivitySample {
  const ms = before && after.at > before.at ? after.at - before.at : 0;
  const was = ms > 0 ? before : null;
  const cpu = was?.cpu && after.cpu ? cpuUse(was.cpu, after.cpu) : null;
  const reportWas = was?.report && after.report ? was.report : null;
  let network: ActivitySample['network'] = null;
  if (was?.network && after.network) {
    const step = networkStep(was.network, after.network);
    network = {
      down: step.received / (ms / 1000),
      up: step.sent / (ms / 1000),
    };
  }
  const disk: ActivitySample['disk'] =
    after.space || after.disk
      ? {
          free: after.space?.free ?? null,
          total: after.space?.total ?? null,
          read:
            was?.disk && after.disk
              ? perSecond(was.disk.read, after.disk.read, ms)
              : null,
          written:
            was?.disk && after.disk
              ? perSecond(was.disk.written, after.disk.written, ms)
              : null,
        }
      : null;
  return {
    at: after.at,
    span: ms,
    cpu: cpu && { busy: cpu.busy, user: cpu.user, system: cpu.system },
    gpu:
      reportWas && after.report
        ? gpuBusy(reportWas.gpuStates, after.report.gpuStates)
        : null,
    power:
      reportWas && after.report ? powerDraw(reportWas, after.report, ms) : null,
    memory: after.memory ? memoryUse(after.memory) : null,
    battery: after.power ? batteryState(after.power, after.battery) : null,
    thermal: after.thermal,
    disk,
    network,
  };
}

/** The .app bundle a process belongs to: the outermost one its executable
 *  is in, so an app's helpers belong to it; null for one in none. */
export function appPathOf(process: Pick<ProcessUsage, 'path'>): string | null {
  const parts = process.path.split('/');
  const at = parts.findIndex(
    (part) => part.endsWith('.app') && part.length > 4,
  );
  if (at < 1 || parts[0] !== '') return null;
  return parts.slice(0, at + 1).join('/');
}

/** Watts as the board shows them: "3.4 W", "120 mW". */
export function watts(value: number): string {
  const w = Math.max(0, value);
  if (w < 1) return `${Math.round(w * 1000)} mW`;
  return `${w < 10 ? w.toFixed(1) : Math.round(w)} W`;
}

/** The processor as a share of one core, as a percentage that can go past
 *  100 on a Mac with many: "150%". */
export function coreShare(share: number): string {
  return `${Math.round(Math.max(0, share) * 100)}%`;
}

/**
 * The apps that used the most of each measure between two readings of the
 * processes `ms` apart: the processor and energy over that span, memory as
 * it is now. Apps that used nothing of a measure aren't listed for it.
 */
export function topActivityApps(
  before: readonly ProcessUsage[],
  after: readonly ProcessUsage[],
  ms: number,
  count = ACTIVITY_TOP_APPS,
): ActivityApps {
  const usage = appUsage(before, after);
  // Each app's bundle, from the first of its processes that has one.
  const paths = new Map<string, string>();
  for (const one of after) {
    const name = appOf(one);
    const path = appPathOf(one);
    if (path && !paths.has(name)) paths.set(name, path);
  }
  const top = (
    value: (app: AppUsage) => number | null,
    text: (n: number) => string,
  ): ActivityApp[] =>
    usage
      .map((app) => ({ app, n: value(app) }))
      .filter(
        (one): one is { app: AppUsage; n: number } =>
          one.n !== null && Number.isFinite(one.n) && one.n > 0,
      )
      .sort((a, b) => b.n - a.n || a.app.name.localeCompare(b.app.name))
      .slice(0, count)
      .map(({ app, n }) => ({
        name: app.name,
        path: paths.get(app.name) ?? null,
        value: n,
        text: text(n),
      }));
  const spanNs = ms * 1e6;
  return {
    cpu: ms > 0 ? top((app) => app.cpuNs / spanNs, coreShare) : [],
    memory: top((app) => app.memory, bytes),
    energy:
      ms > 0
        ? top(
            (app) => (app.energyNj === null ? null : app.energyNj / spanNs),
            watts,
          )
        : [],
  };
}

/** Nothing listed, as the board starts. */
export const NO_APPS: ActivityApps = { cpu: [], memory: [], energy: [] };

/**
 * One page of the history: the samples after `after` (all of them without
 * it), the oldest first, at most `limit`. `samples` are the oldest first.
 */
export function historyPage(
  samples: readonly ActivitySample[],
  after: number | undefined,
  limit = HISTORY_PAGE_MAX,
): ActivityHistoryPage {
  const size = Math.max(1, Math.min(HISTORY_PAGE_MAX, Math.floor(limit)));
  const from =
    after === undefined ? 0 : samples.findIndex((one) => one.at > after);
  if (from < 0) return { samples: [], next: null };
  const page = samples.slice(from, from + size);
  const more = from + size < samples.length;
  return { samples: page, next: more ? page.at(-1)!.at : null };
}
