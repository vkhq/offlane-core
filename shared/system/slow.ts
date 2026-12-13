// SPDX-License-Identifier: GPL-3.0-or-later
// My Mac Is Slow: what the Mac's readings say is wrong, in one sentence,
// with a line for each thing measured and what helps it. Only what was
// measured is ever named as a cause: the processor, memory, the startup
// disk and heat as the Activity Board reads them, and how long since the
// Mac started. What couldn't be read is said to be so, never guessed. Pure:
// no Electron, Node or React, so the unit tests load it.
import type { ActivityLive, ThermalState } from './activity';
import { bytes, percent } from './gauges';

/** What was read of the Mac, each part null where it couldn't be. */
export interface SlowReading {
  /** The processor's busy share over two readings, from 0 to 1. */
  cpu: number | null;
  /** The app that used most of the processor meanwhile. */
  busiest: string | null;
  memory: { used: number; total: number } | null;
  disk: { free: number; total: number } | null;
  thermal: ThermalState | null;
  /** How long since the Mac started. */
  uptimeMs: number | null;
}

/** At or above this share, the processor is too busy to keep up. */
export const BUSY_CPU = 0.8;
/** At or above this share of memory in use, macOS swaps to disk. */
export const FULL_MEMORY = 0.9;
/** Below this much free, or this share, the startup disk is nearly full:
 *  macOS needs room for swap and updates. */
export const LOW_DISK_BYTES = 10e9;
export const LOW_DISK_SHARE = 0.05;
/** Up this long, a restart is worth suggesting. */
export const LONG_UPTIME_MS = 30 * 86_400_000;

/** What a line's row opens. */
export type SlowHelp = 'top' | 'tidy' | 'restart' | 'board';

/** One thing measured, as a row says it. */
export interface SlowLine {
  part: 'heat' | 'processor' | 'memory' | 'disk' | 'uptime';
  title: string;
  note: string;
  /** It is what is wrong. */
  wrong: boolean;
  help: SlowHelp;
}

export interface SlowReport {
  /** What is wrong, in one sentence. */
  sentence: string;
  /** What helps most, for the sentence's own row. */
  help: SlowHelp;
  /** The things wrong first, in the order they matter. */
  lines: SlowLine[];
}

/** What the board's reading and the time since the Mac started say. */
export function slowReadingOf(
  live: Pick<
    ActivityLive,
    'cpu' | 'memory' | 'disk' | 'thermal' | 'apps'
  > | null,
  uptimeMs: number | null,
): SlowReading {
  const disk = live?.disk;
  return {
    cpu: live?.cpu?.busy ?? null,
    busiest: live?.apps.cpu[0]?.name ?? null,
    memory: live?.memory
      ? { used: live.memory.used, total: live.memory.total }
      : null,
    disk:
      disk && disk.free !== null && disk.total !== null && disk.total > 0
        ? { free: disk.free, total: disk.total }
        : null,
    thermal: live?.thermal ?? null,
    uptimeMs: uptimeMs !== null && uptimeMs >= 0 ? uptimeMs : null,
  };
}

const days = (ms: number) => Math.floor(ms / 86_400_000);

/** How long it has been up, in words: "34 days", "5 hours". */
function upFor(ms: number): string {
  const whole = days(ms);
  if (whole >= 1) return whole === 1 ? '1 day' : `${whole} days`;
  const hours = Math.floor(ms / 3_600_000);
  if (hours >= 1) return hours === 1 ? '1 hour' : `${hours} hours`;
  return 'less than an hour';
}

const UNREAD = 'Couldn’t be read';

/**
 * What is wrong, from what was read: a line for each thing measured, the
 * wrong ones first, and one sentence naming them all. Nothing is named
 * that wasn't measured, and nothing is said to be fine that wasn't read.
 */
export function slowReport(reading: SlowReading): SlowReport {
  const lines: SlowLine[] = [];
  const clauses: string[] = [];
  const unread: string[] = [];

  // Heat: macOS slows the processor down to cool it.
  if (reading.thermal !== null) {
    const hot = reading.thermal === 'serious' || reading.thermal === 'critical';
    if (hot) clauses.push('your Mac is hot, so macOS is slowing it to cool it');
    lines.push({
      part: 'heat',
      title: 'Heat',
      note: hot ? 'Slowed down to cool' : 'Normal',
      wrong: hot,
      help: 'top',
    });
  }

  if (reading.cpu === null) unread.push('the processor');
  const busy = reading.cpu !== null && reading.cpu >= BUSY_CPU;
  if (busy && reading.cpu !== null) {
    clauses.push(`the processor is ${percent(reading.cpu)} busy`);
  }
  lines.push({
    part: 'processor',
    title: 'Processor',
    note:
      reading.cpu === null
        ? UNREAD
        : [
            `${percent(reading.cpu)} busy`,
            reading.busiest && `${reading.busiest} uses the most`,
          ]
            .filter(Boolean)
            .join(' · '),
    wrong: busy,
    help: reading.cpu === null ? 'board' : 'top',
  });

  const memory = reading.memory;
  if (memory === null) unread.push('memory');
  const full =
    memory !== null &&
    memory.total > 0 &&
    memory.used / memory.total >= FULL_MEMORY;
  if (full) clauses.push('memory is nearly full');
  lines.push({
    part: 'memory',
    title: 'Memory',
    note:
      memory === null
        ? UNREAD
        : `${bytes(memory.used)} of ${bytes(memory.total)} in use${full ? ' · Nearly full' : ''}`,
    wrong: full,
    help: memory === null ? 'board' : 'top',
  });

  const disk = reading.disk;
  if (disk === null) unread.push('the startup disk');
  const low =
    disk !== null &&
    (disk.free < LOW_DISK_BYTES || disk.free / disk.total < LOW_DISK_SHARE);
  if (low) clauses.push('the startup disk is nearly full');
  lines.push({
    part: 'disk',
    title: 'Startup Disk',
    note:
      disk === null
        ? UNREAD
        : `${bytes(disk.free)} free of ${bytes(disk.total)}${low ? ' · Nearly full' : ''}`,
    wrong: low,
    help: disk === null ? 'board' : 'tidy',
  });

  const long = reading.uptimeMs !== null && reading.uptimeMs >= LONG_UPTIME_MS;
  if (reading.uptimeMs !== null) {
    lines.push({
      part: 'uptime',
      title: 'Uptime',
      note: `Up ${upFor(reading.uptimeMs)}${long ? ' · A restart may help' : ''}`,
      // Not a cause that was measured: only said when nothing else is.
      wrong: false,
      help: long ? 'restart' : 'board',
    });
  }

  const wrong = lines.filter((line) => line.wrong);
  const rest = lines.filter((line) => !line.wrong);
  return {
    sentence: sentenceOf(clauses, unread, long ? reading.uptimeMs : null),
    help: wrong[0]?.help ?? (long ? 'restart' : 'board'),
    lines: [...wrong, ...rest],
  };
}

/** A list in words: "a, b and c". */
const listed = (parts: readonly string[]) =>
  parts.length <= 1
    ? (parts[0] ?? '')
    : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

function sentenceOf(
  clauses: readonly string[],
  unread: readonly string[],
  longUptime: number | null,
): string {
  if (clauses.length > 0) return `${capital(listed(clauses))}.`;
  if (unread.length === 3) return 'Your Mac couldn’t be read just now.';
  if (longUptime !== null) {
    return `Nothing measured looks wrong, but your Mac has been on for ${upFor(longUptime)}: a restart may help.`;
  }
  return unread.length > 0
    ? `Nothing looks wrong in what could be read, but ${listed(unread)} couldn’t be.`
    : 'Nothing looks wrong right now: the processor, memory and disk all have room.';
}
