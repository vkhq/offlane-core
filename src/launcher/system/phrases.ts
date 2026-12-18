// SPDX-License-Identifier: GPL-3.0-or-later
// The rows offered for a phrase that names one of the Mac's commands, in a
// section of their own above the results. What is typed is read against
// the cards (cards.ts) as it changes, which runs nothing: each card's
// feature makes its rows from what was read, and does what a row is run
// for. A row runs only if it was handed out this show, and only while what
// is typed still reads as its card: the phrase is read again then, so a
// row is never run for words that are no longer there. Nothing is kept
// once the panel hides. No Electron import, so unit tests load it.
import type {
  CheckedItem,
  CheckedRun,
} from '../../../shared/launcher/commands';
import {
  actionTitle,
  SECONDARY_ACTION,
} from '../../../shared/launcher/commands';
import {
  type PhraseMatch,
  phraseRowOf,
  type PhraseSection,
  readPhrase,
  warmPhraseCard,
} from '../../../shared/launcher/systemPhrases';
import type {
  ActionDescriptor,
  LauncherItem,
  RunResult,
} from '../../../shared/launcher/types';
import type { EndFrom } from '../../../shared/system/endProcess';
import type { Card } from './card';

/** A phrase row's run, as it passed the checks. */
export type PhraseRun = Extract<CheckedRun, { kind: 'phrase' }>;

/** What a card's feature does with its phrase. */
export interface PhraseFeature {
  /** The rows for what was read, each with an id made by phraseItemId
   *  for this card, and the terminal command it stands for where it has
   *  one (commandOf). Made as the person types, so nothing is run to make
   *  them. */
  rows(match: PhraseMatch): LauncherItem[];
  /** Does what a row was run for: `row` as it is now, made again from
   *  what is typed now. `from` says where the press came from: a row that
   *  changes the Mac does so only for a press in the panel, and takes a
   *  press that doesn't say for one from elsewhere. */
  run(
    run: PhraseRun,
    match: PhraseMatch,
    row: LauncherItem,
    from?: EndFrom,
  ): Promise<RunResult> | RunResult;
}

export interface PhraseRowsDeps {
  cards: readonly Card[];
  /** The features there are, by card id. A card without one offers no
   *  rows. */
  features: Readonly<Partial<Record<string, PhraseFeature>>>;
  locale: () => string;
  /** Waits for the core's next turn, so that what is asked meanwhile is
   *  answered between one card warmed and the next. */
  nextTurn?: () => Promise<void>;
}

/** The core's next turn, after what is waiting to be answered. */
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

export class PhraseRows {
  /** Every row handed out since the panel last hid. */
  private readonly handed = new Map<string, LauncherItem>();
  /** The cards being made ready to read, or made so; once is enough, as
   *  what is made is kept for as long as the core runs. */
  private warming: Promise<void> | null = null;

  constructor(private readonly deps: PhraseRowsDeps) {}

  /**
   * Makes every card's phrases ready to read (see warmPhraseCard), so the
   * first letter typed is read as fast as the next. A card at a time, each
   * on a turn of its own, so a search asked meanwhile waits for one card
   * at most. Then the reading itself is tried, as the first keys would
   * be read; nothing is handed out. Only once: a second call is given the
   * first one's promise.
   */
  warm(): Promise<void> {
    const turn = this.deps.nextTurn ?? nextTurn;
    this.warming ??= (async () => {
      for (const card of this.deps.cards) {
        await turn();
        warmPhraseCard(card);
      }
      await turn();
      for (let round = 0; round < 2; round++) {
        for (const text of ['s', 'sa']) {
          readPhrase(this.deps.cards, text, this.deps.locale());
        }
      }
    })();
    return this.warming;
  }

  /** The card and its feature for what is typed, if it names one. */
  private read(
    text: string,
  ): { match: PhraseMatch; card: Card; feature: PhraseFeature } | null {
    const match = readPhrase(this.deps.cards, text, this.deps.locale());
    if (!match) return null;
    const card = this.deps.cards.find(({ id }) => id === match.card);
    const feature = Object.hasOwn(this.deps.features, match.card)
      ? this.deps.features[match.card]
      : undefined;
    return card && feature ? { match, card, feature } : null;
  }

  /** A card's rows for a phrase: only those with its own ids. */
  private rowsOf(
    card: Card,
    feature: PhraseFeature,
    match: PhraseMatch,
  ): LauncherItem[] {
    return feature
      .rows(match)
      .filter(
        (item) =>
          item.source === 'phrase' && phraseRowOf(item.id)?.card === card.id,
      );
  }

  /** The section for what is typed, if it is a phrase that names a card
   *  with rows to offer; its rows are handed out. */
  search(text: string): PhraseSection | null {
    const read = this.read(text);
    if (!read) return null;
    const items = this.rowsOf(read.card, read.feature, read.match);
    if (items.length === 0) return null;
    for (const item of items) this.handed.set(item.id, item);
    return { title: read.card.title, items };
  }

  /** Whether a row was handed out this show. */
  has(itemId: string): boolean {
    return this.handed.has(itemId);
  }

  /** What can be done to a row handed out, for the ⌘K panel: its own
   *  actions, the first being what ↵ does. */
  actions(item: Extract<CheckedItem, { kind: 'phrase' }>): ActionDescriptor[] {
    const row = this.handed.get(item.itemId);
    if (!row) throw new Error('Unknown item');
    const secondary = SECONDARY_ACTION.phrase;
    return row.actions.map((id, index) => ({
      id,
      title: actionTitle(id, 'phrase', item.itemId),
      group: 'main',
      ...(index === 0
        ? { shortcut: '↵' }
        : id === secondary && { shortcut: '⌘↵' }),
    }));
  }

  /** Runs a row handed out this show, for what is typed now; `from` is
   *  passed on to its feature. */
  async run(run: PhraseRun, from?: EndFrom): Promise<RunResult> {
    const handed = this.handed.get(run.itemId);
    if (!handed || !handed.actions.includes(run.action)) {
      throw new Error('Unknown item or action');
    }
    const read = this.read(run.query);
    if (!read || read.card.id !== run.card) {
      throw new Error('That was for something typed before');
    }
    const row = this.rowsOf(read.card, read.feature, read.match).find(
      ({ id }) => id === run.itemId,
    );
    if (!row || !row.actions.includes(run.action)) {
      throw new Error('That isn’t offered any more');
    }
    return read.feature.run(run, read.match, row, from);
  }

  /** The panel has hidden: no row handed out runs again. */
  clear(): void {
    this.handed.clear();
  }
}
