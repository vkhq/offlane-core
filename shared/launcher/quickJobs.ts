// A quick conversion, as the launcher shows it under the search field. No
// Electron, Node or React imports, so main, the launcher page and the unit
// tests all load it.

import {
  isTimed,
  MAX_TEXT_BYTES,
  type OutputText,
  parseCues,
  textKindOf,
  wordsOf,
} from '../textResult';
import type { SavedPlace } from '../saveTargets';
import { sizeText } from './held';

/** A run started from the launcher, however many files: one ↵. */
export interface QuickJob {
  /** Its own, random: not any one job's. */
  id: string;
  toolId: string;
  /** What it runs on: "demo.mov" or "5 videos". */
  label: string;
  /** "Muting clip.mov", then "Muted clip.mov": of several files, "Muted
   *  a.mov and b.mov", "Muted a.mov and 2 more". One that worked and saved
   *  nothing names its tool and its files, and claims nothing was done:
   *  "Compress PDF: tiny.pdf"; why is in `detail`, once. */
  title: string;
  /** A line under it: how far it is, what it made, or what went wrong.
   *  While it runs, a second line, after a line break, says it can take a
   *  few minutes when it has found work that can (a scan to recognize).
   *  Once ended, a second line says where its results went when that isn't
   *  beside their originals and wasn't chosen. */
  detail: string;
  state: 'running' | 'done' | 'failed';
  /** 0 to 100 while it runs; null while it can't tell. */
  progress: number | null;
  /** How many files it made. */
  made: number;
  /** Once ended, where each file it made was saved and why, in the order
   *  made: the reasons given for its files before it ran. None where that
   *  isn't known of every file. */
  saved?: SavedPlace[];
  /** When it ended, once it has. */
  endedAt?: number;
  /** It is in History, where ↵ on its title opens it. */
  opens?: true;
  /** What failed of it can be tried again. */
  retry?: true;
  /** What it made is text (a transcript, a summary): Copy copies it. */
  copies?: true;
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

/** The longest a file's name is in a run's title, in characters. */
export const TITLE_NAME_MAX = 32;

/** What a job on several files joined into one adds to its first file's
 *  name: " and 2 more". */
const BESIDES = / and \d+ more$/;

/**
 * A file's name short enough for a title beside others: a long one is cut
 * in the middle, keeping more of its start, and its end whole enough that
 * its extension shows: "Holiday in the hill…ly.final.png". How many more
 * files a joined job was on stays after it, whole: cut with the name, it
 * would take the place of the extension.
 */
export function nameInTitle(name: string): string {
  const besides = BESIDES.exec(name)?.[0] ?? '';
  const letters = Array.from(besides ? name.slice(0, -besides.length) : name);
  if (letters.length <= TITLE_NAME_MAX) return name;
  const end = Math.floor((TITLE_NAME_MAX - 1) * 0.4);
  const start = TITLE_NAME_MAX - 1 - end;
  return `${letters.slice(0, start).join('')}…${letters.slice(-end).join('')}${besides}`;
}

/**
 * The files a run was on, as its title names them, so that two runs of one
 * tool don't read alike: one by its name, two by both ("pond.png and
 * hill.png"), more as the first and how many besides ("pond.png and 2
 * more"). "0 files" for none.
 */
export function namesSaid(names: readonly string[]): string {
  const [first, second] = names.map((name) => nameInTitle(name));
  if (first === undefined) return '0 files';
  if (second === undefined) return first;
  return names.length === 2
    ? `${first} and ${second}`
    : `${first} and ${names.length - 1} more`;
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
  /** Copies the text it made. */
  | 'copy'
  /** Its session, in History: ↵ on its title. */
  | 'session';

/** What can be done now, the first being what ↵ does. */
export function quickJobActions({
  state,
  made,
  retry,
  copies,
}: QuickJob): QuickJobAction[] {
  if (state === 'running') return ['background', 'cancel'];
  // Failed: try again, or change the settings first.
  if (state === 'failed') {
    return [...(retry ? (['retry'] as const) : []), 'settings', 'dismiss'];
  }
  const again = retry ? (['retry'] as const) : [];
  // Text is what was wanted of it: ↵ copies it.
  if (copies && made > 0) {
    return made === 1
      ? ['copy', 'reveal', 'open', ...again, 'dismiss']
      : ['copy', 'reveal', ...again, 'dismiss'];
  }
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
  copy: 'Copy',
  session: 'Open in Offlane',
};

/** Whether every file a run made is text its card can copy. */
export const allText = (files: readonly string[]) =>
  files.length > 0 && files.every((file) => textKindOf(file) !== null);

/** Said when what a run made is too much to copy at once. */
export const TOO_MUCH_TO_COPY =
  'This text is too long to copy from here. Open it to read it.';

/**
 * What Copy puts on the clipboard from the texts a run made, in order: each
 * as it is, but a transcript's words without its times, as the text result
 * copies them; several with a blank line between. Null past MAX_TEXT_BYTES
 * characters in all, as one text result would be refused.
 */
export function textToCopy(texts: readonly OutputText[]): string | null {
  const copied = texts
    .map(({ kind, text }) => (isTimed(kind) ? wordsOf(parseCues(text)) : text))
    .map((text) => text.trim())
    .filter((text) => text !== '')
    .join('\n\n');
  return copied.length > MAX_TEXT_BYTES ? null : copied;
}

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
    // One that worked and saved nothing is titled by its tool and file
    // alone: why is in the first line under it, and is said with it.
    else if (job.state === 'done' && job.made === 0 && job.detail) {
      said.push(`${job.title}. ${job.detail.split('\n')[0]}`);
    } else said.push(job.title);
  }
  for (const id of before.keys()) {
    if (!jobs.some((job) => job.id === id)) before.delete(id);
  }
  return said.length > 0 ? said.join('. ') : null;
}
