// SPDX-License-Identifier: GPL-3.0-or-later
// What Cut by Words' page reads before its tool runs: the words of its file
// with their times, a page at a time, as a two-hour talk's words are more
// than one answer may hold. They are those kept beside a recording of the
// Recordings Library, or heard, only where the page says the person asked
// for that (see media/fileWords.ts): without it, a file with none kept is
// answered with none, and nothing is heard.
//
// The file is named as an editor names one (see MediaRef), so the method
// needs `files.tokens`, which no AI app may hold. It refuses a file that is
// gone, one that can't be heard now (no FFmpeg, no speech engine), and one
// in which no words were heard, each in words.
//
// No Electron import, so the core can carry it as it is.
import { wordsPrint } from '../../shared/media/cutWords';
import type { TimedWord } from '../../shared/text/words';
import { defineMethod } from '../api/method';
import type { Registry } from '../api/registry';
import type { FileWords, WordsSource } from '../media/fileWords';
import { checkMediaRef, mediaSources, type MediaSourcesDeps } from './media';

/** The most bytes of words one answer holds: half of the most an answer
 *  may hold, for the rest of it and room to spare. */
export const WORDS_PAGE_BYTES = 512 * 1024;

/** The most words one answer holds. */
export const WORDS_PAGE_COUNT = 20_000;

export type CutWordsMethodsDeps = MediaSourcesDeps & { words: FileWords };

/** One page of a file's words. */
export type WordsPage = {
  /** The language they are in, and the engine that heard them. */
  language: string;
  engine: string;
  /** Kept beside the recording, or heard just now. */
  source: WordsSource;
  /** The print of all of them, which the tool's plan names (see
   *  shared/media/cutWords.ts). */
  print: string;
  /** How many words there are in all. */
  total: number;
  /** The place of the first word in this page. */
  from: number;
  words: TimedWord[];
  /** Where the next page starts, or null after the last. */
  next: number | null;
};

const fields = (raw: unknown): Record<string, unknown> =>
  typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};

/** The params of `media.words`, which are untrusted: the file, where the
 *  page starts (the first word unless given), and whether the person
 *  asked for the file to be heard where it has no words kept. */
export function checkWords(raw: unknown) {
  const { from = 0, hear = false } = fields(raw);
  if (
    !Number.isSafeInteger(from) ||
    (from as number) < 0 ||
    typeof hear !== 'boolean'
  ) {
    throw new Error('Invalid request');
  }
  return {
    media: checkMediaRef(fields(raw).media),
    from: from as number,
    hear,
  };
}

/** About how many bytes a word takes in an answer: never fewer. */
const wordBytes = (word: TimedWord) => word.text.length * 3 + 64;

/** The words from `from` that fit in one answer: at least one where any
 *  are left. */
export function pageOf(
  words: readonly TimedWord[],
  from: number,
): { words: TimedWord[]; next: number | null } {
  const page: TimedWord[] = [];
  let bytes = 0;
  let at = from;
  while (at < words.length && page.length < WORDS_PAGE_COUNT) {
    const size = wordBytes(words[at]);
    if (page.length > 0 && bytes + size > WORDS_PAGE_BYTES) break;
    page.push(words[at]);
    bytes += size;
    at += 1;
  }
  return { words: page, next: at < words.length ? at : null };
}

/** Adds `media.words`, under `files.tokens`. */
export function addCutWordsMethods(
  registry: Registry,
  deps: CutWordsMethodsDeps,
): void {
  const find = mediaSources(deps);
  // A print is worked out once for each set of words, as every page of
  // the same words names it.
  const prints = new WeakMap<object, string>();

  registry.add(
    defineMethod({
      name: 'media.words',
      scope: 'files.tokens',
      params: checkWords,
      run: async (ctx, { media, from, hear }): Promise<WordsPage | null> => {
        const { file } = find(media, ctx);
        const found = await deps.words.words(file, {
          hear,
          signal: ctx.signal,
        });
        if (!found) return null;
        const { times, source } = found;
        let print = prints.get(times);
        if (print === undefined) {
          print = wordsPrint(times);
          prints.set(times, print);
        }
        const page = pageOf(times.words, from);
        return {
          language: times.language,
          engine: times.engine,
          source,
          print,
          total: times.words.length,
          from,
          words: page.words.map(({ text, start, end }) => ({
            text,
            start,
            end,
          })),
          next: page.next,
        };
      },
    }),
  );
}
