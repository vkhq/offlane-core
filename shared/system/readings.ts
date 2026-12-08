// SPDX-License-Identifier: GPL-3.0-or-later
// What the Mac's counters say, as the native part reads them, and the maths
// that turns two readings into use: the processor's share, memory used, the
// network's speed and each app's part. Counters only ever rise, but some are
// 32 bits wide and go round, so every difference allows for that. Pure: no
// Electron, Node or React, so the app's pages could use it too.

/** Every core's ticks added up, since the Mac started. */
export interface CpuTicks {
  user: number;
  system: number;
  idle: number;
  nice: number;
}

/** The memory in bytes, and the rest in pages of `pageSize` bytes. */
export interface MemoryCounts {
  total: number;
  pageSize: number;
  free: number;
  /** Pages that belong to apps, purgeable ones among them. */
  internal: number;
  purgeable: number;
  /** Pages that hold files, which macOS can let go of at once. */
  external: number;
  wired: number;
  compressed: number;
}

/** The internal battery, as IOKit says it. */
export interface PowerSource {
  onBattery: boolean;
  /** 0 to 100; null where it can't be read. */
  percent: number | null;
  charging: boolean;
  charged: boolean;
  /** -1 while macOS works them out. */
  minutesLeft: number;
  minutesToFull: number;
}

/** The bytes a network interface has moved, as its counters say. */
export interface InterfaceCounts {
  name: string;
  up: boolean;
  loopback: boolean;
  received: number;
  sent: number;
}

/** One of the person's processes. */
export interface ProcessUsage {
  pid: number;
  name: string;
  /** Its executable; empty where macOS doesn't say. */
  path: string;
  /** Processor time since it started, in nanoseconds. */
  cpuNs: number;
  /** Its memory footprint, in bytes. */
  memory: number;
  /** The energy it has used, in nanojoules; null where macOS doesn't keep
   *  that. */
  energyNj: number | null;
}

/** How far a 32-bit counter went from `before` to `after`, allowing for it
 *  going round once; anything that makes no sense is 0. */
export function counterStep(before: number, after: number): number {
  if (!Number.isFinite(before) || !Number.isFinite(after)) return 0;
  if (after >= before) return after - before;
  // Gone round: what was left to the top, and from zero to where it is.
  const wrapped = 2 ** 32 - before + after;
  return wrapped >= 0 && before < 2 ** 32 ? wrapped : 0;
}

/** The processor's use between two readings, each a share from 0 to 1;
 *  null where no time passed. */
export function cpuUse(
  before: CpuTicks,
  after: CpuTicks,
): { busy: number; user: number; system: number; idle: number } | null {
  const user = counterStep(before.user, after.user);
  const system = counterStep(before.system, after.system);
  const idle = counterStep(before.idle, after.idle);
  const nice = counterStep(before.nice, after.nice);
  const total = user + system + idle + nice;
  if (total <= 0) return null;
  return {
    busy: (user + system + nice) / total,
    user: (user + nice) / total,
    system: system / total,
    idle: idle / total,
  };
}

/** Memory as the person knows it, in bytes. */
export interface MemoryUse {
  total: number;
  /** What apps, the system and compression hold: what can't be let go of
   *  at once. */
  used: number;
  apps: number;
  wired: number;
  compressed: number;
  /** Files kept in memory, which macOS lets go of as it needs to. */
  cached: number;
  /** `used` of `total`, from 0 to 1. */
  share: number;
}

export function memoryUse(counts: MemoryCounts): MemoryUse | null {
  const { total, pageSize } = counts;
  if (!(total > 0) || !(pageSize > 0)) return null;
  const pages = (n: number) => Math.max(0, n) * pageSize;
  const apps = pages(counts.internal - counts.purgeable);
  const wired = pages(counts.wired);
  const compressed = pages(counts.compressed);
  const used = Math.min(total, apps + wired + compressed);
  return {
    total,
    used,
    apps,
    wired,
    compressed,
    cached: pages(counts.external + counts.purgeable),
    share: used / total,
  };
}

/** Whether an interface's bytes count toward the Mac's own: not the
 *  loopback, and not a tunnel, whose bytes also cross the interface it
 *  runs over and would be counted twice. */
export function countsInterface(one: InterfaceCounts): boolean {
  if (!one.up || one.loopback) return false;
  return !/^(lo|utun|ipsec|gif|stf|bridge|anpi|ap)\d*$/.test(one.name);
}

/** The bytes each way between two readings, over every interface that
 *  counts and was there for both. */
export function networkStep(
  before: readonly InterfaceCounts[],
  after: readonly InterfaceCounts[],
): { received: number; sent: number } {
  const was = new Map(before.map((one) => [one.name, one]));
  let received = 0;
  let sent = 0;
  for (const one of after) {
    const old = was.get(one.name);
    if (!old || !countsInterface(one)) continue;
    received += counterStep(old.received, one.received);
    sent += counterStep(old.sent, one.sent);
  }
  return { received, sent };
}

/** The app a process belongs to: the outermost `.app` its executable is
 *  in, so an app's helpers count as it; else the process by its name. */
export function appOf(process: Pick<ProcessUsage, 'name' | 'path'>): string {
  const parts = process.path.split('/');
  const app = parts.find((part) => part.endsWith('.app') && part.length > 4);
  if (app) return app.slice(0, -4);
  return process.name || parts.at(-1) || 'Unknown';
}

/** What each app did between two readings of the processes. */
export interface AppUsage {
  name: string;
  /** Processor time used, in nanoseconds. */
  cpuNs: number;
  /** Its processes' memory now, in bytes. */
  memory: number;
  /** Energy used, in nanojoules; null where macOS keeps none. */
  energyNj: number | null;
}

/**
 * Each app's use between two readings, its processes added together. A
 * process in only the later reading is new, and counts from nothing; one
 * whose pid was reused by another program counts from nothing too.
 */
export function appUsage(
  before: readonly ProcessUsage[],
  after: readonly ProcessUsage[],
): AppUsage[] {
  const was = new Map(before.map((one) => [one.pid, one]));
  const apps = new Map<string, AppUsage>();
  for (const one of after) {
    const old = was.get(one.pid);
    const same = old !== undefined && old.path === one.path;
    const cpuNs = Math.max(0, one.cpuNs - (same ? old.cpuNs : 0));
    const energy =
      one.energyNj === null
        ? null
        : Math.max(0, one.energyNj - (same ? (old.energyNj ?? 0) : 0));
    const name = appOf(one);
    const app = apps.get(name) ?? {
      name,
      cpuNs: 0,
      memory: 0,
      energyNj: null,
    };
    app.cpuNs += cpuNs;
    app.memory += Math.max(0, one.memory);
    if (energy !== null) app.energyNj = (app.energyNj ?? 0) + energy;
    apps.set(name, app);
  }
  return [...apps.values()];
}
