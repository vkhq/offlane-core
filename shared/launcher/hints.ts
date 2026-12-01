// SPDX-License-Identifier: GPL-3.0-or-later
// Three quiet rows at the end of the empty launcher that teach what can't
// be seen: dropping a file, pasting one, and using Finder's selection. Each
// goes once it has been done or dismissed, and all of them after the
// launcher has been opened twenty times. No Electron, Node or React
// imports, so main, the launcher page and the unit tests load it.
import type { LauncherItem } from './types';

export type HintId = 'drop' | 'paste' | 'finder';

export const HINT_IDS: readonly HintId[] = ['drop', 'paste', 'finder'];

/** After this many opens, no hint shows. */
export const HINT_OPENS = 20;

export const isHintId = (value: unknown): value is HintId =>
  HINT_IDS.includes(value as HintId);

/** A hint's row's id: "hint:drop". */
export const hintItemId = (hint: HintId) => `hint:${hint}`;

/** The hint a row's id names, or null. */
export function hintOf(itemId: unknown): HintId | null {
  if (typeof itemId !== 'string' || !itemId.startsWith('hint:')) return null;
  const hint = itemId.slice('hint:'.length);
  return isHintId(hint) ? hint : null;
}

/**
 * The hints still to show: not done, not dismissed, not once the launcher
 * has been opened HINT_OPENS times; the Finder one not while Finder's
 * selection is already used.
 */
export function hintsToShow({
  done,
  opens,
  finderOn,
}: {
  done: readonly HintId[];
  opens: number;
  finderOn: boolean;
}): HintId[] {
  if (opens >= HINT_OPENS) return [];
  return HINT_IDS.filter(
    (hint) => !done.includes(hint) && !(hint === 'finder' && finderOn),
  );
}

/** What each says. */
const HINT_TITLES: Record<HintId, string> = {
  drop: 'Drop a file here',
  paste: 'Copy a file, then press ⌘V',
  finder: 'Use files selected in Finder: turn on…',
};

/** The hints as rows: ↵ on the Finder one turns it on; ↵ on the others,
 *  and ⌘K on any, dismisses it. */
export const hintItems = (hints: readonly HintId[]): LauncherItem[] =>
  hints.map((hint) => ({
    id: hintItemId(hint),
    source: 'hint',
    title: HINT_TITLES[hint],
    actions: hint === 'finder' ? ['open', 'dismiss'] : ['dismiss'],
  }));

/**
 * Whether the empty launcher shows its hints, last of all: not while
 * something is typed, held, being chosen for a tool, or open over the
 * list, nor while a run's card or a run that just finished is there, so
 * they never take the selection from one.
 */
export const showsHints = ({
  searching,
  busy,
  runs,
}: {
  searching: boolean;
  /** Something is held, a tool is picked first, or a view is open. */
  busy: boolean;
  /** A run's card, or a run that just finished, is listed. */
  runs: boolean;
}) => !searching && !busy && !runs;
