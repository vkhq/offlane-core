// SPDX-License-Identifier: GPL-3.0-or-later
// Reads what the Mac is doing, for the menu bar's gauges and the system
// alerts: the processor, memory, battery and network through the native
// part, and the startup disk's free space through the file system. Each
// reading is told against the one before it, which is all that is kept:
// counters say only how far they have gone since the Mac started. Nothing is
// read unless asked for, and nothing is written anywhere.
import { statfs } from 'node:fs/promises';

import type { GaugeId } from '../../shared/system/gauges';
import {
  type AppUsage,
  appUsage,
  type CpuTicks,
  cpuUse,
  type InterfaceCounts,
  type MemoryUse,
  memoryUse,
  networkStep,
  type PowerSource,
  type ProcessUsage,
} from '../../shared/system/readings';
import type { LauncherNative } from '../native/launcher';

/** What a reading may cover. */
export type Part = 'cpu' | 'memory' | 'battery' | 'network' | 'disk';

/** What the Mac was doing at `at`, for each part asked for. A part that
 *  couldn't be read, or needs a reading before to tell from, is null. */
export interface Reading {
  at: number;
  cpu?: { busy: number; user: number; system: number; idle: number } | null;
  memory?: MemoryUse | null;
  /** Null on a Mac without a battery, or where it couldn't be read. */
  battery?: PowerSource | null;
  /** Bytes a second each way. */
  network?: { down: number; up: number } | null;
  /** Bytes free on the startup disk. */
  diskFree?: number | null;
}

export interface SamplerDeps {
  /** The native part; null where it doesn't load. */
  native: () => LauncherNative | null;
  now?: () => number;
  /** Bytes free on the startup disk; null where that can't be read. */
  diskFree?: () => Promise<number | null>;
  log?: (message: string, error: unknown) => void;
}

/** Bytes free for the person on the startup disk, as statfs says. */
export async function startupDiskFree(): Promise<number | null> {
  try {
    const disk = await statfs('/');
    return disk.bavail * disk.bsize;
  } catch {
    return null;
  }
}

/** The person's processes at one moment. */
interface Snapshot {
  at: number;
  processes: ProcessUsage[];
}

export class Sampler {
  #cpu: CpuTicks | null = null;
  #network: { at: number; counts: InterfaceCounts[] } | null = null;
  #processes: Snapshot | null = null;
  readonly #deps: SamplerDeps;

  constructor(deps: SamplerDeps) {
    this.#deps = deps;
  }

  #now(): number {
    return (this.#deps.now ?? Date.now)();
  }

  /** Which gauges this Mac can show: none without the native part, and
   *  the battery only on a Mac with one. */
  available(): GaugeId[] {
    const native = this.#deps.native();
    if (!native) return [];
    const ids: GaugeId[] = [];
    if (native.cpuTicks) ids.push('cpu');
    if (native.memoryCounts) ids.push('memory');
    if (
      native.powerSource &&
      this.#call(() => native.powerSource?.()) != null
    ) {
      ids.push('battery');
    }
    if (native.networkCounts) ids.push('network');
    return ids;
  }

  /** A reading of each part asked for, told against the one before. */
  async read(parts: ReadonlySet<Part>): Promise<Reading> {
    const at = this.#now();
    const native = this.#deps.native();
    const reading: Reading = { at };
    if (parts.has('cpu')) {
      const ticks = this.#call(() => native?.cpuTicks?.()) ?? null;
      reading.cpu = ticks && this.#cpu ? cpuUse(this.#cpu, ticks) : null;
      this.#cpu = ticks;
    }
    if (parts.has('memory')) {
      const counts = this.#call(() => native?.memoryCounts?.()) ?? null;
      reading.memory = counts ? memoryUse(counts) : null;
    }
    if (parts.has('battery')) {
      reading.battery = this.#call(() => native?.powerSource?.()) ?? null;
    }
    if (parts.has('network')) {
      const counts = this.#call(() => native?.networkCounts?.()) ?? null;
      const was = this.#network;
      reading.network = null;
      if (counts && was && at > was.at) {
        const step = networkStep(was.counts, counts);
        const seconds = (at - was.at) / 1000;
        reading.network = {
          down: step.received / seconds,
          up: step.sent / seconds,
        };
      }
      this.#network = counts ? { at, counts } : null;
    }
    if (parts.has('disk')) {
      reading.diskFree = await (this.#deps.diskFree ?? startupDiskFree)();
    }
    return reading;
  }

  /** Forgets the readings before, for parts no longer read: the next
   *  reading of each starts afresh. */
  forget(parts: ReadonlySet<Part>): void {
    if (parts.has('cpu')) this.#cpu = null;
    if (parts.has('network')) this.#network = null;
  }

  /** Forgets every reading before, processes too. */
  forgetAll(): void {
    this.#cpu = null;
    this.#network = null;
    this.#processes = null;
  }

  /** The person's processes now, kept to tell the next from. */
  keepProcesses(): void {
    const processes = this.#processesNow();
    this.#processes = processes ? { at: this.#now(), processes } : null;
  }

  /** How long ago processes were last kept; null if they weren't. */
  processesAge(): number | null {
    return this.#processes ? this.#now() - this.#processes.at : null;
  }

  /**
   * Each app's use since processes were last kept, over `ms`; those now are
   * kept in their place. Null where none were kept, or none can be read.
   */
  appsSince(): { apps: AppUsage[]; ms: number } | null {
    const was = this.#processes;
    const processes = this.#processesNow();
    const at = this.#now();
    this.#processes = processes ? { at, processes } : null;
    if (!processes) return null;
    if (!was) return { apps: appUsage(processes, processes), ms: 0 };
    return { apps: appUsage(was.processes, processes), ms: at - was.at };
  }

  /** The person's processes now, by pid. */
  processes(): ProcessUsage[] {
    return this.#processesNow() ?? [];
  }

  #processesNow(): ProcessUsage[] | null {
    const native = this.#deps.native();
    if (!native?.processUsage) return null;
    return this.#call(() => native.processUsage?.()) ?? null;
  }

  /** A native call; one that throws reads as nothing, and is logged. */
  #call<T>(fn: () => T): T | undefined {
    try {
      return fn();
    } catch (error) {
      (this.#deps.log ?? console.error)(
        '[system] A reading couldn’t be taken:',
        error,
      );
      return undefined;
    }
  }
}
