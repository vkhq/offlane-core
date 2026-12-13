// SPDX-License-Identifier: GPL-3.0-or-later
// Stuck Printer: the jobs waiting to print, from `lpstat -o`, and the
// printers that are paused, from `lpstat -p`. Only the person's own jobs can
// be cancelled, one by one, each by its id passed to `cancel` as an argument
// of its own; resuming a paused printer needs an administrator, so its row
// opens Printers & Scanners instead. No Electron, Node or React imports.

export const LPSTAT_FILE = '/usr/bin/lpstat';
export const CANCEL_FILE = '/usr/bin/cancel';
export const JOBS_ARGS = ['-o'] as const;
export const PRINTERS_ARGS = ['-p'] as const;
export const PRINT_LIMIT_MS = 5000;
export const PRINT_MAX_BYTES = 1024 * 1024;

export const PRINTERS_SETTING =
  'x-apple.systempreferences:com.apple.Print-Scan-Settings.extension';

/** One job waiting. */
export interface PrintJob {
  /** As CUPS names it: "Office_Printer-12". */
  id: string;
  printer: string;
  number: number;
  user: string;
  bytes: number;
}

/** A job's id as it may be passed on: a printer's name and a number,
 *  never anything that starts with "-". */
export const isJobId = (id: string): boolean =>
  /^[A-Za-z0-9_][\w.@]*(?:-[\w.@]+)*-\d{1,9}$/.test(id);

/** The jobs in what `lpstat -o` printed: "Office_Printer-12 alice 1024
 *  Sat Dec 12 10:00:00 2026". */
export function readJobs(text: string): PrintJob[] {
  const jobs: PrintJob[] = [];
  for (const line of text.split('\n')) {
    const found = /^(\S+)-(\d+)\s+(\S+)\s+(\d+)\s/.exec(line.trim());
    if (!found) continue;
    const [, printer, number, user, bytes] = found;
    const id = `${printer}-${number}`;
    if (!isJobId(id)) continue;
    jobs.push({
      id,
      printer,
      number: Number(number),
      user,
      bytes: Number(bytes),
    });
  }
  return jobs;
}

/** The printers that are paused, in what `lpstat -p` printed: "printer
 *  Office_Printer disabled since …". */
export function readPausedPrinters(text: string): string[] {
  const paused: string[] = [];
  for (const line of text.split('\n')) {
    const found = /^printer (\S+) .*\bdisabled\b/.exec(line);
    if (found && !paused.includes(found[1])) paused.push(found[1]);
  }
  return paused;
}

/** A printer's name as a person reads it: CUPS puts "_" for spaces. */
export const printerName = (printer: string): string =>
  printer.replace(/_+/g, ' ').trim() || printer;

/** A size as it is said: "12 KB". */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
