// SPDX-License-Identifier: GPL-3.0-or-later
// Phrases that name one of the Mac's commands: "don't sleep 2h", "port
// 3000", "kill node", "caffeinate -t 5400", or an error pasted whole, such
// as "EADDRINUSE: address already in use :::3000". Each command's card
// lists its phrases with blanks in them ({port}, {time}); this reads what
// was typed against them, the whole of it, and each blank with a reader of
// its own, so "2h", "90 min" and "1h 30m" are read alike everywhere. What
// was typed is only read: nothing here, or anywhere it goes, runs it. No
// Electron, Node or React imports, so main, the launcher page and the unit
// tests all load it, as readTimer is loaded beside it.
import { readHash } from '../system/checksum';
import { readDay } from '../system/fileDate';
import { readHost } from '../system/lookUp';
import { readServer } from '../system/ssh';
import { durationOf, timeOf } from './calc/time';
import type { LauncherItem } from './types';

/** A command's words: its id and title, the phrases that name it, and the
 *  errors it is offered for when one is pasted, each with a named group
 *  for every blank it reads ("port"). */
export interface PhraseCard {
  id: string;
  title: string;
  phrases: readonly string[];
  errors?: readonly RegExp[];
}

/** What a phrase's blanks were read as. */
export interface PhraseBlanks {
  /** {port}: a port, from 1 to 65535. */
  port?: number;
  /** {time}: a length of time, in milliseconds. */
  time?: number;
  /** {clock}: a time of day, in minutes after midnight. */
  clock?: number;
  /** {seconds}: a whole number of seconds, as a program takes it. */
  seconds?: number;
  /** {name}: a program's or an app's name: words starting with a letter. */
  name?: string;
  /** {host}: a host's name with a dot in it, "localhost", or an address,
   *  lowercased; never anything that starts with "-". */
  host?: string;
  /** {hash}: a SHA-256, 64 hexadecimal digits, lowercased. */
  hash?: string;
  /** {server}: a host's name in the person's SSH settings, as it may be
   *  opened: never anything that starts with "-". */
  server?: string;
  /** {date}: a day, as typed, where the launcher's date reader reads it
   *  as one: "25 dec", "yesterday", "2026-12-01". */
  date?: string;
}

/** What was typed, read as one of the cards. */
export interface PhraseMatch {
  /** The card's id. */
  card: string;
  /** The phrase it was read as, blanks and all; an error's source, if it
   *  was pasted. */
  phrase: string;
  blanks: PhraseBlanks;
  /** It was an error pasted, not a phrase typed. */
  pasted?: true;
}

/** The longest text read as a phrase; longer is something else. */
export const MAX_PHRASE = 200;

/** The longest text looked through for an error pasted. */
export const MAX_PASTED = 2000;

/** The shortest and the longest time a phrase may hold. */
export const MIN_PHRASE_TIME = 60_000;
export const MAX_PHRASE_TIME = 7 * 86_400_000;

type BlankName = keyof PhraseBlanks;

/** Reads one blank: its value, or null when what is there isn't one. */
type BlankReader<K extends BlankName> = (
  text: string,
  locale?: string,
) => PhraseBlanks[K] | null;

const readPort: BlankReader<'port'> = (text) => {
  if (!/^[1-9]\d{0,4}$/.test(text)) return null;
  const port = Number(text);
  return port <= 65535 ? port : null;
};

const readTime: BlankReader<'time'> = (text, locale) => {
  const ms = durationOf(text, locale);
  return ms !== null && ms >= MIN_PHRASE_TIME && ms <= MAX_PHRASE_TIME
    ? ms
    : null;
};

const readClock: BlankReader<'clock'> = (text) => timeOf(text);

const readSeconds: BlankReader<'seconds'> = (text) => {
  if (!/^[1-9]\d{0,6}$/.test(text)) return null;
  const seconds = Number(text);
  return seconds * 1000 <= MAX_PHRASE_TIME ? seconds : null;
};

/** A name is up to four words, each starting with a letter: "node",
 *  "google chrome", "python3". Never a number, a flag or a path, so
 *  "kill 3000" and "kill -9" are read as something else. */
const readName: BlankReader<'name'> = (text) =>
  text.length <= 64 &&
  /^\p{L}[\p{L}\p{N}._+-]*(?: \p{L}[\p{L}\p{N}._+-]*){0,3}$/u.test(text)
    ? text
    : null;

const READERS: { [K in BlankName]: BlankReader<K> } = {
  port: readPort,
  time: readTime,
  clock: readClock,
  seconds: readSeconds,
  name: readName,
  host: readHost,
  hash: readHash,
  server: readServer,
  date: readDay,
};

const isBlank = (name: string): name is BlankName =>
  Object.hasOwn(READERS, name);

/** A phrase made ready to match: a pattern, and its blanks in order. */
interface Compiled {
  pattern: RegExp;
  blanks: BlankName[];
}

const compiled = new Map<string, Compiled>();

/**
 * A phrase as a pattern for the whole of what is typed: its words in any
 * case, any run of spaces between them, and an apostrophe matched however
 * it is typed or if it is left out, so "don't", "don’t" and "dont" are the
 * same. A blank matches anything; its reader decides.
 */
function compile(phrase: string): Compiled {
  const known = compiled.get(phrase);
  if (known) return known;
  const blanks: BlankName[] = [];
  const parts = phrase.split(/\{(\w+)\}/);
  const source = parts
    .map((part, at) => {
      if (at % 2 === 1) {
        if (!isBlank(part)) throw new Error(`No reader for {${part}}`);
        blanks.push(part);
        return '(.+?)';
      }
      return part
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/['’]/g, "['’]?")
        .replace(/ +/g, '\\s+');
    })
    .join('');
  const made = { pattern: new RegExp(`^${source}$`, 'iu'), blanks };
  compiled.set(phrase, made);
  return made;
}

/** What was typed as it is compared: trimmed, with runs of spaces as one. */
const tidy = (text: string) =>
  text.normalize('NFC').trim().replace(/\s+/g, ' ');

/** The blanks of one phrase, if what is typed is it. */
function matchPhrase(
  phrase: string,
  text: string,
  locale?: string,
): PhraseBlanks | null {
  const { pattern, blanks } = compile(phrase);
  const found = pattern.exec(text);
  if (!found) return null;
  const read: PhraseBlanks = {};
  for (const [at, name] of blanks.entries()) {
    const value = READERS[name](found[at + 1].trim(), locale);
    if (value === null || value === undefined) return null;
    (read as Record<BlankName, unknown>)[name] = value;
  }
  return read;
}

/** The blanks of an error pasted, if `text` holds one: every named group
 *  must be read by its blank's reader. */
function matchError(error: RegExp, text: string): PhraseBlanks | null {
  const found = new RegExp(error.source, error.flags.replace('g', '')).exec(
    text,
  );
  if (!found) return null;
  const read: PhraseBlanks = {};
  for (const [name, given] of Object.entries(found.groups ?? {})) {
    if (!isBlank(name) || given === undefined) return null;
    const value = READERS[name](given);
    if (value === null || value === undefined) return null;
    (read as Record<BlankName, unknown>)[name] = value;
  }
  return read;
}

/**
 * What was typed, read as the first card it names: a phrase typed, whole,
 * in the cards' order and each card's own; or else, for text that isn't
 * one, the first error pasted that it holds. Null for anything else.
 */
export function readPhrase(
  cards: readonly PhraseCard[],
  text: string,
  locale?: string,
): PhraseMatch | null {
  if (text.length > MAX_PASTED) return null;
  const typed = tidy(text);
  if (typed === '') return null;
  if (typed.length <= MAX_PHRASE) {
    for (const card of cards) {
      for (const phrase of card.phrases) {
        const blanks = matchPhrase(phrase, typed, locale);
        if (blanks) return { card: card.id, phrase, blanks };
      }
    }
  }
  for (const card of cards) {
    for (const error of card.errors ?? []) {
      const blanks = matchError(error, text);
      if (blanks) {
        return { card: card.id, phrase: error.source, blanks, pasted: true };
      }
    }
  }
  return null;
}

/** What a card is warmed with: a letter, as the first key typed is, and
 *  two, as the next. */
const WARM_TEXTS = ['s', 'sa'] as const;

/**
 * Makes a card's phrases and errors ready to read, so that the first text
 * read against them is read as fast as the next. A pattern is compiled the
 * first time it is used, and compiled again, to the machine's own code, the
 * second time; with every card's phrases tried for each key, the first two
 * keys typed would otherwise pay for both, for every phrase. Each pattern
 * is only tried here, as a search tries it: whatever it matches, no
 * blank's reader runs and nothing is kept but the compiled pattern.
 */
export function warmPhraseCard(card: PhraseCard): void {
  const patterns = [
    ...card.phrases.map((phrase) => compile(phrase).pattern),
    // Made as matchError makes them, so they are the ones it uses.
    ...(card.errors ?? []).map(
      (error) => new RegExp(error.source, error.flags.replace('g', '')),
    ),
  ];
  for (const pattern of patterns) {
    for (let round = 0; round < 2; round++) {
      for (const text of WARM_TEXTS) pattern.exec(text);
    }
  }
}

/** Every card a typed phrase names, so that a test can see no two claim
 *  the same words. */
export function cardsNamedBy(
  cards: readonly PhraseCard[],
  text: string,
  locale?: string,
): string[] {
  const typed = tidy(text);
  return cards
    .filter((card) =>
      card.phrases.some((phrase) => matchPhrase(phrase, typed, locale)),
    )
    .map(({ id }) => id);
}

/** The blanks a phrase has, by name, so a card's phrases can be checked
 *  to read only what there are readers for. */
export const blanksOf = (phrase: string): string[] =>
  [...phrase.matchAll(/\{(\w+)\}/g)].map((found) => found[1]);

/** Whether every blank of a phrase has a reader. */
export const readable = (phrase: string): boolean =>
  blanksOf(phrase).every(isBlank);

// ---- Rows

/** A row offered for a phrase: "phrase:<card>:<row>". A row that ends
 *  something has a row id made anew for each show, so no link, hotkey or
 *  other client can name one it wasn't handed. */
const PHRASE_ROW = /^phrase:([a-z][a-z-]{0,31}):([a-z0-9][a-z0-9-]{0,63})$/;

export const phraseItemId = (card: string, row: string) =>
  `phrase:${card}:${row}`;

/** The card and the row a phrase row's id names; null for any other id. */
export function phraseRowOf(
  itemId: unknown,
): { card: string; row: string } | null {
  if (typeof itemId !== 'string') return null;
  const found = PHRASE_ROW.exec(itemId);
  return found ? { card: found[1], row: found[2] } : null;
}

/** The rows offered for a phrase, shown in a section of their own above
 *  the results, under the card's title. */
export interface PhraseSection {
  title: string;
  items: LauncherItem[];
}
