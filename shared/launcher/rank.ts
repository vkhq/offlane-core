// Orders launcher items for a query. Plain prefix and substring rules are
// enough for about 40 tools.
// No Electron, Node or React imports, since both sides load this.
import type { LauncherItem } from './types';

/** Score for each way a query can match, best first. */
const SCORE = {
  titlePrefix: 1,
  wordPrefix: 0.92,
  initials: 0.9,
  keywordPrefix: 0.85,
  titleContains: 0.7,
  keywordContains: 0.6,
} as const;

/**
 * Text as it is compared: lower case, accents stripped (so "resume" finds
 * "Résumé"), trimmed, with runs of spaces collapsed to one.
 */
export function normalize(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
}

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
export function matchScore(query: string, item: LauncherItem): number {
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

/**
 * The items that match a query, best first, at most `limit` of them. Equal
 * scores go by title, so the order never jumps around as the query grows.
 * An empty query gives none.
 */
export function rank(
  query: string,
  items: readonly LauncherItem[],
  limit = 8,
): LauncherItem[] {
  if (!normalize(query)) return [];
  return items
    .map((item) => ({ item, score: matchScore(query, item) }))
    .filter(({ score }) => score > 0)
    .sort(
      (a, b) => b.score - a.score || a.item.title.localeCompare(b.item.title),
    )
    .slice(0, limit)
    .map(({ item }) => item);
}
