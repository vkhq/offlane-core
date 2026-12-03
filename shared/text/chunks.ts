// SPDX-License-Identifier: GPL-3.0-or-later
// A document summarized in parts. A language model reads only so much at
// once (macOS's on-device model, 4,096 tokens, shared by its instructions,
// the text and what it writes), so a long document is cut into parts at
// paragraph edges, each part is summarized, and the summaries are
// summarized in turn, as many rounds as it takes for them to fit in one
// last request, which writes the summary itself.
//
// Tokens are estimated from characters, at a rate measured once on the
// document by the engine, so one count stands for thousands of paragraphs:
// each count is a request of its own.
//
// No Electron, Node or React imports, so every side loads it.

import { splitText } from './split';
import { hasWords, piecesOf } from './translateJoin';

/** A tag in a subtitle's words (`<i>`, `<v Ann>`, `{\an8}`): how it looks,
 *  not what is said. */
const CUE_TAG = /<[^>\n]*>|\{\\[^}\n]*\}/g;

/**
 * The words of a document of `kind`, as paragraphs to summarize, in order:
 * plain text's and Markdown's blocks without their markup, and a subtitle
 * file's cues as one run of speech (a sentence often goes on over several
 * cues), without numbers, times or tags. Text without letters is left out.
 */
export function paragraphsOf(
  text: string,
  kind: 'plain' | 'markdown' | 'srt' | 'vtt',
): string[] {
  const words = splitText(text, kind)
    .filter((part) => part.kind === 'text')
    .map((part) => part.text);
  if (kind === 'srt' || kind === 'vtt') {
    const speech = words
      .map((cue) => cue.replace(CUE_TAG, '').replace(/\s+/g, ' ').trim())
      .filter(hasWords)
      .join(' ');
    return speech ? [speech] : [];
  }
  return words.filter(hasWords);
}

/** What goes between the paragraphs of one part, and between summaries. */
export const PART_GAP = '\n\n';

/** The fewest tokens a character is taken to be: a count lower than this
 *  would only make parts the model then finds too long. */
const LEAST_PER_CHAR = 1 / 6;

/** The most tokens a character is taken to be: more than any script
 *  takes, so a count above it would only cut a document into thousands of
 *  needless requests. */
const MOST_PER_CHAR = 2;

/** The share of a model's window left spare, as an estimate can be low. */
const SPARE = 0.1;

/** The most rounds a summary may take: far more than 2 million characters
 *  need, so only an engine that writes more than it reads reaches it. */
export const MAX_ROUNDS = 8;

/** The longest text cut in two when the engine finds a part too long,
 *  below which it is given up on: a part that short is never too long. */
const LEAST_CUT_CHARS = 200;

/**
 * How many tokens a character of a text is taken to be, from `tokens`
 * counted in `chars` characters of it; never fewer than one for every six
 * characters, nor more than two a character.
 */
export function tokensPerChar(tokens: number, chars: number): number {
  if (!(chars > 0) || !Number.isFinite(tokens) || tokens < 0) {
    return LEAST_PER_CHAR;
  }
  return Math.min(MOST_PER_CHAR, Math.max(tokens / chars, LEAST_PER_CHAR));
}

/** The tokens `text` is estimated to take, at `perChar` a character. */
export const estimateTokens = (text: string, perChar: number): number =>
  Math.ceil(text.length * perChar);

/**
 * The tokens of text one request may carry, to a model whose window holds
 * `window` tokens in all: what is left once its instructions and the
 * longest answer it may write are in, with a tenth kept spare.
 */
export function textBudget(
  window: number,
  instructionTokens: number,
  answerTokens: number,
): number {
  return Math.floor(window * (1 - SPARE)) - instructionTokens - answerTokens;
}

/** `text` in pieces of at most `budget` tokens each, cut after a sentence
 *  where it can be, each without the white space around it. */
function fitting(text: string, budget: number, perChar: number): string[] {
  if (estimateTokens(text, perChar) <= budget) return [text];
  const most = Math.max(1, Math.floor(budget / perChar));
  return piecesOf(text, most)
    .map((piece) => piece.trim())
    .filter((piece) => piece !== '');
}

/**
 * Indexes of `sizes` (each a text's tokens) in groups, in order, whose
 * texts joined with `gap` tokens between them take at most `budget`
 * tokens; a text over the budget alone is a group of its own.
 */
export function groupsOf(
  sizes: readonly number[],
  budget: number,
  gap: number,
): number[][] {
  const groups: number[][] = [];
  let current: number[] = [];
  let used = 0;
  sizes.forEach((size, index) => {
    const added = current.length > 0 ? gap + size : size;
    if (current.length > 0 && used + added > budget) {
      groups.push(current);
      current = [];
      used = 0;
    }
    current.push(index);
    used += current.length > 1 ? gap + size : size;
  });
  if (current.length > 0) groups.push(current);
  return groups;
}

/**
 * `paragraphs` in parts of at most `budget` tokens each, in order, cut
 * only between paragraphs; a paragraph over the budget on its own is cut
 * after a sentence, else at a space. Joined with `PART_GAP` within a part.
 */
export function partsOf(
  paragraphs: readonly string[],
  budget: number,
  perChar: number,
): string[] {
  if (!(budget >= 1)) throw new RangeError('The budget must be a token.');
  const pieces = paragraphs
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== '')
    .flatMap((paragraph) => fitting(paragraph, budget, perChar));
  const gap = estimateTokens(PART_GAP, perChar);
  return groupsOf(
    pieces.map((piece) => estimateTokens(piece, perChar)),
    budget,
    gap,
  ).map((group) => group.map((index) => pieces[index]).join(PART_GAP));
}

/** What the engine made of one request: the text it wrote, or that it
 *  declined the text (its safety rules), or found it too long after all. */
export type PartAnswer = { text: string } | 'declined' | 'too-long';

/** What a summary in rounds needs. */
export interface RoundsPlan {
  /** Tokens a character is taken to be (see `tokensPerChar`). */
  perChar: number;
  /** Tokens of text the last request, which writes the summary, may
   *  carry. */
  finalBudget: number;
  /** Tokens of text a part's request may carry. */
  partBudget: number;
  /** The most tokens a part's summary is written in. */
  partAnswer: number;
  /**
   * Summarizes one request's text. `final` when what it writes is the
   * summary; `notes` when the text is summaries of parts rather than the
   * document's own words.
   */
  summarize: (
    text: string,
    request: { final: boolean; notes: boolean },
  ) => Promise<PartAnswer>;
  /** Requests done, of about how many there will be in all. */
  progress?: (done: number, total: number) => void;
}

/** A summary made in rounds. */
export interface Summarized {
  text: string;
  /** How many parts the document was read in. */
  parts: number;
  /** How many of those parts are missing from the summary: declined, or
   *  in a summary of parts that was declined. */
  declined: number;
}

/** Why a summary couldn't be made: a part too long even when cut down,
 *  or more rounds than any document needs. */
export class RoundsError extends Error {
  constructor(readonly code: 'too-long' | 'too-many-rounds') {
    super(code === 'too-long' ? 'A part is too long.' : 'Too many rounds.');
    this.name = 'RoundsError';
  }
}

/** A text to be summarized: the document's own words, or a summary of
 *  `covers` of its parts. */
type Piece = { text: string; covers: number };

/**
 * About how many more requests summarizing `count` summaries takes: in
 * one request if they fit, else in parts of about `fanIn` each, and on.
 */
export function requestsAfter(
  count: number,
  fitsInOne: boolean,
  fanIn: number,
): number {
  if (count <= 0) return 0;
  if (fitsInOne || count === 1) return 1;
  const step = Math.max(2, fanIn);
  let total = 0;
  for (let left = count; left > 1; left = Math.ceil(left / step)) {
    total += Math.ceil(left / step);
  }
  return Math.max(1, total);
}

/**
 * Summarizes `paragraphs` (a document's words, in order): in one request
 * if they fit in the last request's budget; otherwise each part, then the
 * summaries of parts, in rounds, until they fit. A part the engine
 * declines is left out and counted; a part it finds too long is cut in
 * two and tried again. Null when nothing could be summarized: every part
 * was declined, or the engine wrote nothing.
 */
export async function summarizeInRounds(
  paragraphs: readonly string[],
  plan: RoundsPlan,
): Promise<Summarized | null> {
  const { perChar } = plan;
  const tokens = (text: string) => estimateTokens(text, perChar);
  const gap = tokens(PART_GAP);
  let parts = 0;
  let declined = 0;
  let done = 0;
  let total = 0;
  const tell = () => plan.progress?.(done, Math.max(total, done));

  /**
   * Has the engine summarize `group` joined: its summaries, in order (one,
   * or none when declined, or more when it was too long and cut in two).
   * `final` while what it writes is to be the summary.
   */
  async function ask(
    group: readonly Piece[],
    final: boolean,
    notes: boolean,
  ): Promise<Piece[]> {
    const text = group.map((piece) => piece.text).join(PART_GAP);
    // A summary of the document's own words stands for one part of it; a
    // summary of summaries, for the parts they stood for.
    const covers = notes
      ? group.reduce((sum, piece) => sum + piece.covers, 0)
      : 1;
    const answer = await plan.summarize(text, { final, notes });
    done += 1;
    if (answer === 'too-long') {
      const halves = halvesOf(group);
      if (!halves) throw new RoundsError('too-long');
      // One request becomes two.
      total += 2;
      tell();
      const first = await ask(halves[0], false, notes);
      const second = await ask(halves[1], false, notes);
      return [...first, ...second];
    }
    const written = answer === 'declined' ? '' : answer.text.trim();
    if (!notes) parts += 1;
    tell();
    if (written === '') {
      declined += covers;
      return [];
    }
    return [{ text: written, covers }];
  }

  // The document's words, as pieces that fit a part, standing for no part
  // until they are summarized.
  let pieces: Piece[] = partsOf(paragraphs, plan.partBudget, perChar).map(
    (text) => ({ text, covers: 0 }),
  );
  if (pieces.length === 0) return null;
  let notes = false;
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const joined = pieces.map((piece) => piece.text).join(PART_GAP);
    if (tokens(joined) <= plan.finalBudget) {
      // The last request: what it writes is the summary.
      total = done + 1;
      tell();
      const made = await ask(pieces, true, notes);
      if (made.length === 1) {
        return {
          text: made[0].text,
          parts,
          // A half cut from a summary of parts counts none of them, so the
          // count can only be low, but never more than there were.
          declined: Math.min(declined, parts),
        };
      }
      if (made.length === 0) return null;
      // Too long after all, and cut: its halves' summaries go round again.
      pieces = made;
      notes = true;
      continue;
    }
    const groups = groupsOf(
      pieces.map((piece) => tokens(piece.text)),
      plan.partBudget,
      gap,
    );
    // This round's requests, then about what summarizing their summaries
    // will take.
    const fanIn = Math.floor(
      plan.partBudget / Math.max(1, plan.partAnswer + gap),
    );
    const after = requestsAfter(
      groups.length,
      groups.length * (plan.partAnswer + gap) <= plan.finalBudget,
      fanIn,
    );
    total = Math.max(total, done + groups.length + after);
    tell();
    const next: Piece[] = [];
    for (const group of groups) {
      next.push(
        ...(await ask(
          group.map((index) => pieces[index]),
          false,
          notes,
        )),
      );
    }
    if (next.length === 0) return null;
    pieces = next;
    notes = true;
  }
  throw new RoundsError('too-many-rounds');
}

/**
 * `group` in two halves to try again when the engine found it too long:
 * between its texts when it has more than one, else its one text cut near
 * the middle after a sentence. Null when it is too short to cut.
 */
function halvesOf(group: readonly Piece[]): [Piece[], Piece[]] | null {
  if (group.length > 1) {
    const middle = Math.ceil(group.length / 2);
    return [group.slice(0, middle), group.slice(middle)];
  }
  const [only] = group;
  if (!only || only.text.length < LEAST_CUT_CHARS) return null;
  const [first, ...rest] = piecesOf(
    only.text,
    Math.ceil(only.text.length / 2) + 1,
  );
  const second = rest.join('');
  if (!first?.trim() || !second.trim()) return null;
  // Both halves stand for what the whole did, so a declined half counts
  // what it held; the first keeps the count and the second adds none.
  return [
    [{ text: first.trim(), covers: only.covers }],
    [{ text: second.trim(), covers: 0 }],
  ];
}
