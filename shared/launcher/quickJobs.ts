// A quick conversion, as the launcher shows it under the search field. No
// Electron, Node or React imports, so main, the launcher page and the unit
// tests all load it.

import { sizeText } from './held';

/** A run started from the launcher, however many files: one ↵. */
export interface QuickJob {
  /** Its own, random: not any one job's. */
  id: string;
  toolId: string;
  /** What it runs on: "demo.mov" or "5 videos". */
  label: string;
  /** "Muting clip.mov", then "Muted clip.mov". */
  title: string;
  /** A line under it: how far it is, what it made, or what went wrong. */
  detail: string;
  state: 'running' | 'done' | 'failed';
  /** 0 to 100 while it runs; null while it can't tell. */
  progress: number | null;
  /** How many files it made. */
  made: number;
  /** When it ended, once it has. */
  endedAt?: number;
}

/**
 * What finished runs saved, in size: "61 MB, 75% smaller" for a tool that
 * makes files smaller, the size for one file, "5 files, 300 MB" for more;
 * null where sizes aren't known. `ran` is each that saved something, with
 * the size it read and what it wrote.
 */
export function sizesSaid(
  ran: readonly { inputSize?: number; outputSize?: number }[],
  { smaller = false }: { smaller?: boolean } = {},
): string | null {
  const known = ran.filter(({ outputSize }) => outputSize !== undefined);
  if (known.length === 0 || known.length < ran.length) return null;
  const out = known.reduce((sum, { outputSize = 0 }) => sum + outputSize, 0);
  const read = known.reduce((sum, { inputSize = 0 }) => sum + inputSize, 0);
  const said = sizeText(out);
  if (smaller && read > 0 && out < read) {
    const saved = Math.round((1 - out / read) * 100);
    if (saved > 0) return `${said}, ${saved}% smaller`;
  }
  return known.length > 1 ? `${known.length} files, ${said}` : said;
}

/** What can be done to one. */
export type QuickJobAction =
  | 'cancel'
  | 'background'
  | 'reveal'
  | 'open'
  | 'dismiss';

/** What can be done now, the first being what ↵ does. */
export function quickJobActions({ state, made }: QuickJob): QuickJobAction[] {
  if (state === 'running') return ['background', 'cancel'];
  return made === 0
    ? ['dismiss']
    : made === 1
      ? ['reveal', 'open', 'dismiss']
      : ['reveal', 'dismiss'];
}

export const quickJobTitles: Record<QuickJobAction, string> = {
  cancel: 'Cancel',
  background: 'Run in Background',
  reveal: 'Show in Finder',
  open: 'Open',
  dismiss: 'Dismiss',
};
