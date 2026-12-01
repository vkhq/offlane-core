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
  /** It is in History, where ↵ on its title opens it. */
  opens?: true;
  /** What failed of it can be tried again. */
  retry?: true;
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
  | 'dismiss'
  | 'retry'
  | 'settings'
  /** Its session, in History: ↵ on its title. */
  | 'session';

/** What can be done now, the first being what ↵ does. */
export function quickJobActions({
  state,
  made,
  retry,
}: QuickJob): QuickJobAction[] {
  if (state === 'running') return ['background', 'cancel'];
  // Failed: try again, or change the settings first.
  if (state === 'failed') {
    return [...(retry ? (['retry'] as const) : []), 'settings', 'dismiss'];
  }
  const again = retry ? (['retry'] as const) : [];
  return made === 0
    ? [...again, 'dismiss']
    : made === 1
      ? ['reveal', 'open', ...again, 'dismiss']
      : ['reveal', ...again, 'dismiss'];
}

export const quickJobTitles: Record<QuickJobAction, string> = {
  cancel: 'Cancel',
  background: 'Run in Background',
  reveal: 'Show in Finder',
  open: 'Open',
  dismiss: 'Dismiss',
  retry: 'Try Again',
  settings: 'Change Settings',
  session: 'Open in History',
};

/** What can be asked of one by name from the page, beside its buttons: its
 *  session, if it has one. */
export function quickJobAsks(job: QuickJob): QuickJobAction[] {
  return [...quickJobActions(job), ...(job.opens ? ['session' as const] : [])];
}

/** A run cancelled after this long is asked about twice. */
export const CANCEL_ASKS_MS = 60_000;

/** What is asked before cancelling a long run: "Cancel Compressing
 *  clip.mov? It has run 3 min. ⌘. again". */
export function cancelQuestion(title: string, ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  return `Cancel ${title}? It has run ${minutes} min. ⌘. again`;
}

/** What the footer says of runs under way: "2 running · 45%", or null when
 *  none is. */
export function runningSummary(jobs: readonly QuickJob[]): string | null {
  const running = jobs.filter(({ state }) => state === 'running');
  if (running.length === 0) return null;
  const known = running.filter(({ progress }) => progress !== null);
  const percent =
    known.length === running.length
      ? Math.round(
          known.reduce((sum, { progress }) => sum + (progress ?? 0), 0) /
            known.length,
        )
      : null;
  return percent === null
    ? `${running.length} running`
    : `${running.length} running · ${percent}%`;
}

/**
 * What VoiceOver is told as runs change: that one started, or ended, once
 * each, never each step of its progress. `before` is how each stood when
 * last told, and is brought up to date.
 */
export function jobAnnouncement(
  before: Map<string, QuickJob['state']>,
  jobs: readonly QuickJob[],
): string | null {
  const said: string[] = [];
  for (const job of [...jobs].reverse()) {
    const was = before.get(job.id);
    if (was === job.state) continue;
    before.set(job.id, job.state);
    if (job.state === 'running') said.push(`Started: ${job.title}`);
    else said.push(job.title);
  }
  for (const id of before.keys()) {
    if (!jobs.some((job) => job.id === id)) before.delete(id);
  }
  return said.length > 0 ? said.join('. ') : null;
}
