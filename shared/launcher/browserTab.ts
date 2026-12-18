// SPDX-License-Identifier: GPL-3.0-or-later
// The tab in front in a browser: which browsers can be asked, the script
// that asks each, and what its answer means. Pure: the script is run, and
// the app in front found, elsewhere. No Electron, Node or React imports, so
// main, the launcher page and the unit tests all load it.

/** The page a browser shows in its front window. */
export interface BrowserTab {
  url: string;
  /** The page's own title; empty if it has none. */
  title: string;
  /** Where a web page is from, without "www."; empty for any other page. */
  domain: string;
}

/** The parts of a tab a template can ask for. */
export const TAB_PARTS = ['url', 'title', 'domain'] as const;
export type TabPart = (typeof TAB_PARTS)[number];

export const isTabPart = (part: unknown): part is TabPart =>
  TAB_PARTS.includes(part as TabPart);

/** How a browser is asked: each family has its own words for a tab. */
export type Family = 'safari' | 'chromium';

interface Browser {
  name: string;
  family: Family;
}

/** The browsers that can be asked, by bundle id. Others are left out on
 *  purpose: their scripting differs, or they have none. */
const BROWSERS: Readonly<Record<string, Browser>> = {
  'com.apple.Safari': { name: 'Safari', family: 'safari' },
  'com.apple.SafariTechnologyPreview': {
    name: 'Safari Technology Preview',
    family: 'safari',
  },
  'com.google.Chrome': { name: 'Google Chrome', family: 'chromium' },
  'com.google.Chrome.beta': { name: 'Google Chrome Beta', family: 'chromium' },
  'com.google.Chrome.dev': { name: 'Google Chrome Dev', family: 'chromium' },
  'com.google.Chrome.canary': {
    name: 'Google Chrome Canary',
    family: 'chromium',
  },
  'org.chromium.Chromium': { name: 'Chromium', family: 'chromium' },
  'com.microsoft.edgemac': { name: 'Microsoft Edge', family: 'chromium' },
  'com.microsoft.edgemac.Beta': {
    name: 'Microsoft Edge Beta',
    family: 'chromium',
  },
  'com.microsoft.edgemac.Dev': {
    name: 'Microsoft Edge Dev',
    family: 'chromium',
  },
  'com.microsoft.edgemac.Canary': {
    name: 'Microsoft Edge Canary',
    family: 'chromium',
  },
  'com.brave.Browser': { name: 'Brave Browser', family: 'chromium' },
  'com.brave.Browser.beta': { name: 'Brave Browser Beta', family: 'chromium' },
  'com.brave.Browser.nightly': {
    name: 'Brave Browser Nightly',
    family: 'chromium',
  },
  'com.vivaldi.Vivaldi': { name: 'Vivaldi', family: 'chromium' },
};

/** Every bundle id that can be asked, for the tests and Settings. */
export const BROWSER_IDS: readonly string[] = Object.keys(BROWSERS);

// The URL, a NUL, and the title: the NUL is the one character neither can
// hold, so a title with a line break in it is still read whole. A window
// with no page in it (a new tab, Safari's start page) answers nothing.
const SAFARI = (id: string) => `tell application id "${id}"
  if (count of documents) is 0 then return ""
  set address to URL of front document
  if address is missing value then return ""
  set heading to name of front document
  if heading is missing value then set heading to ""
  return address & (character id 0) & heading
end tell`;

const CHROMIUM = (id: string) => `tell application id "${id}"
  if (count of windows) is 0 then return ""
  set shown to active tab of front window
  set address to URL of shown
  if address is missing value then return ""
  set heading to title of shown
  if heading is missing value then set heading to ""
  return address & (character id 0) & heading
end tell`;

/** A browser in front, by its bundle id: its name, and the script that asks
 *  it for its tab. Null for any app that isn't one of them. The script is
 *  made only from the table above: nothing anyone typed goes in it. */
export function browserFor(
  bundleId: string | null | undefined,
): { name: string; family: Family; script: string } | null {
  if (typeof bundleId !== 'string' || !Object.hasOwn(BROWSERS, bundleId)) {
    return null;
  }
  const { name, family } = BROWSERS[bundleId];
  return {
    name,
    family,
    script: family === 'safari' ? SAFARI(bundleId) : CHROMIUM(bundleId),
  };
}

/** The most of a title that is kept: a page may make its own as long as it
 *  likes. */
const MAX_TITLE = 500;

/** Where a page is from: its host without "www.", for web pages only. */
export function domainOf(url: string): string {
  try {
    const { protocol, hostname } = new URL(url);
    if (protocol !== 'http:' && protocol !== 'https:') return '';
    return hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

/** The first `length` of a text, as JavaScript counts, never cutting a
 *  character made of two in half. */
function cut(text: string, length: number): string {
  const kept = text.slice(0, length);
  return /[\uD800-\uDBFF]$/.test(kept) ? kept.slice(0, -1) : kept;
}

/** What a script answered, as a tab; null if no page is open there. */
export function readTab(output: string): BrowserTab | null {
  const nul = output.indexOf('\0');
  const address = (nul === -1 ? output : output.slice(0, nul)).trim();
  if (!address) return null;
  let url: string;
  try {
    url = new URL(address).href;
  } catch {
    return null;
  }
  const title = (nul === -1 ? '' : output.slice(nul + 1))
    // A title is said on one line, without marks that turn text around.
    .replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')
    .replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return { url, title: cut(title, MAX_TITLE).trim(), domain: domainOf(url) };
}

/** One part of a tab, as a template fills it in. */
export const tabPart = (tab: BrowserTab | null | undefined, part: TabPart) =>
  tab ? tab[part] : '';

/** The longest name a quicklink from a tab starts with: as short as an
 *  alias can be (see bindings.ts), to read whole in a row. */
const MAX_START_NAME = 40;

/**
 * A name to start a quicklink from a tab with: its title, tidied (beginning
 * with a letter or digit, words one space apart, up to 40 letters, cut
 * between words where it can), or its domain if the title gives none. It
 * is never taken for an alias: the person types one of those if they want
 * one.
 */
export function nameFor(tab: BrowserTab): string {
  const words = (text: string) =>
    text
      .replace(/[\p{C}]+/gu, ' ')
      .replace(/^[^\p{L}\p{N}]+/u, '')
      .replace(/\s+/g, ' ')
      .trim();
  const plain = words(tab.title) || words(tab.domain);
  if (plain.length <= MAX_START_NAME) return plain;
  const space = plain.slice(0, MAX_START_NAME + 1).lastIndexOf(' ');
  return (
    space > 0 ? plain.slice(0, space) : cut(plain, MAX_START_NAME)
  ).trim();
}

/** A tab's address as a quicklink's link: its braces encoded, so nothing in
 *  it is read as a placeholder. A web page's braces mean the same encoded. */
export const linkOf = (tab: BrowserTab) =>
  tab.url.replace(/[{}]/g, (brace) => (brace === '{' ? '%7B' : '%7D'));

/** Whether a tab's page can be kept as a quicklink: a web page or a file. */
export const canKeep = (tab: BrowserTab) => /^(?:https?|file):/i.test(tab.url);
