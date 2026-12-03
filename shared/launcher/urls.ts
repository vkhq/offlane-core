// Web links copied to the clipboard, and the launcher row that offers one.
// No Electron, Node or React imports, so main, the launcher page and the
// unit tests all load it.
import { normalize } from './normalize';
import type { LauncherItem } from './types';

/** Links longer than this aren't offered. */
const MAX_LINK = 2048;

/** The link, if `text` is just one http(s) URL (spaces around it aside),
 *  else null: text with a link somewhere in it isn't one. */
export function asWebLink(text: string): string | null {
  // Before trimming, so a huge copied text costs nothing.
  if (text.length > MAX_LINK * 2) return null;
  const link = text.trim();
  if (!link || link.length >= MAX_LINK || /\s/.test(link)) return null;
  try {
    const url = new URL(link);
    return /^https?:$/.test(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

/** A link's site, as a row names it: "www.youtube.com" is youtube.com. */
export const hostOf = (link: string) =>
  new URL(link).hostname.replace(/^www\./, '');

/** The row that offers the copied link. There is only ever one. */
export const COPIED_LINK_ID = 'context:copied-link';

/** The copied link's row. The link itself stays in main. */
export const copiedLinkItem = (host: string): LauncherItem => ({
  id: COPIED_LINK_ID,
  source: 'context',
  title: `Download Video from ${host}`,
  actions: ['open'],
});

/** Whether the copied link's row belongs at the top for this query: nothing
 *  typed, "dl", or the start of its name ("down", "download video"). */
export function offersLink(query: string, item: LauncherItem): boolean {
  const q = normalize(query);
  if (!q || q === 'dl') return true;
  return q.length >= 2 && normalize(item.title).startsWith(q);
}
