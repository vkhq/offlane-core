// SPDX-License-Identifier: GPL-3.0-or-later
// ↑ in an empty search field goes back through what was searched before,
// as a shell's history does; ↓ comes forward again. Kept in memory only,
// and gone when the launcher is turned off or reset. No Electron, Node or
// React imports, so main, the launcher page and the unit tests load it.

/** The most searches kept. */
export const MAX_PAST = 20;

/** The longest search kept. */
const MAX_LENGTH = 200;

/** What a search is kept as, or null for one that isn't kept: empty, too
 *  long, or with a control character in it. */
export function pastSearch(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const kept = text.trim();
  if (!kept || kept.length > MAX_LENGTH || /\p{C}/u.test(kept)) return null;
  return kept;
}

/** The searches kept, the newest first, with `text` added in front. */
export function addSearch(past: readonly string[], text: unknown): string[] {
  const kept = pastSearch(text);
  if (kept === null) return [...past];
  return [kept, ...past.filter((one) => one !== kept)].slice(0, MAX_PAST);
}

/** Where ↑ and ↓ are in the searches: null while not going through them. */
export type Recall = number | null;

/**
 * What ↑ (`step` -1) or ↓ (1) does, going through the searches: the text
 * to show, and where it is now. ↑ starts from the newest and goes back,
 * stopping at the oldest; ↓ comes forward, and past the newest leaves the
 * field empty again. Null when the key isn't for this: ↓ when not going
 * through them, or ↑ with none kept.
 */
export function recallStep(
  past: readonly string[],
  at: Recall,
  step: -1 | 1,
): { at: Recall; text: string } | null {
  if (step === -1) {
    if (past.length === 0) return null;
    const next = at === null ? 0 : Math.min(at + 1, past.length - 1);
    return { at: next, text: past[next] };
  }
  if (at === null) return null;
  if (at <= 0) return { at: null, text: '' };
  return { at: at - 1, text: past[at - 1] };
}

/**
 * Whether ↑ starts going back through the searches: the field is empty,
 * the first row is selected (above it there is nothing to go to), no run's
 * card takes the key, and nothing is held or open over the list.
 */
export const startsRecall = ({
  query,
  selected,
  cards,
  busy,
}: {
  query: string;
  selected: number;
  /** A run's card is there to take ↑ from the first row. */
  cards: boolean;
  /** Something is held, a tool is picked first, or a view is open. */
  busy: boolean;
}) => query === '' && selected === 0 && !cards && !busy;
