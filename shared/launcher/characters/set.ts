// SPDX-License-Identifier: GPL-3.0-or-later
// The characters the launcher finds by name: every emoji, and the symbols
// Unicode's CLDR names (arrows, maths, currency, punctuation), read from the
// files scripts/build-characters.mjs writes. English is always among the
// names; the Mac's own language is put beside it when there is a file for
// it. No Electron, Node or React imports, so the core, the launcher page and
// the unit tests load it.
import { normalize } from '../normalize';
import base from './data/base.json';
import english from './data/en.json';

/** What data/base.json holds: the characters by group, in the order they
 *  are shown, and the light-skin-tone form of each that takes a tone. */
export interface CharacterBase {
  groups: Array<{ title: string; emoji: boolean; characters: string[] }>;
  toned: Record<string, string>;
}

/** What one language's file holds: a line for each character of the base,
 *  in its order, as "name|word|word". An empty line leaves the character
 *  to the files before it. */
export interface CharacterNames {
  language: string;
  parent: string | null;
  lines: string[];
}

export interface Character {
  /** The character itself, as it is pasted. */
  character: string;
  /** Its name in the last language given that has one. */
  name: string;
  /** Which of the set's groups it is in. */
  group: number;
  /** Its place in the whole set: the order ties are settled by. */
  at: number;
  /** Its light-skin-tone form, when Unicode gives it skin tones. */
  toned: string | null;
  /** The words of its names, in every language given, as compared. */
  nameWords: string[];
  /** Its whole names, as compared. */
  names: string[];
  /** Its other search words, as compared. */
  keywords: string[];
}

export interface CharacterGroup {
  title: string;
  /** Whether these are emoji, rather than plain symbols. */
  emoji: boolean;
  characters: Character[];
}

export interface CharacterSet {
  groups: CharacterGroup[];
  characters: Character[];
  /** Each character by itself, and by each of its skin-tone forms. */
  byForm: Map<string, Character>;
}

/** The skin tones Unicode has, lightest first, by the modifier each is. */
export const TONE_MODIFIERS = [
  '\u{1F3FB}',
  '\u{1F3FC}',
  '\u{1F3FD}',
  '\u{1F3FE}',
  '\u{1F3FF}',
] as const;

/** Text as its words are compared: "Thumbs Up!" → ["thumbs", "up"]. A plus
 *  is kept, so "+1" stays a word. */
export function characterWords(text: string): string[] {
  return normalize(text)
    .split(/[^\p{L}\p{N}+]+/u)
    .filter(Boolean);
}

function isNames(value: unknown, count: number): value is CharacterNames {
  const lines = (value as CharacterNames | null)?.lines;
  return (
    Array.isArray(lines) &&
    lines.length === count &&
    lines.every((line) => typeof line === 'string')
  );
}

/**
 * The set of characters, named by each file given: English first, then the
 * Mac's language, a regional file after its parent. A file that isn't for
 * this base (it has another number of lines) is left out rather than
 * naming every character wrongly.
 */
export function characterSet(
  from: CharacterBase,
  names: readonly unknown[],
): CharacterSet {
  const count = from.groups.reduce(
    (sum, group) => sum + group.characters.length,
    0,
  );
  const files = names.filter((file) => isNames(file, count));
  const set: CharacterSet = { groups: [], characters: [], byForm: new Map() };
  for (const [groupAt, group] of from.groups.entries()) {
    const characters: Character[] = [];
    for (const character of group.characters) {
      const at = set.characters.length;
      const one: Character = {
        character,
        name: '',
        group: groupAt,
        at,
        toned: from.toned[character] ?? null,
        nameWords: [],
        names: [],
        keywords: [],
      };
      for (const file of files) {
        const [name, ...keywords] = file.lines[at].split('|');
        if (!name) continue;
        one.name = name;
        one.names.push(normalize(name));
        one.nameWords.push(...characterWords(name));
        for (const keyword of keywords) {
          one.keywords.push(...characterWords(keyword));
        }
      }
      one.nameWords = [...new Set(one.nameWords)];
      one.keywords = [...new Set(one.keywords)].filter(
        (word) => !one.nameWords.includes(word),
      );
      characters.push(one);
      set.characters.push(one);
      set.byForm.set(character, one);
      if (one.toned) {
        for (const tone of TONE_MODIFIERS) {
          set.byForm.set(one.toned.replaceAll(TONE_MODIFIERS[0], tone), one);
        }
      }
    }
    set.groups.push({ title: group.title, emoji: group.emoji, characters });
  }
  return set;
}

/** The base every language's file is written for. */
export const CHARACTER_BASE: CharacterBase = base;

/** English names, which every set starts with. */
export const ENGLISH_NAMES: CharacterNames = english;

let inEnglish: CharacterSet | null = null;

/** The set named in English alone, built once. */
export function englishCharacters(): CharacterSet {
  inEnglish ??= characterSet(CHARACTER_BASE, [ENGLISH_NAMES]);
  return inEnglish;
}
