// SPDX-License-Identifier: GPL-3.0-or-later
// Apps Using the Network: what each app moved over a second, as `nettop`
// saw it, an app and its helpers as one. Each is a row of the launcher's
// bars, the busiest first, its share of the busiest drawn behind it. Only
// a process's number, its program's name and its app are used: nothing of
// what it sent, or to where. Pure: what nettop printed and the processes
// are passed in, so tests read fixed text.
import type { GridCell } from '../launcher/views';
import { rate } from './gauges';
import type { ProcessTraffic } from './network';
import { type ProcessInfo, shownName } from './processes';

/** What `nettop` is asked: each process's bytes in and out, twice, a
 *  second apart, the second time as what moved since the first. */
export const NETTOP_FILE = '/usr/bin/nettop';
export const NETTOP_ARGS: readonly string[] = [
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
];
/** How long it may take, its second's wait included, and how much it may
 *  print. */
export const NETTOP_LIMIT_MS = 5000;
export const NETTOP_MAX_BYTES = 4 * 1024 * 1024;

/** The most rows shown. */
export const MAX_NETWORK_ROWS = 50;

/** One row: an app and its helpers, or a process that isn't in an app. */
export interface NetworkUse {
  /** Stays the same from one reading to the next: the app's name, or the
   *  process's number. */
  key: string;
  name: string;
  /** The process whose number is copied: the app's own, or the busiest. */
  mainPid: number;
  /** Bytes a second, each way. */
  down: number;
  up: number;
}

/**
 * Each app's and process's traffic over the second nettop watched, the
 * busiest first; those that moved nothing are left out. A process nettop
 * names that `ps` no longer lists goes by nettop's own name for it.
 */
export function networkUse(
  traffic: readonly ProcessTraffic[],
  processes: readonly ProcessInfo[],
): NetworkUse[] {
  const byPid = new Map(processes.map((one) => [one.pid, one]));
  const groups = new Map<string, NetworkUse & { busiest: number }>();
  for (const one of traffic) {
    const moved = one.received + one.sent;
    if (moved <= 0) continue;
    const process = byPid.get(one.pid);
    const app = process?.app ?? null;
    const key = app ? `app:${app}` : `pid:${one.pid}`;
    const name = app ?? (process ? shownName(process) : one.name);
    const group = groups.get(key) ?? {
      key,
      name,
      mainPid: one.pid,
      down: 0,
      up: 0,
      busiest: -1,
    };
    group.down += one.received;
    group.up += one.sent;
    // The app's own program, where it moved anything; else the busiest.
    if (process?.isApp) {
      group.mainPid = one.pid;
      group.busiest = Infinity;
    } else if (moved > group.busiest) {
      group.mainPid = one.pid;
      group.busiest = moved;
    }
    groups.set(key, group);
  }
  return [...groups.values()]
    .map(({ key, name, mainPid, down, up }) => ({
      key,
      name,
      mainPid,
      down,
      up,
    }))
    .sort(
      (a, b) => b.down + b.up - (a.down + a.up) || a.name.localeCompare(b.name),
    )
    .slice(0, MAX_NETWORK_ROWS);
}

/** A row as a cell of the launcher's bars: its share of the busiest
 *  behind it, and what it moves each way at its right. A face that
 *  doesn't draw bars shows its name and its glyph. */
export function networkCell(
  use: NetworkUse,
  id: string,
  most: number,
): GridCell {
  const total = use.down + use.up;
  return {
    id,
    title: use.name,
    glyph: (use.name.match(/\p{L}|\p{N}/u)?.[0] ?? '?').toUpperCase(),
    bar: {
      share: most > 0 ? Math.min(1, total / most) : 0,
      columns: [`↓ ${rate(use.down)}`, `↑ ${rate(use.up)}`],
    },
  };
}
