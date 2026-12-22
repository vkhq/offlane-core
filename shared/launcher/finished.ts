// Runs that ended lately, as rows of the empty launcher once their cards
// have gone: for ten minutes, the newest three. Named by ids main made,
// never by what they made. No Electron, Node or React imports, so main,
// the page and the unit tests load it.
import { opensOrShows } from './commandMarks';
import type { ActionId, LauncherItem, Source } from './types';

/** How long an ended run is offered. */
export const FINISHED_MS = 10 * 60_000;

/** The most offered at once. */
export const MAX_FINISHED = 3;

/** An ended run, as far as its row needs it. */
export interface FinishedRun {
  id: string;
  /** "Muted clip.mov", "Muted a.mov and 2 more"; of one that saved
   *  nothing, its tool and its files: "Compress PDF: tiny.pdf". */
  title: string;
  detail: string;
  state: 'done' | 'failed';
  /** How many files it made. */
  made: number;
  endedAt: number;
  /** Its card is still shown: it isn't a row as well. */
  carded: boolean;
  /** It was offered as a row in an earlier show: it no longer takes the
   *  selection. */
  seen: boolean;
  /** Some of it failed, and can be tried again. */
  retry: boolean;
  /** What it made can be moved to the Trash. */
  undo?: boolean;
  /** It worked and had nothing to save, as a file already as small as it
   *  gets: done, not failed, though it made nothing. */
  nothing?: boolean;
}

/** What a run's row says at its right of how it ended, where its tool's
 *  usual word wouldn't say it: it failed, or it worked with nothing to
 *  save, which is never said as failed. This is the one place a row says
 *  that nothing was saved: its title names its tool and files, and its
 *  line says why. */
export const FINISHED_LABELS = {
  failed: 'Failed',
  nothing: 'Nothing Saved',
} as const;

/** The word a run's row has at its right; none for one that saved what it
 *  made. */
export function finishedLabel(run: FinishedRun): string | null {
  if (run.state === 'failed') return FINISHED_LABELS.failed;
  return run.nothing ? FINISHED_LABELS.nothing : null;
}

/** A run's row's id. */
export const runItemId = (id: string) => `run:${id}`;

const RUN_ID = /^run:([0-9a-f-]{36})$/;

/** The run a row names, by its id; null for anything else. */
export function runIdOf(itemId: unknown): string | null {
  return typeof itemId === 'string' ? (RUN_ID.exec(itemId)?.[1] ?? null) : null;
}

/** Those offered now: ended within FINISHED_MS, their cards gone, the
 *  newest first, at most MAX_FINISHED. */
export function finishedRuns<T extends FinishedRun>(
  runs: readonly T[],
  now: number,
): T[] {
  return runs
    .filter(
      (run) =>
        !run.carded &&
        now - run.endedAt >= 0 &&
        now - run.endedAt <= FINISHED_MS,
    )
    .sort((a, b) => b.endedAt - a.endedAt)
    .slice(0, MAX_FINISHED);
}

/** What can be done to a run's row, the first being what ↵ does: open what
 *  it made (one file), or show them (several); for one that failed, try it
 *  again, or change its settings (⌘↵). Of one that partly failed, what
 *  failed can be tried again too. */
export function finishedActions(run: FinishedRun): ActionId[] {
  const again = run.retry ? (['try-again'] as const) : [];
  if (run.state === 'failed') {
    return [...again, 'change-settings', 'dismiss'];
  }
  if (run.made === 0) return [...again, 'dismiss'];
  return [
    ...(run.made === 1 ? (['open'] as const) : []),
    'reveal',
    'quick-look',
    'copy-file',
    'hold',
    'repeat',
    'change-settings',
    ...again,
    ...(run.undo ? (['undo'] as const) : []),
    'dismiss',
  ];
}

/** A run's row. One not yet seen is `fresh`: it takes the selection. How
 *  it ended is said at its right where that isn't plain (`label`). */
export function finishedItem(run: FinishedRun): LauncherItem {
  const label = finishedLabel(run);
  return {
    id: runItemId(run.id),
    source: 'run',
    title: run.title,
    ...(run.detail && { subtitle: run.detail }),
    ...(label && { label }),
    ...(!run.seen && { fresh: true as const }),
    actions: finishedActions(run),
  };
}

/** The sources whose rows only open something when ↵ is pressed: an app, a
 *  file or folder, what a tool made, a tool's page, a pane of the Mac's
 *  settings. Any other source may run something (a script, a paste, a
 *  timer), so its rows are never selected before something is typed. */
const OPENING_SOURCES: ReadonlySet<Source> = new Set([
  'app',
  'file',
  'output',
  'tool',
  'setting',
]);

/**
 * Whether a row may be selected before the person has typed anything: one
 * whose ↵ only opens or shows something, or a run that ended since the
 * panel last showed. Denied by default: a run already seen, any command not
 * marked as one that opens or shows (see commandMarks.ts), and every row of
 * any other source.
 */
export function safeFirstRow(item: LauncherItem): boolean {
  const enter = item.actions[0];
  if (item.source === 'run') return item.fresh === true;
  if (item.source === 'command') {
    return enter === 'run' && opensOrShows(item.id);
  }
  return OPENING_SOURCES.has(item.source) && enter === 'open';
}

/** The index `firstSelected` gives when no row is to be selected. */
export const NOTHING_SELECTED = -1;

/**
 * The row selected to begin with, by index. With nothing typed and nothing
 * held, the first that `safeFirstRow` allows, or NOTHING_SELECTED when there
 * is none, so ↵ does nothing until the person moves to a row or types. With
 * something typed, or something held, as it always was: the first row that
 * isn't a run already seen, else the first, since the person asked for them.
 */
export function firstSelected(
  items: readonly LauncherItem[],
  query = '',
  held = false,
): number {
  if (!held && query.trim() === '') return items.findIndex(safeFirstRow);
  const at = items.findIndex((item) => item.source !== 'run' || item.fresh);
  return at === -1 ? 0 : at;
}

/**
 * The row selected once the rows change while the panel shows (one hidden,
 * or ranked again as more is found), by index: the one selected before
 * where it is still there, else as `firstSelected` chooses, by the same
 * rule. `before` is the id of the row selected before, or null for none.
 */
export function selectedAfter(
  items: readonly LauncherItem[],
  before: string | null,
  query = '',
  held = false,
): number {
  const kept =
    before === null ? -1 : items.findIndex(({ id }) => id === before);
  return kept === -1 ? firstSelected(items, query, held) : kept;
}

/**
 * The row the empty launcher selects as it shows, by id, when that isn't
 * simply its first: the newest run that ended since the panel last showed,
 * so ⌘C copies what it made and ⇥ holds it without ↑ first. Null when
 * there is none, and the selection is as it always was. Given the rows of
 * the Just Finished section, newest first.
 */
export function freshRunSelected(
  finished: readonly LauncherItem[],
): string | null {
  const newest = finished[0];
  return newest?.source === 'run' && newest.fresh ? newest.id : null;
}
