// SPDX-License-Identifier: GPL-3.0-or-later
// System Alerts: when the Mac is low on disk, low on battery, or kept busy,
// and when it is said. Each alert is said once as its condition starts, and
// not again until the condition has cleared by a margin, so a reading going
// back and forth across the line says nothing more. Pure: the readings and
// the clock are passed in.

export const ALERTS = ['disk', 'battery', 'cpu'] as const;
export type AlertId = (typeof ALERTS)[number];

/** Which alerts are on: each can be turned off, and all start on. */
export type AlertSettings = Record<AlertId, boolean>;

export const DEFAULT_ALERTS: AlertSettings = {
  disk: true,
  battery: true,
  cpu: true,
};

/** Disk: under 10 GB free says so; it clears at 12 GB. */
export const DISK_LOW = 10e9;
export const DISK_CLEAR = 12e9;
/** Battery: under 15% while unplugged says so; it clears from 20%, or
 *  once the Mac is plugged in. */
export const BATTERY_LOW = 15;
export const BATTERY_CLEAR = 20;
/** CPU: over 90% for two minutes says so; it clears under 75%. */
export const CPU_BUSY = 0.9;
export const CPU_CLEAR = 0.75;
export const CPU_FOR_MS = 2 * 60_000;
/** Readings further apart than this (the Mac slept, say) don't make a
 *  stretch of busy time: it starts again. */
export const MAX_GAP_MS = 3 * 60_000;

/** What the Mac said at one moment; a part it couldn't read is null or
 *  missing, and leaves its alert as it was. */
export interface AlertReading {
  /** Milliseconds since 1970. */
  at: number;
  /** Bytes free on the startup disk. */
  diskFree?: number | null;
  /** The battery; null on a Mac without one. */
  battery?: { percent: number | null; onBattery: boolean } | null;
  /** How busy the processor was since the reading before, from 0 to 1;
   *  null where it was read but there was no reading before to tell from,
   *  which makes this the one the next is told from. */
  cpuBusy?: number | null;
}

/** What is remembered between readings. */
export interface AlertMemory {
  /** Those said, whose condition hasn't cleared yet. */
  said: AlertId[];
  /** Since when the processor has been over the line; null if it isn't. */
  busySince: number | null;
  /** When the processor was last read. */
  cpuAt: number | null;
}

export const NO_ALERTS: AlertMemory = {
  said: [],
  busySince: null,
  cpuAt: null,
};

/**
 * Whether each alert's condition holds, starts, or has cleared, given the
 * reading; `undefined` where the reading can't tell, which changes nothing.
 */
function holds(
  id: AlertId,
  reading: AlertReading,
  busySince: number | null,
): 'yes' | 'no' | 'between' | undefined {
  if (id === 'disk') {
    const free = reading.diskFree;
    if (typeof free !== 'number' || !Number.isFinite(free)) return undefined;
    return free < DISK_LOW ? 'yes' : free >= DISK_CLEAR ? 'no' : 'between';
  }
  if (id === 'battery') {
    const battery = reading.battery;
    if (battery === undefined) return undefined;
    // A Mac without one, or one plugged in, has nothing to say.
    if (battery === null || !battery.onBattery) return 'no';
    const left = battery.percent;
    if (left === null || !Number.isFinite(left)) return undefined;
    return left < BATTERY_LOW
      ? 'yes'
      : left >= BATTERY_CLEAR
        ? 'no'
        : 'between';
  }
  const busy = reading.cpuBusy;
  if (typeof busy !== 'number' || !Number.isFinite(busy)) return undefined;
  if (busy < CPU_CLEAR) return 'no';
  if (busy > CPU_BUSY && busySince !== null) {
    if (reading.at - busySince >= CPU_FOR_MS) return 'yes';
  }
  // Between the lines, or busy only for a while yet: one said stays said,
  // and nothing new is said. A CPU said busy that dips under 90% for a
  // moment isn't over.
  return 'between';
}

/**
 * The alerts to say now, and what to remember for the next reading. Alerts
 * turned off say nothing and forget they were said, so one turned back on
 * says its condition again if it still holds.
 */
export function checkAlerts(
  memory: AlertMemory,
  reading: AlertReading,
  on: AlertSettings,
): { say: AlertId[]; memory: AlertMemory } {
  // How long the processor has been over the line, with a gap in readings
  // starting the stretch again.
  let busySince = memory.busySince;
  const busy = reading.cpuBusy;
  if (typeof busy === 'number' && Number.isFinite(busy)) {
    const gap = memory.cpuAt === null || reading.at - memory.cpuAt > MAX_GAP_MS;
    if (busy <= CPU_BUSY) busySince = null;
    else if (busySince === null || gap) {
      // Its stretch starts at the reading before, which this one covers.
      busySince = gap || memory.cpuAt === null ? reading.at : memory.cpuAt;
    }
  }
  const say: AlertId[] = [];
  const said: AlertId[] = [];
  for (const id of ALERTS) {
    if (!on[id]) continue;
    const was = memory.said.includes(id);
    const now = holds(id, reading, busySince);
    if (now === 'yes') {
      if (!was) say.push(id);
      said.push(id);
    } else if (was && now !== 'no') said.push(id);
  }
  const cpuRead =
    busy === null || (typeof busy === 'number' && Number.isFinite(busy));
  return {
    say,
    memory: {
      said,
      busySince,
      cpuAt: cpuRead ? reading.at : memory.cpuAt,
    },
  };
}

/** What each alert says, as a notification. */
export function alertNote(
  id: AlertId,
  reading: AlertReading,
  sayBytes: (n: number) => string,
): { title: string; body: string } {
  if (id === 'disk') {
    const free = reading.diskFree ?? 0;
    return {
      title: 'Disk Almost Full',
      body: `Only ${sayBytes(free)} is free on your startup disk.`,
    };
  }
  if (id === 'battery') {
    const left = Math.round(reading.battery?.percent ?? 0);
    return {
      title: 'Battery Low',
      body: `${left}% left. Plug in your Mac soon.`,
    };
  }
  return {
    title: 'CPU Busy',
    body: 'Your Mac’s CPU has been over 90% for 2 minutes.',
  };
}

/** Which alerts are on, as kept; anything that isn't on or off is as it
 *  starts. */
export function readAlertSettings(value: unknown): AlertSettings {
  const kept =
    typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)
      : {};
  return Object.fromEntries(
    ALERTS.map((id) => [
      id,
      typeof kept[id] === 'boolean' ? kept[id] : DEFAULT_ALERTS[id],
    ]),
  ) as AlertSettings;
}
