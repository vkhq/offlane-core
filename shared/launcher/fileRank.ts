// SPDX-License-Identifier: GPL-3.0-or-later
// How the files view ranks what Offlane's own file index found: an exact
// name first, then a name that starts with what was typed, then one with a
// word that does, then one with the words anywhere, and last one whose
// folders hold a word. Ties go to the file opened most through Offlane,
// then to the one changed last. The index hands over its candidates, at
// most CANDIDATE_CAP of them, and this puts them in order: no full-text
// score is asked of the database, as word frequency means little for a
// file's name. No Electron, Node or React imports, so main, the app's pages
// and the unit tests all load it.

/** The most candidates read from the index for one search. Past that, the
 *  view says there were more, and asks for more words. */
export const CANDIDATE_CAP = 5000;

/** The shortest word the index's search finds inside a name: it is made of
 *  runs of three characters. Shorter words only narrow what was found. */
export const MIN_TRIGRAM_WORD = 3;

/** The most words of a search used. */
const MAX_WORDS = 8;

/** One file or folder the index found, as ranking needs it. */
export interface FileCandidate {
  path: string;
  /** Its name, as it is on disk. */
  name: string;
  /** Its name folded (foldName). */
  key: string;
  /** The folder it is in, as a whole path. */
  dir: string;
  folder: boolean;
  /** When it last changed (ms); null if that couldn't be read. */
  mtime: number | null;
}

/**
 * A name as the index keeps and compares it: lower case, with accents taken
 * off, composed. "Résumé.PDF" is kept as "resume.pdf", so that "resume"
 * finds it, as does a name macOS hands over decomposed.
 */
export function foldName(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .normalize('NFC');
}

/** What was typed, folded and cut into words: at most MAX_WORDS. */
export function queryWords(text: string): string[] {
  return foldName(text).split(/\s+/u).filter(Boolean).slice(0, MAX_WORDS);
}

/** The words long enough for the index's search inside a name. */
export const longWords = (words: readonly string[]): string[] =>
  words.filter((word) => [...word].length >= MIN_TRIGRAM_WORD);

/** An FTS5 query that every word matches, each quoted, so that nothing
 *  typed is taken for FTS5's own syntax. Null with no word to give it. */
export function ftsQuery(words: readonly string[]): string | null {
  if (words.length === 0) return null;
  return words.map((word) => `"${word.replaceAll('"', '""')}"`).join(' AND ');
}

/** How well a candidate matches, best first. */
export const TIER = {
  /** The name is what was typed, with or without its extension. */
  exact: 5,
  /** The name starts with what was typed. */
  starts: 4,
  /** Each word typed starts a word of the name. */
  wordStarts: 3,
  /** Each word typed is somewhere in the name. */
  anywhere: 2,
  /** Some word is in the name, and each other in the name or in the
   *  folders above it. */
  folders: 1,
  /** Some word is in neither. */
  none: 0,
} as const;

/** Whether `word` starts a word of `text`: at its start, or after a
 *  character that is neither a letter nor a digit. */
function startsAWord(text: string, word: string): boolean {
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1)) {
    if (at === 0 || !/[\p{L}\p{N}]/u.test(text[at - 1] ?? '')) return true;
  }
  return false;
}

/** A name without its extension, if it has one. */
const stem = (key: string) => {
  const dot = key.lastIndexOf('.');
  return dot > 0 ? key.slice(0, dot) : key;
};

/**
 * How well a file's folded name (`key`) and folder (`dir`, folded, only the
 * part a person chose to look in) match what was typed (`phrase`, folded,
 * and its `words`).
 */
export function tierOf(
  phrase: string,
  words: readonly string[],
  key: string,
  dir: string,
): number {
  if (words.length === 0) return TIER.none;
  if (key === phrase || stem(key) === phrase) return TIER.exact;
  if (key.startsWith(phrase)) return TIER.starts;
  if (words.every((word) => startsAWord(key, word))) return TIER.wordStarts;
  if (words.every((word) => key.includes(word))) return TIER.anywhere;
  if (
    words.some((word) => key.includes(word)) &&
    words.every((word) => key.includes(word) || dir.includes(word))
  ) {
    return TIER.folders;
  }
  return TIER.none;
}

export interface RankOptions {
  /** How much Offlane opened a file lately, by its path; 0 for none. */
  opened?: (filePath: string) => number;
  /** The start of every path that isn't searched for words: the home
   *  folder, whose own name would otherwise match a word in every file. */
  base?: string;
  /** The most given back. */
  limit?: number;
}

/** What is left of a folder's path below `base`, folded. */
function dirBelow(dir: string, base: string | undefined): string {
  if (base && (dir === base || dir.startsWith(`${base}/`))) {
    return foldName(dir.slice(base.length));
  }
  return foldName(dir);
}

/**
 * The candidates that match what was typed, best first, each once. One
 * that no word matches in its name, or some word matches neither in its
 * name nor in its folders, is left out: the index's own search may find
 * more than every word asks, as a word of fewer than three characters only
 * narrows here.
 */
export function rankFiles<File extends FileCandidate>(
  text: string,
  candidates: readonly File[],
  options: RankOptions = {},
): File[] {
  const steps = rankFilesSteps(text, candidates, options);
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** How many candidates rankFilesSteps looks at between two of its stops. */
export const FILE_RANK_STEP = 256;

/**
 * rankFiles() in steps: it stops (yields) after each FILE_RANK_STEP
 * candidates, so a search no longer wanted can be left part way. Run to
 * its end, it gives what rankFiles() gives.
 */
export function* rankFilesSteps<File extends FileCandidate>(
  text: string,
  candidates: readonly File[],
  options: RankOptions = {},
): Generator<void, File[], void> {
  const words = queryWords(text);
  const phrase = words.join(' ');
  const seen = new Set<string>();
  const scored: { file: File; tier: number; opened: number }[] = [];
  for (let i = 0; i < candidates.length; i++) {
    if (i > 0 && i % FILE_RANK_STEP === 0) yield;
    const file = candidates[i];
    if (seen.has(file.path)) continue;
    seen.add(file.path);
    const tier = tierOf(
      phrase,
      words,
      file.key,
      dirBelow(file.dir, options.base),
    );
    if (tier === TIER.none) continue;
    scored.push({ file, tier, opened: options.opened?.(file.path) ?? 0 });
  }
  scored.sort(
    (a, b) =>
      b.tier - a.tier ||
      b.opened - a.opened ||
      (b.file.mtime ?? -Infinity) - (a.file.mtime ?? -Infinity) ||
      a.file.name.length - b.file.name.length ||
      (a.file.path < b.file.path ? -1 : a.file.path > b.file.path ? 1 : 0),
  );
  const ranked = scored.map(({ file }) => file);
  return options.limit === undefined ? ranked : ranked.slice(0, options.limit);
}

/** The newest first, each once: what the files view lists before anything
 *  is typed. One whose date isn't known goes last. */
export function newestFiles<File extends FileCandidate>(
  candidates: readonly File[],
  limit: number,
): File[] {
  const seen = new Set<string>();
  const unique = candidates.filter((file) => {
    if (seen.has(file.path)) return false;
    seen.add(file.path);
    return true;
  });
  return unique
    .sort(
      (a, b) =>
        (b.mtime ?? -Infinity) - (a.mtime ?? -Infinity) ||
        (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    )
    .slice(0, limit);
}
