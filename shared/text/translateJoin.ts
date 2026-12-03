// A document translated without moving anything but its words (and, in
// plain text, the line breaks inside a paragraph: see `unwrapped`). The text is
// split into parts (see split.ts); only the words are sent to be translated,
// and the translations are put back in their places, so a Markdown file
// keeps its headings, lists, code and links' targets, and a subtitle file
// its numbers and times, exactly as they were.
//
// Markup inside words (inline code, a link's target, a subtitle's <i> tag)
// must come back unchanged too. It is sent as a numbered mark such as ⟦0⟧,
// so the sentence around it is translated whole, and put back after. An
// engine may drop, repeat or reorder a mark; then that part is sent again
// as the runs of words between its markup, each translated alone, which is
// a poorer translation but never a broken file.
//
// No Electron, Node or React imports, so every side loads it, and tests
// drive it with a made-up translator.
import { type Span, type TextPart, protectedSpans, splitText } from './split';

/** The kinds of text a document is read as (see main/text/read.ts). */
export type TranslatedKind = 'plain' | 'markdown' | 'srt' | 'vtt';

/** The most characters sent as one text: a longer paragraph is sent in
 *  pieces, cut at the end of a sentence where there is one. */
export const MAX_PIECE_CHARS = 5000;

/** The most texts, and characters, sent in one request to an engine: small
 *  enough that what comes back stays well under what one answer may hold,
 *  and that progress moves on a long document. */
export const BATCH_TEXTS = 100;
export const BATCH_CHARS = 20_000;

const OPEN = '⟦';
const CLOSE = '⟧';

/** Translates `texts`, giving one translation for each, in order. */
export type Translator = (texts: string[]) => Promise<string[]>;

/** Whether `text` has words to translate: a letter of any script. Numbers,
 *  punctuation and symbols alone are kept as they are. */
export const hasWords = (text: string) => /\p{L}/u.test(text);

/** A text of words with its markup as numbered marks, and the markup each
 *  mark stands for, in order. */
export interface Masked {
  source: string;
  tokens: string[];
}

/** The mark that stands for the `index`th piece of markup. */
const mark = (index: number) => `${OPEN}${index}${CLOSE}`;

/**
 * Where a link's words open, for each span that is a link's target or
 * reference after them ("](…)" or "][…]"): its "[" (or "![" for a picture),
 * found back from the span, brackets in the words counted. Kept with the
 * target, so a link's words stay between its own brackets whatever the
 * engine does with the words.
 */
function linkOpenings(words: string, spans: readonly Span[]): Span[] {
  const found: Span[] = [];
  let floor = 0;
  for (const span of spans) {
    if (words[span.start] === ']') {
      let depth = 0;
      for (let at = span.start - 1; at >= floor; at -= 1) {
        const char = words[at];
        if (words[at - 1] === '\\') continue;
        if (char === ']') depth += 1;
        else if (char === '[') {
          if (depth === 0) {
            const start =
              words[at - 1] === '!' && at - 1 >= floor ? at - 1 : at;
            found.push({ start, end: at + 1 });
            break;
          }
          depth -= 1;
        }
      }
    }
    floor = span.end;
  }
  return found;
}

/** Every piece of markup kept in `words`, in order: the spans given, and
 *  the openings of their links. */
function keptSpans(words: string, spans: readonly Span[]): Span[] {
  return [...spans, ...linkOpenings(words, spans)].sort(
    (a, b) => a.start - b.start,
  );
}

/**
 * `words` with each of `spans` (in order, never overlapping) as a numbered
 * mark. Words that already hold a mark's brackets must not be masked, as
 * what comes back couldn't be told apart: the plan sends those as runs.
 */
export function maskSpans(words: string, spans: readonly Span[]): Masked {
  const tokens: string[] = [];
  let source = '';
  let at = 0;
  for (const span of spans) {
    source += words.slice(at, span.start) + mark(tokens.length);
    tokens.push(words.slice(span.start, span.end));
    at = span.end;
  }
  return { source: source + words.slice(at), tokens };
}

/**
 * A translation with its marks made back into the markup they stand for.
 * Null unless every mark is there once, in the order it was sent, and
 * nothing else that looks like one is: anything else would put markup
 * where it wasn't, or lose it.
 */
export function unmask(
  translated: string,
  tokens: readonly string[],
): string | null {
  const pattern = new RegExp(`${OPEN}\\s*(\\d+)\\s*${CLOSE}`, 'g');
  let next = 0;
  let ok = true;
  const text = translated.replace(pattern, (_, digits: string) => {
    const index = Number(digits);
    if (index !== next) ok = false;
    next += 1;
    return tokens[index] ?? '';
  });
  if (!ok || next !== tokens.length) return null;
  if (text.includes(OPEN) || text.includes(CLOSE)) {
    // A stray bracket the engine made from a mark; unless the markup put
    // it there itself, which it can't, as such words are never masked.
    return null;
  }
  return text;
}

/**
 * `text` in pieces of at most `max` characters that join back to it: cut
 * after the last sentence in reach, else at the last space, else at `max`
 * (never between the two halves of one character).
 */
export function piecesOf(text: string, max = MAX_PIECE_CHARS): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > max) {
    const reach = rest.slice(0, max);
    const floor = Math.floor(max / 2);
    let cut = -1;
    const sentence = /[.!?。！？…][”"’')\]]*\s+/g;
    for (
      let found = sentence.exec(reach);
      found;
      found = sentence.exec(reach)
    ) {
      const end = found.index + found[0].length;
      if (end > floor && end < reach.length) cut = end;
    }
    if (cut < 0) {
      const space = reach.search(/\s\S*$/);
      if (space > floor) cut = space + 1;
    }
    if (cut < 0) {
      cut = max;
      const code = rest.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    }
    pieces.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) pieces.push(rest);
  return pieces;
}

/**
 * A paragraph of plain text as one run of words: a line break inside it
 * becomes a space, as a translator reads each line as a sentence of its
 * own and a paragraph wrapped to a width comes back in fragments. A break
 * after a line that ends a sentence, before one that starts with a
 * capital (a poem, an address), is kept. The translation is as long as it
 * is, so the old width couldn't be kept anyway.
 */
export function unwrapped(text: string): string {
  return text.replace(/[ \t]*\r?\n[ \t]*/g, (found, at: number) => {
    const before = text.slice(0, at);
    const after = text.slice(at + found.length);
    const ends = /[.!?:;。！？…][”"’')\]]*$/.test(before);
    const starts = /^[“"‘'([]*\p{Lu}/u.test(after);
    return ends && starts ? found : ' ';
  });
}

/** Kept text, or the index of a text sent to be translated. */
type Slot = string | number;

/** How one part of the document comes back. */
type Planned =
  | { kind: 'keep'; text: string }
  /** Sent whole as text `unit`, its markup as marks. */
  | { kind: 'masked'; unit: number; tokens: string[]; words: string }
  /** Sent as the texts its slots name, the rest kept. */
  | { kind: 'slots'; slots: Slot[] };

/** Texts to send, and how the document is put back from them. */
class Plan {
  readonly texts: string[] = [];
  readonly parts: Planned[] = [];

  /** Sends `text`, kept apart from the white space around it, as one or
   *  more pieces; text without words is kept. */
  slotsOf(text: string, slots: Slot[] = []): Slot[] {
    for (const piece of piecesOf(text)) {
      const start = piece.length - piece.trimStart().length;
      const end = piece.trimEnd().length;
      const words = piece.slice(start, end);
      if (start > 0) slots.push(piece.slice(0, start));
      if (hasWords(words)) {
        slots.push(this.texts.length);
        this.texts.push(words);
      } else if (words) {
        slots.push(words);
      }
      if (end < piece.length) slots.push(piece.slice(end));
    }
    return slots;
  }

  /** Words with markup in them sent as the runs between the markup, each
   *  alone; the markup kept. */
  runsOf(words: string, spans: readonly Span[]): Slot[] {
    const slots: Slot[] = [];
    let at = 0;
    for (const span of spans) {
      this.slotsOf(words.slice(at, span.start), slots);
      slots.push(words.slice(span.start, span.end));
      at = span.end;
    }
    return this.slotsOf(words.slice(at), slots);
  }
}

/** Whether markup within words is kept for a kind of text: Markdown's and
 *  a subtitle's, not plain text's, which has none. */
const hasMarkup = (kind: TranslatedKind) => kind !== 'plain';

function plan(parts: readonly TextPart[], kind: TranslatedKind): Plan {
  const made = new Plan();
  for (const part of parts) {
    if (part.kind === 'keep' || !hasWords(part.text)) {
      made.parts.push({ kind: 'keep', text: part.text });
      continue;
    }
    const spans = hasMarkup(kind)
      ? keptSpans(part.text, protectedSpans(part.text))
      : [];
    if (spans.length === 0) {
      const words = kind === 'plain' ? unwrapped(part.text) : part.text;
      made.parts.push({ kind: 'slots', slots: made.slotsOf(words) });
    } else if (
      part.text.length <= MAX_PIECE_CHARS &&
      !part.text.includes(OPEN) &&
      !part.text.includes(CLOSE)
    ) {
      const masked = maskSpans(part.text, spans);
      // Words that are all markup (a link whose words are code) are kept.
      if (!hasWords(masked.source)) {
        made.parts.push({ kind: 'keep', text: part.text });
        continue;
      }
      made.parts.push({
        kind: 'masked',
        unit: made.texts.length,
        tokens: masked.tokens,
        words: part.text,
      });
      made.texts.push(masked.source);
    } else {
      made.parts.push({ kind: 'slots', slots: made.runsOf(part.text, spans) });
    }
  }
  return made;
}

/** The slots put back, each text from `translated`. */
const fill = (slots: readonly Slot[], translated: readonly string[]) =>
  slots
    .map((slot) => (typeof slot === 'number' ? translated[slot] : slot))
    .join('');

/**
 * `text`, read as `kind`, with its words translated by `translate` and
 * everything else as it was. `translate` is asked once for every part, and
 * again only for parts whose markup didn't come back whole. Null when
 * there are no words to translate, and `translate` is then never asked.
 */
export async function translateDocument(
  text: string,
  kind: TranslatedKind,
  translate: Translator,
): Promise<string | null> {
  const made = plan(splitText(text, kind), kind);
  if (made.texts.length === 0) return null;
  const translated = await translate(made.texts);

  // Parts whose marks didn't survive, sent again as their runs.
  const again = new Plan();
  const redone = new Map<number, Slot[]>();
  made.parts.forEach((part, i) => {
    if (part.kind !== 'masked') return;
    if (unmask(translated[part.unit], part.tokens) !== null) return;
    const spans = keptSpans(part.words, protectedSpans(part.words));
    redone.set(i, again.runsOf(part.words, spans));
  });
  const second = again.texts.length > 0 ? await translate(again.texts) : [];

  return made.parts
    .map((part, i) => {
      switch (part.kind) {
        case 'keep':
          return part.text;
        case 'slots':
          return fill(part.slots, translated);
        case 'masked': {
          const slots = redone.get(i);
          return slots
            ? fill(slots, second)
            : unmask(translated[part.unit], part.tokens)!;
        }
      }
    })
    .join('');
}

/**
 * `texts` in batches for an engine, in order, as [start, end) ranges: at
 * most `maxTexts` texts and, unless one text is longer, `maxChars`
 * characters each.
 */
export function batchesOf(
  texts: readonly string[],
  maxTexts = BATCH_TEXTS,
  maxChars = BATCH_CHARS,
): [number, number][] {
  const batches: [number, number][] = [];
  let start = 0;
  let chars = 0;
  texts.forEach((text, i) => {
    const full =
      i - start >= maxTexts || (i > start && chars + text.length > maxChars);
    if (full) {
      batches.push([start, i]);
      start = i;
      chars = 0;
    }
    chars += text.length;
  });
  if (start < texts.length) batches.push([start, texts.length]);
  return batches;
}
