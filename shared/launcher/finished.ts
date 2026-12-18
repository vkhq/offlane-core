// Runs that ended lately, as rows of the empty launcher once their cards
// have gone: for ten minutes, the newest three. Named by ids main made,
// never by what they made. No Electron, Node or React imports, so main,
// the page and the unit tests load it.
import { isScreenCommand } from './screenCommands';
import type { ActionId, LauncherItem } from './types';

/** How long an ended run is offered. */
export const FINISHED_MS = 10 * 60_000;

/** The most offered at once. */
export const MAX_FINISHED = 3;

/** An ended run, as far as its row needs it. */
export interface FinishedRun {
  id: string;
  /** "Muted clip.mov", "Muted 5 files". */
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

/** A run's row. One not yet seen is `fresh`: it takes the selection. */
export function finishedItem(run: FinishedRun): LauncherItem {
  return {
    id: runItemId(run.id),
    source: 'run',
    title: run.title,
    ...(run.detail && { subtitle: run.detail }),
    ...(!run.seen && { fresh: true as const }),
    actions: finishedActions(run),
  };
}

/** Whether a row may be selected before the person has typed anything: not
 *  an ended run already seen, nor a command that captures, records or acts
 *  on the screen, which a stray ↵ would otherwise start. */
const safeFirst = (item: LauncherItem) =>
  (item.source !== 'run' || item.fresh === true) && !isScreenCommand(item);

/** The row selected to begin with. With nothing typed, the first that isn't
 *  an ended run already seen or a screen command; with something typed, the
 *  first that isn't a run already seen, since what was typed asked for the
 *  rest. The first row when none is. */
export function firstSelected(
  items: readonly LauncherItem[],
  query = '',
): number {
  const typed = query.trim() !== '';
  const at = items.findIndex((item) =>
    typed ? item.source !== 'run' || item.fresh : safeFirst(item),
  );
  return at === -1 ? 0 : at;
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
