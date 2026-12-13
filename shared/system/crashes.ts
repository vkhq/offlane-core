// SPDX-License-Identifier: GPL-3.0-or-later
// What Crashed: the reports macOS wrote in the person's own
// Library/Logs/DiagnosticReports when an app crashed, stopped answering or
// used too much, read from their file names alone ("Figma-2026-12-12-
// 162001.ips"): what ran, when, and what kind of report it is. Nothing
// inside a report is read. No Electron, Node or React imports.
import { formatWall } from '../launcher/clock';

/** The folder, under the person's home. */
export const REPORTS_FOLDER = 'Library/Logs/DiagnosticReports';
/** How far back is looked, and the most reports listed. */
export const CRASHES_SINCE_DAYS = 30;
export const MAX_CRASHES = 50;

export type CrashKind = 'crash' | 'hang' | 'use' | 'memory';

/** One report, by its file name. */
export interface CrashReport {
  file: string;
  /** What ran: the app's or the program's name. */
  name: string;
  kind: CrashKind;
  /** When, as the Mac's clock showed it, in milliseconds as if it were
   *  UTC: the name says no time zone. */
  wall: number;
}

const NAME =
  /^(.+?)[-_](\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(\d{2})(?:[^/]*?)\.(ips|crash|hang|spin|diag)$/;

/** What each resource report's name ends with. */
const USE = /\.(?:cpu|wakeups|diskwrites)_resource$/;

/** What macOS keeps in the same folder for its makers: counts of what its
 *  own parts did, where nothing crashed or used too much. */
const ANALYTICS = /^proactive_event_tracker|\.json$/;

/** A report's name read, or null for any other file. */
export function readReportName(file: string): CrashReport | null {
  const found = NAME.exec(file);
  if (!found) return null;
  const [, raw, y, mo, d, h, mi, s, ext] = found;
  const wall = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
  if (!Number.isFinite(wall) || +mo > 12 || +d > 31 || +h > 23) return null;
  let name = raw.trim();
  let kind: CrashKind;
  if (ext === 'hang' || ext === 'spin') kind = 'hang';
  else if (ext === 'diag' || USE.test(name)) kind = 'use';
  else kind = 'crash';
  // macOS puts what went wrong before some names: "ExcUserFault_name".
  name = name.replace(USE, '').replace(/^ExcUserFault_/, '');
  if (ANALYTICS.test(name)) return null;
  if (/^JetsamEvent$/i.test(name)) kind = 'memory';
  if (name === '' || name.length > 120) return null;
  return { file, name, kind, wall };
}

/** The reports among a folder's file names, newest first, from the last
 *  CRASHES_SINCE_DAYS before `today` (the wall clock now). */
export function readReports(
  files: readonly string[],
  today: number,
): CrashReport[] {
  const since = today - CRASHES_SINCE_DAYS * 86_400_000;
  return files
    .map(readReportName)
    .filter((one): one is CrashReport => one !== null && one.wall >= since)
    .sort((a, b) => b.wall - a.wall || a.name.localeCompare(b.name))
    .slice(0, MAX_CRASHES);
}

const KIND_TEXT: Record<CrashKind, string> = {
  crash: 'Crashed',
  hang: 'Stopped answering',
  use: 'Used too much',
  memory: 'Memory ran low',
};

/** Each report's row: its name, and what happened when. Two the same in
 *  one minute show their seconds, so no two rows look the same. */
export function crashRows(
  reports: readonly CrashReport[],
  now: number,
  locale: string,
): { title: string; subtitle: string }[] {
  const today = Math.floor(now / 86_400_000);
  const key = (one: CrashReport) =>
    `${one.name}\n${one.kind}\n${Math.floor(one.wall / 60_000)}`;
  const seen = new Map<string, number>();
  for (const one of reports) seen.set(key(one), (seen.get(key(one)) ?? 0) + 1);
  // Two in one second are numbered.
  const said = new Map<string, number>();
  return reports.map((one) => {
    const same = `${one.name}\n${one.kind}\n${one.wall}`;
    const nth = (said.get(same) ?? 0) + 1;
    said.set(same, nth);
    const time = formatWall(one.wall, locale, {
      hour: '2-digit',
      minute: '2-digit',
      ...((seen.get(key(one)) ?? 0) > 1 && { second: '2-digit' }),
    });
    const day = Math.floor(one.wall / 86_400_000);
    const when =
      day === today
        ? `today at ${time}`
        : day === today - 1
          ? `yesterday at ${time}`
          : `on ${formatWall(one.wall, locale, {
              weekday: 'long',
              day: 'numeric',
              month: 'long',
            })} at ${time}`;
    return {
      title: one.kind === 'memory' ? 'Your Mac' : one.name,
      subtitle: `${KIND_TEXT[one.kind]} ${when}${nth > 1 ? ` (${nth})` : ''}`,
    };
  });
}
