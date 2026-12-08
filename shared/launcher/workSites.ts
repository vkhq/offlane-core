// SPDX-License-Identifier: GPL-3.0-or-later
// Work Sessions' sites: which web page a session keeps away, the page shown
// in its place, and the script that puts it there. Pure: the browser is
// asked, and the script run, elsewhere. No Electron, Node or React imports,
// so every face and the unit tests load it.
import { browserFor } from './browserTab';
import {
  currentBreak,
  endsAt,
  type RunningSession,
  type WorkList,
  writeKept,
} from './workSessions';

/** How often the tab in front is looked at while a session keeps sites
 *  away. */
export const SITE_CHECK_MS = 1000;

/** A host as it is compared: lower case, without a closing dot or "www.". */
const hostOf = (host: string) =>
  host
    .toLowerCase()
    .replace(/\.$/, '')
    .replace(/^www\./, '');

/** A path as it is compared: encoded as a browser shows it, in lower case,
 *  without a closing slash. */
function pathOf(path: string): string {
  let encoded = path;
  try {
    encoded = new URL(path, 'http://site.invalid').pathname;
  } catch {
    // Kept as given: it then matches only a path written the same.
  }
  return encoded.toLowerCase().replace(/\/+$/, '');
}

/** A web page's address, parsed; null for any other page (the browser's
 *  own, a file, the page a session shows in place of one). */
function webPage(url: string): URL | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/**
 * Whether a site, in the form a list keeps it (see readSite), takes in a
 * web page. "example.com" is that site and every site under it, such as
 * "news.example.com"; "*.example.com" is only those under it. A path, as in
 * "example.com/news", takes in that page and those below it, never
 * "/newsletter". "www." is the same as none on either side.
 */
export function siteMatches(site: string, url: string): boolean {
  const page = webPage(url);
  if (!page) return false;
  const slash = site.indexOf('/');
  let host = slash === -1 ? site : site.slice(0, slash);
  const path = slash === -1 ? '' : pathOf(site.slice(slash));
  const wild = host.startsWith('*.');
  host = hostOf(wild ? host.slice(2) : host);
  if (!host) return false;
  const shown = hostOf(page.hostname);
  const under = shown.endsWith(`.${host}`);
  if (!(wild ? under : under || shown === host)) return false;
  if (!path) return true;
  const at = pathOf(page.pathname);
  return at === path || at.startsWith(`${path}/`);
}

/** Whether a list looks at sites at all: it names one. An **allow only
 *  these** list with none is about apps, so it leaves every site alone. */
export const keepsSites = (list: Pick<WorkList, 'sites'> | null): boolean =>
  list !== null && list.sites.length > 0;

/**
 * Whether a list keeps a page away: one of its sites with **block these**,
 * or none of them with **allow only these**. Only web pages are kept away;
 * never the browser's own pages, files, or the page shown in place of one.
 */
export function listBlocksPage(
  list: Pick<WorkList, 'mode' | 'sites'> | null,
  url: string,
): boolean {
  if (!list || !keepsSites(list) || !webPage(url)) return false;
  const listed = list.sites.some((site) => siteMatches(site, url));
  return list.mode === 'block' ? listed : !listed;
}

/** Whether sites are kept away now: the session is under way, its list
 *  names sites, and it isn't on a break. */
export function sessionKeepsSites(
  session: RunningSession | null,
  now: number,
): session is RunningSession {
  if (!session || !keepsSites(session.list)) return false;
  if (now < session.startedAt || now >= endsAt(session)) return false;
  return currentBreak(session, now) === null;
}

/** Whether a page is kept away now. */
export const sessionBlocksPage = (
  session: RunningSession | null,
  url: string,
  now: number,
): boolean =>
  sessionKeepsSites(session, now) && listBlocksPage(session.list, url);

/** The address a browser's tab script answered, as the browser gave it:
 *  the part before the NUL (see browserTab.ts). Empty with no page open. */
export function addressOf(output: string): string {
  const nul = output.indexOf('\0');
  return (nul === -1 ? output : output.slice(0, nul)).trim();
}

const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (mark) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        mark
      ]!,
  );

/** What the page shown in place of a site says. */
export interface KeptAwayPage {
  goal: string;
  /** The site's host, as the person would know it. */
  site: string;
  /** When the session ends (ms since 1970), for the time left. */
  endsAt: number;
  now: number;
}

/**
 * The page shown in place of a site kept away: the session's goal and the
 * time left, made into a `data:` address, so no file is left behind and no
 * server is asked. It counts down by itself. The person's goal is escaped
 * before it goes in, so nothing in it is read as markup.
 */
export function keptAwayPage({ goal, site, endsAt, now }: KeptAwayPage) {
  const kept = writeKept(Math.max(0, endsAt - now));
  const left = kept.charAt(0).toUpperCase() + kept.slice(1);
  const end = Number.isSafeInteger(endsAt) ? endsAt : 0;
  const html = `<!doctype html>
<html lang="en-GB">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Work Session</title>
<style>
:root { color-scheme: light dark; --bg: #f5f5f7; --fg: #1d1d1f; --muted: #6e6e73; }
@media (prefers-color-scheme: dark) { :root { --bg: #1d1d1f; --fg: #f5f5f7; --muted: #a1a1a6; } }
body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: var(--bg); color: var(--fg); font: 17px/1.5 -apple-system, system-ui, sans-serif; }
main { max-width: 34em; padding: 2em; text-align: center; }
h1 { font-size: 28px; margin: 0 0 0.5em; }
.goal { font-size: 21px; margin: 0 0 1em; overflow-wrap: anywhere; }
.muted { color: var(--muted); margin: 0.25em 0; }
</style>
<main>
<h1>Back to Work</h1>
<p class="goal">${escapeHtml(goal)}</p>
<p id="left">${escapeHtml(left)} left</p>
<p class="muted">${escapeHtml(site)} is kept away until the work session ends.</p>
</main>
<script>
const end = ${end};
const shown = document.getElementById('left');
function show() {
  const minutes = Math.floor((end - Date.now()) / 60000);
  if (minutes < 1) { shown.textContent = 'Under a minute left'; return; }
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  shown.textContent = [hours && hours + ' h', rest && rest + ' min'].filter(Boolean).join(' ') + ' left';
}
show();
setInterval(show, 15000);
</script>
</html>
`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
}

// The address read before, and the page to show: both arguments, never
// written into the script. The tab is replaced only if it still shows that
// address, compared with case, so a tab the person moved to meanwhile is
// left alone.
const SAFARI = (id: string) => `on run argv
  set expected to item 1 of argv
  set page to item 2 of argv
  tell application id "${id}"
    if (count of documents) is 0 then return "moved"
    set shown to URL of front document
    if shown is missing value then return "moved"
    considering case
      if shown is not expected then return "moved"
    end considering
    set URL of front document to page
  end tell
  return "replaced"
end run`;

const CHROMIUM = (id: string) => `on run argv
  set expected to item 1 of argv
  set page to item 2 of argv
  tell application id "${id}"
    if (count of windows) is 0 then return "moved"
    set front_tab to active tab of front window
    set shown to URL of front_tab
    if shown is missing value then return "moved"
    considering case
      if shown is not expected then return "moved"
    end considering
    set URL of front_tab to page
  end tell
  return "replaced"
end run`;

/** What the script answers when it put the page in the tab's place. */
export const REPLACED = 'replaced';

/** The script that shows a page in place of a browser's tab in front, by
 *  the browser's bundle id; null for an app that isn't a browser that can
 *  be asked. Made only from the table in browserTab.ts. */
export function replaceScript(bundleId: string | null | undefined) {
  const browser = browserFor(bundleId);
  if (!browser) return null;
  return {
    name: browser.name,
    script:
      browser.family === 'safari'
        ? SAFARI(bundleId as string)
        : CHROMIUM(bundleId as string),
  };
}

/** What a browser add-on is told, to keep sites away itself: null while
 *  none are. */
export interface SiteRules {
  session: string;
  goal: string;
  mode: WorkList['mode'];
  sites: string[];
  endsAt: number;
}

/** The rules for an add-on now; null while no site is kept away. */
export function siteRules(
  session: RunningSession | null,
  now: number,
): SiteRules | null {
  if (!sessionKeepsSites(session, now)) return null;
  const list = session.list!;
  return {
    session: session.id,
    goal: session.goal,
    mode: list.mode,
    sites: [...list.sites],
    endsAt: endsAt(session),
  };
}

/** What is said when macOS won't let Offlane ask a browser for its tab. */
export const sitesRefused = (browser: string) => ({
  title: 'Work Session',
  body: `Allow Offlane to control ${browser} in System Settings › Privacy & Security › Automation to keep sites away.`,
});
