// SPDX-License-Identifier: GPL-3.0-or-later
// What Character Finder keeps for a person: the characters used lately, the
// search words they gave to characters of their choosing, and the skin tone
// they like. Pure: whoever stores it passes it in and saves what comes
// back. No Electron, Node or React imports.
import { characterWords, type CharacterSet } from './set';
import { skinTone, type SkinTone, withoutSkinTone } from './skinTone';

/** The most characters remembered as used lately. */
export const MAX_RECENT = 40;

/** The most search words a person gives one character. */
export const MAX_OWN_KEYWORDS = 8;

/** The longest search word a person gives. */
export const MAX_KEYWORD_LENGTH = 32;

/** The most characters a person gives words to. */
export const MAX_OWN_CHARACTERS = 500;

export interface CharacterKept {
  /** Characters used, the newest first, each in the form it was used in. */
  recents: string[];
  /** The person's own search words, by character (without a skin tone). */
  own: Record<string, string[]>;
  /** The tone put on characters that take one; null for none. */
  tone: SkinTone | null;
}

export const NOTHING_KEPT: CharacterKept = { recents: [], own: {}, tone: null };

/** Why a person's words for a character were refused. */
export type KeywordRefusal =
  | 'unknown-character'
  | 'not-words'
  | 'too-many'
  | 'too-long';

/** What to tell the person for each refusal. */
export const KEYWORD_REFUSALS: Record<KeywordRefusal, string> = {
  'unknown-character': 'That character isn’t one Character Finder lists.',
  'not-words': 'Search words are letters and numbers.',
  'too-many': `A character can have up to ${MAX_OWN_KEYWORDS} search words.`,
  'too-long': `A search word can be up to ${MAX_KEYWORD_LENGTH} characters.`,
};

/**
 * Search words as a person typed them, made ready to keep: each as it is
 * compared, once. A refusal for anything that isn't a list of words, or
 * for too many, or for one too long.
 */
export function ownKeywords(
  words: unknown,
): { ok: true; words: string[] } | { ok: false; why: KeywordRefusal } {
  if (!Array.isArray(words)) return { ok: false, why: 'not-words' };
  const kept: string[] = [];
  for (const word of words) {
    if (typeof word !== 'string') return { ok: false, why: 'not-words' };
    if (word.trim().length > MAX_KEYWORD_LENGTH) {
      return { ok: false, why: 'too-long' };
    }
    const parts = characterWords(word);
    // A word of nothing but signs could never be typed to find anything.
    if (parts.length === 0) return { ok: false, why: 'not-words' };
    const whole = parts.join(' ');
    if (!kept.includes(whole)) kept.push(whole);
  }
  if (kept.length > MAX_OWN_KEYWORDS) return { ok: false, why: 'too-many' };
  return { ok: true, words: kept };
}

/**
 * What is kept after a person sets their words for a character; an empty
 * list takes them away. The words go with the character whatever its skin
 * tone. Refused for a character the set doesn't list, so nothing can be
 * kept that would never be shown, and for words that can't be kept.
 */
export function setOwnKeywords(
  kept: CharacterKept,
  set: CharacterSet,
  character: unknown,
  words: unknown,
): { ok: true; kept: CharacterKept } | { ok: false; why: KeywordRefusal } {
  if (typeof character !== 'string' || !set.byForm.has(character)) {
    return { ok: false, why: 'unknown-character' };
  }
  const checked = ownKeywords(words);
  if (!checked.ok) return checked;
  const plain = withoutSkinTone(set, character);
  const own = { ...kept.own };
  delete own[plain];
  if (checked.words.length > 0) {
    if (Object.keys(own).length >= MAX_OWN_CHARACTERS) {
      return { ok: false, why: 'too-many' };
    }
    own[plain] = checked.words;
  }
  return { ok: true, kept: { ...kept, own } };
}

/**
 * What is kept after a character is used (pasted or copied): it goes to
 * the front of those used lately, in the form it was used in, and any
 * other form of it leaves. A character the set doesn't list changes
 * nothing.
 */
export function usedCharacter(
  kept: CharacterKept,
  set: CharacterSet,
  character: unknown,
): CharacterKept {
  if (typeof character !== 'string' || !set.byForm.has(character)) return kept;
  const plain = withoutSkinTone(set, character);
  const others = kept.recents.filter(
    (one) => withoutSkinTone(set, one) !== plain,
  );
  return { ...kept, recents: [character, ...others].slice(0, MAX_RECENT) };
}

/** What is kept with those used lately forgotten. */
export function clearRecents(kept: CharacterKept): CharacterKept {
  return { ...kept, recents: [] };
}

/**
 * What was stored, as it can be trusted: read from a file a person or
 * another program may have changed, so everything that isn't a listed
 * character or a word that can be kept is dropped.
 */
export function characterKept(
  value: unknown,
  set: CharacterSet,
): CharacterKept {
  const stored = (value ?? {}) as Partial<Record<keyof CharacterKept, unknown>>;
  let kept: CharacterKept = {
    recents: [],
    own: {},
    tone: skinTone(stored.tone),
  };
  if (Array.isArray(stored.recents)) {
    // Oldest first, so the newest ends up in front as it was.
    for (const character of [...stored.recents].reverse()) {
      kept = usedCharacter(kept, set, character);
    }
  }
  if (stored.own && typeof stored.own === 'object') {
    for (const [character, words] of Object.entries(stored.own)) {
      const next = setOwnKeywords(kept, set, character, words);
      if (next.ok) kept = next.kept;
    }
  }
  return kept;
}
