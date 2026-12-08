// SPDX-License-Identifier: GPL-3.0-or-later
// Character Finder's search: what is typed, against each character's name
// and search words in English and the Mac's language, and against the
// words the person gave it. Every word typed must start a word of the
// character's; names count for more than search words. No Electron, Node
// or React imports.
import { normalize } from '../normalize';
import type { CharacterKept } from './kept';
import { type Character, characterWords, type CharacterSet } from './set';
import { withoutSkinTone, withSkinTone } from './skinTone';

/** The most characters one search gives, unless asked for another number. */
export const SEARCH_LIMIT = 120;

/** The longest search looked at: a name is never longer. */
const MAX_QUERY = 100;

/** Score for each way a typed word can match, best first. */
const SCORE = {
  /** A word the person gave the character themselves: above even a whole
   *  name, since they chose it to find this one. */
  own: 3,
  nameWord: 1,
  namePrefix: 0.9,
  keyword: 0.7,
  keywordPrefix: 0.6,
  /** Inside a word, for writing that puts no spaces between words. */
  inside: 0.4,
} as const;

/** Added when what is typed is the whole name, or starts it. */
const WHOLE_NAME = 1;
const NAME_START = 0.5;

/** Writing without spaces between words (Chinese, Japanese, Thai), where
 *  what is typed is looked for inside a name too. */
const UNSPACED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u;

/** One character found or listed. */
export interface CharacterMatch {
  /** What is shown and pasted: in the person's skin tone where it takes
   *  one. */
  character: string;
  /** The same without a tone: what its words and forms are kept by. */
  plain: string;
  name: string;
  /** Whether other skin tones can be chosen for it. */
  toned: boolean;
}

export interface CharacterSection {
  title: string;
  characters: CharacterMatch[];
}

function matchOf(
  set: CharacterSet,
  one: Character,
  kept: CharacterKept,
): CharacterMatch {
  return {
    character: withSkinTone(set, one.character, kept.tone),
    plain: one.character,
    name: one.name,
    toned: one.toned !== null,
  };
}

function wordScore(word: string, one: Character, own: readonly string[]) {
  let best = 0;
  const take = (score: number) => {
    if (score > best) best = score;
  };
  for (const mine of own) {
    if (characterWords(mine).some((part) => part.startsWith(word))) {
      take(SCORE.own);
    }
  }
  for (const part of one.nameWords) {
    if (part === word) take(SCORE.nameWord);
    else if (part.startsWith(word)) take(SCORE.namePrefix);
    else if (UNSPACED.test(word) && part.includes(word)) take(SCORE.inside);
  }
  for (const part of one.keywords) {
    if (part === word) take(SCORE.keyword);
    else if (part.startsWith(word)) take(SCORE.keywordPrefix);
    else if (UNSPACED.test(word) && part.includes(word)) take(SCORE.inside);
  }
  return best;
}

/**
 * The characters what is typed finds, best first. Those that match as well
 * as each other go by which was used most lately, then in the set's own
 * order. A character typed or pasted finds itself. An empty search finds
 * nothing: `browseCharacters` is what is shown then.
 */
export function searchCharacters(
  set: CharacterSet,
  query: string,
  kept: CharacterKept,
  limit = SEARCH_LIMIT,
): CharacterMatch[] {
  const typed = query.trim().slice(0, MAX_QUERY);
  if (!typed) return [];
  const itself = set.byForm.get(typed);
  if (itself) {
    // In the form it was typed in: someone pasting a tone wants that one.
    return [{ ...matchOf(set, itself, kept), character: typed }];
  }
  const whole = normalize(typed);
  const words = characterWords(typed);
  if (words.length === 0) return [];
  const lately = new Map<string, number>();
  for (const [at, used] of kept.recents.entries()) {
    const plain = withoutSkinTone(set, used);
    if (!lately.has(plain)) lately.set(plain, at);
  }
  const found: Array<{ one: Character; score: number }> = [];
  for (const one of set.characters) {
    const own = kept.own[one.character] ?? [];
    let score = 0;
    for (const word of words) {
      const best = wordScore(word, one, own);
      if (best === 0) {
        score = 0;
        break;
      }
      score += best;
    }
    if (score === 0) continue;
    score /= words.length;
    if (one.names.includes(whole)) score += WHOLE_NAME;
    else if (one.names.some((name) => name.startsWith(whole))) {
      score += NAME_START;
    }
    found.push({ one, score });
  }
  const never = Number.POSITIVE_INFINITY;
  found.sort(
    (a, b) =>
      b.score - a.score ||
      (lately.get(a.one.character) ?? never) -
        (lately.get(b.one.character) ?? never) ||
      a.one.at - b.one.at,
  );
  return found
    .slice(0, Math.max(0, limit))
    .map(({ one }) => matchOf(set, one, kept));
}

/** The title of the section of characters used lately. */
export const RECENTS_TITLE = 'Used Lately';

/**
 * What is shown before anything is typed: the characters used lately, each
 * in the form it was used in, then every group in order. No section is
 * empty.
 */
export function browseCharacters(
  set: CharacterSet,
  kept: CharacterKept,
): CharacterSection[] {
  const sections: CharacterSection[] = [];
  const recents = kept.recents.flatMap((used) => {
    const one = set.byForm.get(used);
    return one ? [{ ...matchOf(set, one, kept), character: used }] : [];
  });
  if (recents.length > 0) {
    sections.push({ title: RECENTS_TITLE, characters: recents });
  }
  for (const group of set.groups) {
    sections.push({
      title: group.title,
      characters: group.characters.map((one) => matchOf(set, one, kept)),
    });
  }
  return sections;
}
