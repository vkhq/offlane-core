// What can be done with whatever was typed, listed after the results so the
// list is never a dead end. No Electron, Node or React imports, so main, the
// launcher page and the unit tests all load it.
import type { LauncherItem } from './types';

/** Searches files for it, in the launcher's files view. Its id stays as it
 *  was, so where the person moved it, or hid it, still holds. */
export const SEARCH_FILES_ID = 'fallback:files';

/** What the field holds once Search in Files is chosen: the files view
 *  ("f "), with what was typed carried over. */
export const filesViewQuery = (text: string): string => `f ${text.trim()}`;

/** Those that open a link, by item id: the text goes where %s is. */
const LINKS: Record<string, string> = {
  'fallback:google': 'https://www.google.com/search?q=%s',
  'fallback:define': 'dict://%s',
  'fallback:duckduckgo': 'https://duckduckgo.com/?q=%s',
  'fallback:youtube': 'https://www.youtube.com/results?search_query=%s',
  'fallback:wikipedia': 'https://en.wikipedia.org/w/index.php?search=%s',
  'fallback:maps': 'https://maps.apple.com/?q=%s',
};

const item = (id: string, title: string, subtitle?: string): LauncherItem => ({
  id,
  source: 'fallback',
  title,
  subtitle,
  actions: ['open'],
});

/** Every row, in the order they start in: Search in Files first, as main
 *  search never lists files itself. */
export const fallbackItems: LauncherItem[] = [
  item(SEARCH_FILES_ID, 'Search in Files', 'File Search'),
  item('fallback:google', 'Search Google'),
  item('fallback:define', 'Define Word', 'Dictionary'),
  item('fallback:duckduckgo', 'Search DuckDuckGo'),
  item('fallback:youtube', 'Search YouTube'),
  item('fallback:wikipedia', 'Search Wikipedia'),
  item('fallback:maps', 'Search Maps'),
];

/** Whether an item id names one of these that opens a link. */
export const isFallbackLink = (itemId: string) => Object.hasOwn(LINKS, itemId);

/** The link one opens for what was typed; null for nothing typed. */
export function fallbackUrl(itemId: string, text: string): string | null {
  const query = text.trim();
  if (!isFallbackLink(itemId) || !query) return null;
  // Encoded whole, so nothing typed can change where the link goes.
  return LINKS[itemId].replace('%s', () => encodeURIComponent(query));
}

/** Which of these rows are listed, and in what order (Settings ›
 *  Launcher). Rows named in neither list, a script added since among them,
 *  follow those ordered, as they come. */
export interface NoMatchRows {
  /** Row ids, the first listed first. */
  order: string[];
  /** Row ids never listed. */
  hidden: string[];
}

/** As it starts: every row, in its own order. */
export const DEFAULT_NO_MATCH: NoMatchRows = { order: [], hidden: [] };

/** The most row ids either list keeps. */
export const MAX_NO_MATCH = 200;

/** A row of these as Settings lists it, to be ordered, shown or hidden. */
export interface NoMatchChoice {
  id: string;
  title: string;
  shown: boolean;
}

/** What one of these rows is named by: one of ours, or a script's (see
 *  scriptFallbackItemId in scripts.ts). */
const NO_MATCH_ID = /^fallback:(?:[a-z][a-z0-9-]{0,31}|script:[0-9a-f]{32})$/;

export const isNoMatchId = (value: unknown): value is string =>
  typeof value === 'string' && NO_MATCH_ID.test(value);

/**
 * The rows as they are listed after a search: those ordered first, in that
 * order, then the rest as given, without those hidden. An id that names no
 * row (a script since deleted) is passed over.
 */
export function arrangeFallbacks<T extends { id: string }>(
  rows: readonly T[],
  { order, hidden }: NoMatchRows,
): T[] {
  const gone = new Set(hidden);
  const placed = new Set(order);
  const byId = new Map(rows.map((row) => [row.id, row]));
  return [
    ...order.flatMap((id) => byId.get(id) ?? []),
    ...rows.filter(({ id }) => !placed.has(id)),
  ].filter(({ id }, at, all) => {
    // Each once, should an id be ordered twice.
    return !gone.has(id) && all.findIndex((row) => row.id === id) === at;
  });
}

/** Every row there is, in the order kept, each with whether it is listed:
 *  what Settings draws. */
export function noMatchChoices(
  rows: readonly Pick<LauncherItem, 'id' | 'title'>[],
  setting: NoMatchRows,
): NoMatchChoice[] {
  const gone = new Set(setting.hidden);
  return arrangeFallbacks(rows, { order: setting.order, hidden: [] }).map(
    ({ id, title }) => ({ id, title, shown: !gone.has(id) }),
  );
}

/** A list of row ids, each once; null if it isn't one. */
function readIdList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_NO_MATCH) return null;
  if (!value.every(isNoMatchId)) return null;
  return [...new Set(value)];
}

/**
 * The setting as kept on disk, made safe to use: a list that isn't one of
 * row ids is as it starts. Never throws, so a bad file can't stop the
 * launcher.
 */
export function readNoMatchRows(read: unknown): NoMatchRows {
  if (!read || typeof read !== 'object' || Array.isArray(read)) {
    return { order: [], hidden: [] };
  }
  const { order, hidden } = read as Record<string, unknown>;
  return {
    order: readIdList(order) ?? [],
    hidden: readIdList(hidden) ?? [],
  };
}

/**
 * A change to the setting, from a client, which is untrusted: either list,
 * or both, each of row ids. Throws for anything else, with nothing changed.
 */
export function checkNoMatchRows(change: unknown): Partial<NoMatchRows> {
  if (!change || typeof change !== 'object' || Array.isArray(change)) {
    throw new Error('noMatchRows is not a change to the rows');
  }
  const checked: Partial<NoMatchRows> = {};
  for (const [list, value] of Object.entries(change)) {
    if (list !== 'order' && list !== 'hidden') {
      throw new Error('Not a list of rows');
    }
    const ids = readIdList(value);
    if (!ids) throw new Error(`noMatchRows.${list} is not a list of rows`);
    checked[list] = ids;
  }
  return checked;
}
