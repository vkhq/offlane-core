// What can be done with whatever was typed, listed after the results so the
// list is never a dead end. No Electron, Node or React imports, so main, the
// launcher page and the unit tests all load it.
import type { LauncherItem } from './types';

/** Searches files for it, in the launcher itself. */
export const SEARCH_FILES_ID = 'fallback:files';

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

export const fallbackItems: LauncherItem[] = [
  item(SEARCH_FILES_ID, 'Search Files', 'File Search'),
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
