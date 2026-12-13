// SPDX-License-Identifier: GPL-3.0-or-later
// A command card: everything about one of the Mac's commands that a phrase
// names, in one small file of its own: what it is called, the phrases and
// pasted errors that name it, the program behind it as the footer shows
// it, and how its results are drawn. The phrases are read in
// shared/launcher/systemPhrases.ts; what its rows do is its feature's, which
// is handed to the launcher's phrase rows (phrases.ts). A card with no
// feature yet names its words, so no other card can take them, and offers
// no rows.
import type { PhraseCard } from '../../../shared/launcher/systemPhrases';

/** How a card's results are drawn. */
export type CardScreen =
  /** A row that is a scale of stops (a dial). */
  | 'dial'
  /** Tiles with large numbers: a switchboard. */
  | 'switchboard'
  /** Blocks sized and coloured by what they use: a heat map. */
  | 'heat-map'
  /** A plain list. */
  | 'list';

export interface Card extends PhraseCard {
  /** The program behind it, by its full path, with the arguments it is
   *  given: shown in the footer as the terminal command the screen stands
   *  for. Never run from here: a feature runs what it needs, through its
   *  own checked runner. */
  program?: { file: string; args: readonly string[] };
  screen?: CardScreen;
}

/** A card, as each file writes it. */
export const card = (written: Card): Card => written;

/** The terminal command a card stands for, as the footer shows it: the
 *  program by its name alone, with its arguments. */
export const commandOf = ({
  program,
}: Pick<Card, 'program'>): string | undefined =>
  program && [program.file.split('/').at(-1), ...program.args].join(' ');
