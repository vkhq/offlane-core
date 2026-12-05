// Orders launcher items for a query. How well each matches (prefix rules,
// or a fuzzy match that forgives missing letters) is scaled up by how often
// and how lately it was used (frecency), and by how often this query led to
// it before (affinity).
// No Electron, Node or React imports, since both sides load this.
import fuzzysort from 'fuzzysort';

import {
  affinityKeys,
  AFFINITY_HALF_LIFE,
  type FrecencyTable,
  FRECENCY_HALF_LIFE,
  valueAt,
} from './frecency';
import { normalize } from './normalize';
import type { LauncherItem, ScoredItem, Source } from './types';

export { normalize };

/** Score for each way a query can match, best first. */
const SCORE = {
  titlePrefix: 1,
  wordPrefix: 0.92,
  initials: 0.9,
  keywordPrefix: 0.85,
  titleContains: 0.7,
  keywordContains: 0.6,
  /** A word of its description starts with what is typed: below every
   *  match of its name or its words, so it only adds what they miss. */
  descriptionWord: 0.4,
} as const;

/** The shortest query a description is searched for: shorter ones ("a",
 *  "to", "the") start a word in nearly every sentence. */
const DESCRIPTION_MIN = 4;

/** Words of a sentence that say nothing of what a tool does: typed, they
 *  aren't looked for in descriptions. */
const DESCRIPTION_SKIPS = new Set([
  'from',
  'into',
  'that',
  'them',
  'then',
  'this',
  'what',
  'when',
  'with',
  'your',
]);

/** Matches weaker than this are dropped: below it, fuzzy matches are noise.
 *  Near misses above it trail the list, after what matches well. */
export const MIN_MATCH = 0.25;

/** A keyword match counts a little less than the same title match. */
const KEYWORD_WEIGHT = 0.85;

/** How much frecency (α) and affinity (β) scale up a match. */
const FRECENCY_WEIGHT = 0.35;
const AFFINITY_WEIGHT = 0.6;

/** A small lift by kind of item, and the order kinds tie-break in. Less than
 *  the step from a name that starts with the query to one with a later word
 *  that does, so an app that starts with it isn't put below that. */
const PRIOR: Record<Source, number> = {
  tool: 0.05,
  command: 0.03,
  app: 0,
  file: 0,
  output: 0,
  setting: 0,
  fallback: 0,
  context: 0,
  calc: 0,
  quicklink: 0.03,
  library: 0,
  timer: 0,
  'new-timer': 0,
  clip: 0,
  snippet: 0,
  script: 0.03,
  held: 0,
  run: 0,
  hint: 0,
};
const SOURCE_ORDER: Record<Source, number> = {
  tool: 0,
  command: 1,
  app: 2,
  file: 3,
  output: 4,
  setting: 5,
  fallback: 6,
  context: 7,
  calc: 8,
  quicklink: 9,
  library: 10,
  timer: 10,
  'new-timer': 10,
  clip: 11,
  snippet: 12,
  script: 1,
  held: 0,
  run: 0,
  hint: 13,
};

/** The order of scored items: by score, then kind, then title, so the
 *  order never jumps around as the query grows. Also merges items scored
 *  apart (apps in main, tools in the page) into one list. */
export const byScore = (a: ScoredItem, b: ScoredItem) =>
  b.score - a.score ||
  SOURCE_ORDER[a.item.source] - SOURCE_ORDER[b.item.source] ||
  a.item.title.localeCompare(b.item.title);

/** Search results as they are listed: the apps first, then everything
 *  else, each kind kept in the order given (best first). */
export const appsFirst = <T extends { source: Source }>(
  items: readonly T[],
): T[] => [
  ...items.filter(({ source }) => source === 'app'),
  ...items.filter(({ source }) => source !== 'app'),
];

/** Affinity counts fully once a prefix has led somewhere this many times. */
const AFFINITY_CONFIDENT = 3;

/** What the launcher has learnt from use, for ranking (launcher.json). */
export interface RankContext {
  frecency: FrecencyTable;
  affinity: Record<string, FrecencyTable>;
  /** The short names the person gave items, by id. */
  aliases?: Readonly<Record<string, string>>;
  /** The time to decay scores to: now. */
  now: number;
}

/** What an item scores above all others for its alias, typed whole. */
const ALIAS_BONUS = 10;

/** The words of normalised text: runs of letters and digits. */
function words(text: string): string[] {
  return text.match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** Whether a word of `text` (not only the first) starts `query`, which may
 *  run on into the following words ("to gif" in "video to gif"). */
function wordStartsWith(text: string, query: string): boolean {
  for (const match of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    if (text.startsWith(query, match.index)) return true;
  }
  return false;
}

/**
 * How well an item matches a query, from 0 (not at all) to 1 (its title
 * starts with it): the best of the rules in SCORE.
 */
export function matchScore(query: string, item: Matchable): number {
  const q = normalize(query);
  if (!q) return 0;
  const title = normalize(item.title);
  const keywords = (item.keywords ?? []).map(normalize);

  if (title.startsWith(q)) return SCORE.titlePrefix;
  if (wordStartsWith(title, q)) return SCORE.wordPrefix;
  // "cv" → Convert Video, "vtg" → Video to GIF. Spaces in the query are
  // ignored here, and one letter is left to the prefix rules above.
  const compact = q.replace(/ /g, '');
  const initials = words(title)
    .map((word) => word[0])
    .join('');
  if (compact.length >= 2 && initials.startsWith(compact)) {
    return SCORE.initials;
  }
  if (keywords.some((keyword) => keyword.startsWith(q))) {
    return SCORE.keywordPrefix;
  }
  if (title.includes(q)) return SCORE.titleContains;
  if (keywords.some((keyword) => keyword.includes(q))) {
    return SCORE.keywordContains;
  }
  return 0;
}

/** A fuzzy match of the query in `text`, from 0 to 1: forgives letters
 *  left out ("trnscribe" still finds Transcribe). */
function fuzzy(query: string, text: string): number {
  return fuzzysort.single(query, text)?.score ?? 0;
}

/** What is matched of something: its name, the words it goes by, and a
 *  sentence of what it does (tools only: an app or a file has none, which
 *  keeps searching them fast). */
export type Matchable = Pick<
  LauncherItem,
  'title' | 'keywords' | 'description'
>;

/**
 * How well an item matches a query, from 0 to 1: the better of the prefix
 * rules (matchScore) and a fuzzy match of its title, or of a keyword (which
 * counts a little less); failing those, a word of its description that
 * starts with the query. The one matcher for every search: the launcher's,
 * its ⌘K panel's, Quick Search's, Home's and What's Next?'s.
 */
export function matchQuality(query: string, item: Matchable): number {
  const q = normalize(query);
  if (!q) return 0;
  const keywordFuzzy = (item.keywords ?? []).map(
    (keyword) => fuzzy(q, normalize(keyword)) * KEYWORD_WEIGHT,
  );
  const best = Math.max(
    matchScore(q, item),
    fuzzy(q, normalize(item.title)),
    ...keywordFuzzy,
  );
  if (best >= SCORE.descriptionWord || !item.description) return best;
  return q.length >= DESCRIPTION_MIN &&
    !DESCRIPTION_SKIPS.has(q) &&
    wordStartsWith(normalize(item.description), q)
    ? SCORE.descriptionWord
    : best;
}

/** Something named, as the main window lists tools and pages, to match. */
export const named = ({
  name,
  keywords,
  description,
}: {
  name: string;
  keywords?: string[];
  description?: string;
}): Matchable => ({ title: name, keywords, description });

/** Whether something matches a query well enough to be listed. */
export const matches = (query: string, item: Matchable) =>
  matchQuality(query, item) >= MIN_MATCH;

/** Frecency F, 0 to 1: the item's decayed use, on a log scale against the
 *  most-used item's, so the busiest item scores 1. */
function frecencyOf(id: string, context: RankContext, fMax: number): number {
  const entry = context.frecency[id];
  if (!entry || fMax <= 0) return 0;
  const f = valueAt(entry, context.now, FRECENCY_HALF_LIFE);
  return Math.log1p(f) / Math.log1p(fMax);
}

/**
 * Affinity A, 0 to 1: of the picks made after typing this query's start
 * (its 1–4-character prefixes), the share that went to this item; damped
 * until a prefix has led somewhere 3 times. The best prefix counts.
 */
function affinityOf(id: string, query: string, context: RankContext): number {
  let best = 0;
  for (const key of affinityKeys(query)) {
    const table = context.affinity[key];
    if (!table?.[id]) continue;
    const values = Object.values(table).map((entry) =>
      valueAt(entry, context.now, AFFINITY_HALF_LIFE),
    );
    const total = values.reduce((sum, value) => sum + value, 0);
    if (total <= 0) continue;
    const share = valueAt(table[id], context.now, AFFINITY_HALF_LIFE) / total;
    best = Math.max(best, share * Math.min(1, total / AFFINITY_CONFIDENT));
  }
  return best;
}

/**
 * The items that match a query, best first, at most `limit` of them.
 *
 * Each item scores S = M · (1 + 0.35·F + 0.6·A) + prior: its match M,
 * scaled up by frecency F and affinity A, plus +0.05 for tools and +0.03
 * for commands. Learning scales a match rather than adding to it, so a
 * well-used item can't outrank a much better match. Items matching under
 * 0.25 are dropped. Equal scores go by kind, then title, so the order never
 * jumps around as the query grows. An empty query gives none: see
 * suggest().
 */
export function rank(
  query: string,
  items: readonly LauncherItem[],
  context?: RankContext,
  limit = 8,
): LauncherItem[] {
  return rankScored(query, items, context, limit).map(({ item }) => item);
}

/** Whether what is typed is an alias, and nothing more. */
export const isAlias = (query: string, alias: string | undefined) =>
  alias !== undefined && normalize(query) === normalize(alias);

/** rank(), with each item's score. */
export function rankScored(
  query: string,
  items: readonly LauncherItem[],
  context?: RankContext,
  limit = 8,
): ScoredItem[] {
  if (!normalize(query)) return [];
  const fMax = context
    ? Math.max(
        0,
        ...Object.values(context.frecency).map((entry) =>
          valueAt(entry, context.now, FRECENCY_HALF_LIFE),
        ),
      )
    : 0;
  return items
    .map((item) => {
      const named = isAlias(query, context?.aliases?.[item.id]);
      const match = named ? 1 : matchQuality(query, item);
      const learnt = context
        ? FRECENCY_WEIGHT * frecencyOf(item.id, context, fMax) +
          AFFINITY_WEIGHT * affinityOf(item.id, query, context)
        : 0;
      const score =
        match * (1 + learnt) + PRIOR[item.source] + (named ? ALIAS_BONUS : 0);
      return { item, match, score };
    })
    .filter(({ match }) => match >= MIN_MATCH)
    .map(({ item, score }) => ({ item, score }))
    .sort(byScore)
    .slice(0, limit);
}

/**
 * What to suggest before anything is typed: the items used most, by their
 * frecency now, at most `limit` of them. Items never used (or whose use has
 * faded to nothing) aren't suggested, nor are ids no longer in `items` (a
 * tool turned off, say). Equal values go by title. Empty when nothing has
 * been used yet: the page then shows its defaults.
 */
export function suggest(
  items: readonly LauncherItem[],
  frecency: FrecencyTable,
  now: number,
  limit = 8,
): LauncherItem[] {
  return suggestScored(items, frecency, now, limit).map(({ item }) => item);
}

/**
 * suggest(), with each item's score: its frecency now, plus what `baseline`
 * gives it. That is how an app not yet used in the launcher is suggested,
 * by how much macOS says it's used.
 */
export function suggestScored(
  items: readonly LauncherItem[],
  frecency: FrecencyTable,
  now: number,
  limit = 8,
  baseline: (item: LauncherItem) => number = () => 0,
): ScoredItem[] {
  return items
    .map((item) => {
      const entry = frecency[item.id];
      return {
        item,
        score:
          (entry ? valueAt(entry, now, FRECENCY_HALF_LIFE) : 0) +
          baseline(item),
      };
    })
    .filter(({ score }) => score > 0)
    .sort(
      (a, b) => b.score - a.score || a.item.title.localeCompare(b.item.title),
    )
    .slice(0, limit);
}
