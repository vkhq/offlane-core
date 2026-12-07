// SPDX-License-Identifier: GPL-3.0-or-later
// What goes into a diagnostics file besides the logs, which logs count and
// which of their entries are new enough, and what the file is called. Pure:
// no Electron, Node or React.
import { PERMISSION_TEXT, type PermissionRow } from '../launcher/permissions';

/** How far back the logs in a diagnostics file go. */
export const DIAGNOSTICS_DAYS = 3;
export const DIAGNOSTICS_MS = DIAGNOSTICS_DAYS * 24 * 60 * 60 * 1000;

/** The file inside that says what this Mac and Offlane are. */
export const SUMMARY_NAME = 'summary.txt';
/** The folder inside that holds the logs. */
export const LOGS_FOLDER = 'logs';

/** A log in the logs folder: the core's, the app's, and those put aside
 *  ("core.log.2"). Nothing else there is read, whatever it is called. */
export const isLogName = (name: string): boolean =>
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,60}\.log(?:\.\d{1,3})?$/.test(name);

/** When a line was written, if it starts by saying so. */
const STAMP =
  /^\s*\[?(\d{4}-\d\d-\d\d)[T ](\d\d:\d\d:\d\d(?:[.,]\d+)?)(Z|[+-]\d\d:?\d\d)?/;

function writtenAt(line: string): number | null {
  const found = STAMP.exec(line);
  if (!found) return null;
  const [, day, time = '', zone = ''] = found;
  const at = Date.parse(`${day}T${time.replace(',', '.')}${zone}`);
  return Number.isNaN(at) ? null : at;
}

/**
 * The entries of a log written at or after `since`. A line that doesn't say
 * when it was written belongs to the entry above it; those before the first
 * that does are kept only if `undated` says so (the file itself is recent).
 */
export function recentEntries(
  text: string,
  since: number,
  undated = false,
): string {
  let keep = undated;
  const kept: string[] = [];
  for (const line of text.split('\n')) {
    const at = writtenAt(line);
    if (at !== null) keep = at >= since;
    if (keep) kept.push(line);
  }
  return kept.join('\n');
}

const two = (n: number) => String(n).padStart(2, '0');

/** The file's name, by when it was made, in the person's own time. */
export function diagnosticsName(now: Date, again = 0): string {
  const day = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
  const time = `${two(now.getHours())}.${two(now.getMinutes())}.${two(now.getSeconds())}`;
  return `Offlane Diagnostics ${day} ${time}${again ? ` ${again + 1}` : ''}.zip`;
}

/** What this Mac and Offlane are. */
export interface DiagnosticsFacts {
  /** The app's version, and the core's. */
  app: string;
  core: string;
  macOS: string;
  /** The Mac's chip, as macOS names it: "Apple M2 Pro". */
  chip: string;
  permissions: readonly PermissionRow[];
}

/** Offlane and this Mac on one line, for the summary and for feedback. */
export const versionsLine = (
  facts: Pick<DiagnosticsFacts, 'app' | 'core' | 'macOS' | 'chip'>,
): string =>
  `Offlane ${facts.app} (core ${facts.core}), macOS ${facts.macOS}, ${facts.chip || 'unknown chip'}`;

/** The summary: versions, the Mac, and each permission's state. */
export function summaryText(
  facts: DiagnosticsFacts,
  now: Date,
  logs: readonly string[],
): string {
  return [
    'Offlane Diagnostics',
    `Made: ${now.toISOString()}`,
    `Offlane: ${facts.app}`,
    `Core: ${facts.core}`,
    `macOS: ${facts.macOS}`,
    `Chip: ${facts.chip || 'unknown'}`,
    '',
    'Permissions:',
    ...(facts.permissions.length > 0
      ? facts.permissions.map(
          (row) => `  ${PERMISSION_TEXT[row.name].label}: ${row.state}`,
        )
      : ['  unknown']),
    '',
    `Logs: the last ${DIAGNOSTICS_DAYS} days, with paths, file names, email addresses, keys and quoted text taken out.`,
    ...(logs.length > 0 ? logs.map((name) => `  ${name}`) : ['  none']),
    '',
  ].join('\n');
}
