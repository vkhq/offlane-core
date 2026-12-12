// SPDX-License-Identifier: GPL-3.0-or-later
// The options inside System Settings' panes, found by their words. The words
// come from the Mac itself: each Settings extension's search terms (a title,
// more words, and the key of the spot in the pane) and its own strings, of
// which the ones that name an option are picked out by the rule below.
// Apple documents none of these files, so everything here takes what it is
// given as untrusted and keeps what has the expected shape. The strings come
// in one `.loctable` per file holding every language, or, on older versions
// of macOS, in a `.strings` file in each language's `.lproj` folder; plutil
// turns either, binary or text, into the plain values parsed here. No
// Electron, Node or React imports: this only parses values main has already
// read.
import { normalize } from './normalize';
import { tableName } from './settingsPanes';
import type { LauncherItem } from './types';

/** The extension point a Settings pane declares. */
export const SETTINGS_EXTENSION_POINT = 'com.apple.Settings.extension.ui';

/** The version of how options are read and picked. A change to the rule
 *  below, or to what an option or the cache holds, raises it, so a cache
 *  written by an earlier version is built again rather than trusted. 2: the
 *  cache keeps where each pane's extension is, for its icon. 3: an option
 *  picked from a pane's strings opens at the spot its label names. 4: the
 *  cache keeps every pane the Mac has, with its name, and strings are read
 *  from `.strings` files where a pane has no `.loctable`. 5: an option
 *  picked from a pane's strings is known by its title rather than its
 *  string's key. 6: every search-terms entry is kept, where a pane has
 *  several under one spot, and System Settings' own folder of panes is
 *  read too. */
export const SETTINGS_READER_VERSION = 6;

/** The most options kept from one pane, and from all of them: several times
 *  what a Mac gives, so that strange files can't fill the memory. */
const MAX_PANE_OPTIONS = 1500;
export const MAX_OPTIONS = 12_000;

/** The most panes kept in the cache: several times what a Mac has. */
const MAX_PANES = 500;

/** The longest option title kept by any rule, and by the loose one. */
const MAX_TITLE = 120;
const MAX_WEAK_TITLE = 60;
const MAX_WEAK_WORDS = 8;

/** The most extra words kept for one option. */
const MAX_KEYWORDS = 24;

/** One pane, from its extension's Info.plist and names. */
export interface SettingPane {
  /** The extension's bundle id, which System Settings opens it by. */
  id: string;
  /** Its name, in the person's language where the Mac has it. */
  name: string;
}

/** One entry of a pane's search terms. */
export interface SearchTerm {
  /** The spot in the pane: what follows `?` in its link. */
  key: string;
  title: string;
  /** Other words it is found by. */
  words: string[];
}

/** A pane's strings in one language, by key. */
export type PaneStrings = Readonly<Record<string, string>>;

/** One option in a pane, as kept in memory and in the cache. */
export interface SettingOption {
  /** Stable across launches, so learnt ranking holds. */
  id: string;
  paneId: string;
  pane: string;
  title: string;
  /** The spot in the pane it opens at, when it has one. */
  anchor?: string;
  keywords?: string[];
  /** From search terms or a "Change …" label, rather than picked by the
   *  loose rule: ranked above the loose ones. */
  strong: boolean;
}

type Dict = Record<string, unknown>;

const isDict = (value: unknown): value is Dict =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

/** Text with nothing in it that a row can't show: no line breaks, no
 *  control characters, not too long. */
const showable = (value: string) =>
  value.length <= MAX_TITLE && !/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value);

/** A language's code as compared: lower case, with `-` between its parts. */
const languageKey = (code: string) => code.toLowerCase().replace(/_/g, '-');

/** Old folder names for a language, as some bundles still use. */
const OLD_NAMES: Record<string, string> = { english: 'en', german: 'de' };

/**
 * Which of `available` (a loctable's languages, or `.lproj` folders without
 * their extension) is `wanted` (the person's, as "en-GB" or "pt_BR"):
 * the same, then less and less of it ("zh-Hans-CN", "zh-Hans", "zh"), then
 * any of the same language. Null if none.
 */
export function pickLanguage(
  available: Iterable<string>,
  wanted: string,
): string | null {
  const byKey = new Map<string, string>();
  for (const code of available) {
    const key = languageKey(code);
    byKey.set(OLD_NAMES[key] ?? key, code);
  }
  const parts = languageKey(wanted).split('-').filter(Boolean);
  for (let length = parts.length; length > 0; length -= 1) {
    const found = byKey.get(parts.slice(0, length).join('-'));
    if (found !== undefined) return found;
  }
  const base = parts[0];
  if (!base) return null;
  for (const [key, code] of byKey) {
    if (key.startsWith(`${base}-`)) return code;
  }
  return null;
}

/** The value at a dictionary's key, if it is a dictionary. */
const dictAt = (value: unknown, key: string): Dict | null => {
  const found = isDict(value) ? value[key] : undefined;
  return isDict(found) ? found : null;
};

/**
 * Whether an extension's Info.plist declares a System Settings pane that may
 * be opened by link: its extension point is Settings' (in the newer or the
 * older form), and its attributes allow the link.
 */
export function isLinkablePane(info: unknown): boolean {
  if (!isDict(info)) return false;
  const newer = dictAt(info, 'EXAppExtensionAttributes');
  const older = dictAt(info, 'NSExtension');
  const point =
    newer?.EXExtensionPointIdentifier ?? older?.NSExtensionPointIdentifier;
  if (point !== SETTINGS_EXTENSION_POINT) return false;
  const attributes = [
    info,
    newer,
    older,
    dictAt(older, 'NSExtensionAttributes'),
  ].map((place) => dictAt(place, 'SettingsExtensionAttributes'));
  return attributes.some(
    (found) => found?.allowsXAppleSystemPreferencesURLScheme === true,
  );
}

/** A pane's names from an older version of macOS: its `InfoPlist.strings`
 *  in the person's language's `.lproj` folder and in English's, each as
 *  read, either missing. */
export interface PaneNameStrings {
  local?: unknown;
  english?: unknown;
}

/**
 * A pane from its extension's Info.plist and the names in its
 * `InfoPlist.loctable`, or failing that its `InfoPlist.strings`: null unless
 * it is a Settings pane that may be opened by link and has an id. Its name
 * is the person's language's, else English's, else the hand-written one,
 * else the bundle's own.
 */
export function readPane(
  info: unknown,
  names: unknown,
  language: string,
  older: PaneNameStrings = {},
): SettingPane | null {
  if (!isLinkablePane(info) || !isDict(info)) return null;
  const id = text(info.CFBundleIdentifier);
  if (!id || !/^[\w.-]+$/.test(id)) return null;
  const tables = parseLoctable(names);
  const local = pickLanguage(tables.keys(), language);
  const english = pickLanguage(tables.keys(), 'en');
  const nameIn = (code: string | null) =>
    code === null ? null : text(tables.get(code)?.CFBundleDisplayName);
  const olderName = (value: unknown) =>
    text(parseStrings(value).CFBundleDisplayName);
  const name =
    nameIn(local) ??
    nameIn(english) ??
    olderName(older.local) ??
    olderName(older.english) ??
    tableName(id) ??
    text(info.CFBundleDisplayName) ??
    text(info.CFBundleName);
  return name && showable(name) ? { id, name } : null;
}

/**
 * A `.strings` file, as plutil gives it: one dictionary of strings by key,
 * in one language. Values that aren't text are skipped; anything that isn't
 * a dictionary gives none.
 */
export function parseStrings(value: unknown): PaneStrings {
  const strings: Record<string, string> = {};
  if (!isDict(value)) return strings;
  for (const [key, string] of Object.entries(value)) {
    if (typeof string === 'string') strings[key] = string;
  }
  return strings;
}

/**
 * A `.loctable`: one property list whose top-level keys are languages, each
 * holding its strings by key. Values that aren't text (plural rules are
 * dictionaries) are skipped, as are keys that aren't languages' tables.
 */
export function parseLoctable(value: unknown): Map<string, PaneStrings> {
  const tables = new Map<string, PaneStrings>();
  if (!isDict(value)) return tables;
  for (const [language, table] of Object.entries(value)) {
    if (isDict(table)) tables.set(language, parseStrings(table));
  }
  return tables;
}

/** An entry's extra words: its `index`, split at commas. */
const indexWords = (value: unknown): string[] =>
  typeof value === 'string'
    ? value
        .split(',')
        .map((word) => word.trim())
        .filter((word) => word && showable(word))
    : [];

/** One search-terms entry, if it has a title. */
const searchTerm = (key: string, value: unknown): SearchTerm | null => {
  if (!isDict(value)) return null;
  const title = text(value.title);
  if (!title || !showable(title)) return null;
  return { key, title, words: indexWords(value.index) };
};

/**
 * A pane's `.searchTerms` property list: keyed by the spot in the pane, each
 * holding its entries under `localizableStrings` (each a `title` and an
 * `index` of words split by commas). An entry held directly, without the
 * list, is taken too.
 */
export function parseSearchTerms(value: unknown): SearchTerm[] {
  if (!isDict(value)) return [];
  const terms: SearchTerm[] = [];
  for (const [key, spot] of Object.entries(value)) {
    if (!/^[\w.-]+$/.test(key)) continue;
    const entries = isDict(spot) ? spot.localizableStrings : spot;
    const list = Array.isArray(entries) ? entries : [spot];
    for (const entry of list) {
      const term = searchTerm(key, entry);
      if (term) terms.push(term);
    }
  }
  return terms;
}

/** Words that are parts of a window rather than options: buttons, answers
 *  and states. Compared in lower case. */
const STOP = new Set(
  [
    'Allow',
    'Always',
    'Apply',
    'Automatic',
    'Back',
    'Cancel',
    'Choose',
    'Close',
    'Continue',
    'Custom',
    'Default',
    'Details',
    'Disable',
    'Disabled',
    "Don't Allow",
    'Don’t Allow',
    'Done',
    'Enable',
    'Enabled',
    'Error',
    'Help',
    'Hide',
    'Later',
    'Learn More',
    'Less',
    'Loading',
    'More',
    'Never',
    'Next',
    'No',
    'None',
    'Not Now',
    'Off',
    'OK',
    'On',
    'Open',
    'Options',
    'Other',
    'Quit',
    'Reset',
    'Restore Defaults',
    'Revert',
    'Save',
    'Select',
    'Settings',
    'Show',
    'Show All',
    'Show Less',
    'Show More',
    'Show When Active',
    'Turn Off',
    'Turn On',
    'Unknown',
    'Warning',
    'Yes',
  ].map((word) => word.toLowerCase()),
);

/** The first words of what does something to a list rather than set
 *  something, and of the labels that name an option ("Change …"). */
const SKIPPED_FIRST = /^(?:add|remove|delete|edit|rename|duplicate|change)\b/i;

/** A trailing ellipsis: a button that opens an option, kept without it. */
const ELLIPSIS = /\s*(?:…|\.\.\.)$/;

/** Text as an option is titled: trimmed, its trailing ellipsis dropped. */
export const optionTitle = (string: string) =>
  string.trim().replace(ELLIPSIS, '').trim();

/**
 * Whether a string, as an option title (optionTitle), looks like the name
 * of an option rather than prose, an alert or a key: 1–8 words and up to 60
 * characters; starts with a capital (or a letter of a script without
 * them); no `%`, line breaks, quotes or brackets; no closing punctuation;
 * not all capitals; not a list's Add, Remove and the like; not a button
 * word from the stop list.
 */
export function looksLikeOption(title: string): boolean {
  if (!title || title.length > MAX_WEAK_TITLE) return false;
  if (title.split(/\s+/).length > MAX_WEAK_WORDS) return false;
  if (!/^[\p{Lu}\p{Lt}\p{Lo}]/u.test(title)) return false;
  if (/[%\n\r"“”„«»‘’'()[\]{}<>]/.test(title)) return false;
  if (/[.:?!;,]$/.test(title)) return false;
  if (/\p{Lu}/u.test(title) && !/\p{Ll}/u.test(title)) return false;
  if (SKIPPED_FIRST.test(title)) return false;
  return !STOP.has(title.toLowerCase());
}

/** The strings of one pane, in the person's language and in English. */
export interface PaneSources {
  pane: SettingPane;
  /** Search terms in the person's language, and in English. Either may be
   *  empty; English alone when the person's is English. */
  terms: { local: readonly SearchTerm[]; english: readonly SearchTerm[] };
  /** Its `Localizable.loctable`, in the person's language and English. */
  strings: { local?: PaneStrings; english?: PaneStrings };
}

/** The longest spot made from a label: longer ones name none. */
const MAX_LABEL_KEY = 80;

/**
 * The spot a label names, for a string with no search-terms key: the label
 * in UpperCamelCase, its trailing ellipsis, spaces and punctuation taken
 * out ("Hot Corners…" is HotCorners), as System Settings keys many of its
 * spots. Only plain letters and digits, so that it is safe in a link; null
 * for a label that gives none. An unknown spot is harmless: System
 * Settings then opens the pane.
 */
export function labelKey(label: string): string | null {
  const key = optionTitle(label)
    .replace(/['’]/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join('');
  return /^[A-Za-z0-9]+$/.test(key) && key.length <= MAX_LABEL_KEY ? key : null;
}

/** A key for an option's id: its characters kept to a safe few. */
const idPart = (key: string) => key.replace(/[^\w.-]/g, '_').slice(0, 120);

/**
 * The part of an option's id made from its title, for one picked from its
 * pane's strings: the title as it is compared (normalised), its letters and
 * digits kept and joined by `-` ("Show menu bar background" is
 * show-menu-bar-background). The strings' own keys may change from one
 * version of macOS to the next while the option stays, so an id made from
 * the title keeps what was pinned, named or hidden across an update. Null
 * for a title with no plain letters or digits.
 */
export function titleIdPart(title: string): string | null {
  const part = normalize(title)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120)
    .replace(/-+$/, '');
  return part || null;
}

/** Words, without repeats (compared in lower case) and without the title,
 *  at most MAX_KEYWORDS of them. */
function keywordsFor(title: string, words: readonly string[]) {
  const seen = new Set([title.toLowerCase()]);
  const kept: string[] = [];
  for (const word of words) {
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(word);
    if (kept.length >= MAX_KEYWORDS) break;
  }
  return kept.length > 0 ? kept : undefined;
}

/**
 * The options of one pane, strong ones first, without repeats (compared in
 * lower case, the first kept):
 *
 * 1. Strong: every search-terms title, with its `index` words as keywords
 *    and its key as the spot it opens at; and every string `X` for which the
 *    pane also has `Change X` (in English, matched in any case), titled as
 *    the pane spells it. A pane may list several entries under one spot
 *    ("Keyboard sensitivity" is under Keyboard's `Keyboard`, after "Set up
 *    Bluetooth keyboard"): each is kept, the first known by its spot and
 *    the others by their English title, and each opens at that spot.
 * 2. Weak: every other string that looksLikeOption.
 *
 * Which strings are options is decided on the English strings, by key, and
 * each is then titled in the person's language where the pane has it, with
 * the English title as a keyword so that English words find it too. A
 * string has no search-terms key, so it opens at the spot its English label
 * names (labelKey).
 */
export function paneOptions({
  pane,
  terms,
  strings,
}: PaneSources): SettingOption[] {
  const options: SettingOption[] = [];
  const seen = new Set<string>();
  const ids = new Set<string>();
  const add = (option: Omit<SettingOption, 'paneId' | 'pane'>) => {
    const key = option.title.toLowerCase();
    if (seen.has(key) || ids.has(option.id)) return;
    if (options.length >= MAX_PANE_OPTIONS) return;
    seen.add(key);
    ids.add(option.id);
    const { keywords, ...rest } = option;
    options.push({
      ...rest,
      ...(keywords ? { keywords } : {}),
      paneId: pane.id,
      pane: pane.name,
    });
  };

  // Each spot's English entries, in order: the person's language's entries
  // under a spot are matched to them by their place among the spot's.
  const englishTerms = new Map<string, SearchTerm[]>();
  for (const term of terms.english) {
    englishTerms.set(term.key, [...(englishTerms.get(term.key) ?? []), term]);
  }
  /** An entry's id: its spot for the first entry under it, and its title,
   *  in English where there is one, for each after, so that it is the same
   *  whatever the person's language. */
  const termId = (term: SearchTerm, place: number, english?: SearchTerm) => {
    if (place === 0) return `setting:${pane.id}?${idPart(term.key)}`;
    const titled = titleIdPart(english?.title ?? term.title);
    return titled === null
      ? `setting:${pane.id}?${idPart(term.key)}-${place}`
      : `setting:${pane.id}/${titled}`;
  };
  const termOption = (
    term: SearchTerm,
    place: number,
    english?: SearchTerm,
  ) => {
    const words = english
      ? [...term.words, english.title, ...english.words]
      : term.words;
    add({
      id: termId(term, place, english),
      title: term.title,
      anchor: term.key,
      keywords: keywordsFor(term.title, words),
      strong: true,
    });
  };
  // The person's language's entries first, each with its English words;
  // then the English entries the person's language has none in place of.
  const localCount = new Map<string, number>();
  for (const term of terms.local) {
    const place = localCount.get(term.key) ?? 0;
    localCount.set(term.key, place + 1);
    termOption(term, place, englishTerms.get(term.key)?.[place]);
  }
  for (const [key, list] of englishTerms) {
    const from = localCount.get(key) ?? 0;
    list.slice(from).forEach((term, at) => termOption(term, from + at));
  }

  // Strings are judged in English where the pane has English, so that the
  // rule's words (Change, Add, the stop list) mean what they say.
  const judged = strings.english ?? strings.local ?? {};
  const shown = strings.local ?? strings.english ?? {};
  const changed = new Set<string>();
  for (const string of Object.values(judged)) {
    const match = /^Change (.+)$/i.exec(string.trim());
    if (match?.[1]) changed.add(optionTitle(match[1]).toLowerCase());
  }
  const strong: [string, string][] = [];
  const weak: [string, string][] = [];
  for (const [key, string] of Object.entries(judged)) {
    const title = optionTitle(string);
    if (!title || !showable(title) || SKIPPED_FIRST.test(title)) continue;
    if (changed.has(title.toLowerCase())) strong.push([key, title]);
    else if (looksLikeOption(title)) weak.push([key, title]);
  }
  const stringOption = (
    [key, judgedTitle]: [string, string],
    isStrong: boolean,
  ) => {
    const local = shown[key] === undefined ? '' : optionTitle(shown[key]);
    const title = local && showable(local) ? local : judgedTitle;
    // The spot is made from the label as judged, in English where the pane
    // has it, as System Settings' keys are.
    const anchor = labelKey(judgedTitle);
    add({
      // By its title as judged, in English where the pane has it, so that
      // the id is the same whatever the person's language.
      id: `setting:${pane.id}/${titleIdPart(judgedTitle) ?? idPart(key)}`,
      title,
      ...(anchor ? { anchor } : {}),
      keywords: title === judgedTitle ? undefined : [judgedTitle],
      strong: isStrong,
    });
  };
  for (const entry of strong) stringOption(entry, true);
  for (const entry of weak) stringOption(entry, false);
  return options;
}

/** What opens an option: the pane's link, at its spot if it has one. An
 *  unknown spot is harmless; System Settings then opens the pane. */
export const settingOptionUrl = (
  option: Pick<SettingOption, 'paneId' | 'anchor'>,
) =>
  option.anchor
    ? `x-apple.systempreferences:${option.paneId}?${option.anchor}`
    : `x-apple.systempreferences:${option.paneId}`;

/** An option as a launcher row: its title, with its pane under it. */
export const optionItem = (option: SettingOption): LauncherItem => ({
  id: option.id,
  source: 'setting',
  title: option.title,
  subtitle: option.pane,
  keywords: option.keywords,
  actions: [
    'open',
    'set-alias',
    'set-hotkey',
    'pin',
    'unpin',
    'hide-item',
    'reset-ranking',
  ],
});

/** A pane the Mac has: its name, and where its extension is, so that its
 *  icon can be drawn. */
export interface PaneBundle {
  /** The pane's id: its extension's bundle id. */
  id: string;
  /** Its name, in the language the cache was read for. */
  name: string;
  /** The `.appex` bundle. */
  bundle: string;
  /** When its Info.plist last changed (ms), so that a new icon is drawn
   *  after a macOS update changes it. */
  mtime: number;
}

/** The cache of options, as written to `launcher/settings-index.json`. */
export interface SettingsIndexFile {
  reader: number;
  /** The macOS build it was read from ("26A434"). */
  build: string;
  /** The person's language it was read for. */
  language: string;
  /** Files that couldn't be read or understood while building it. */
  skipped: number;
  options: SettingOption[];
  /** Every pane the Mac has that may be opened by link, whether or not it
   *  gave options. */
  panes: PaneBundle[];
}

const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');

/** One option from the cache, if it has the shape one has. */
function cachedOption(value: unknown): SettingOption | null {
  if (!isDict(value)) return null;
  const { id, paneId, pane, title, anchor, keywords, strong } = value;
  if (
    typeof id !== 'string' ||
    !id.startsWith('setting:') ||
    typeof paneId !== 'string' ||
    !/^[\w.-]+$/.test(paneId) ||
    typeof pane !== 'string' ||
    typeof title !== 'string' ||
    !title ||
    !showable(title) ||
    typeof strong !== 'boolean' ||
    (anchor !== undefined &&
      (typeof anchor !== 'string' || !/^[\w.-]+$/.test(anchor))) ||
    (keywords !== undefined && !isStringList(keywords))
  ) {
    return null;
  }
  return {
    id,
    paneId,
    pane,
    title,
    ...(anchor === undefined ? {} : { anchor }),
    ...(keywords === undefined
      ? {}
      : { keywords: keywords.slice(0, MAX_KEYWORDS) }),
    strong,
  };
}

/** One pane's extension from the cache, if it has the shape one has: a
 *  name a row can show, and an `.appex` bundle, named by a full path with
 *  nothing odd in it. */
function cachedPane(value: unknown): PaneBundle | null {
  if (!isDict(value)) return null;
  const { id, name, bundle, mtime } = value;
  if (
    typeof id !== 'string' ||
    !/^[\w.-]+$/.test(id) ||
    typeof name !== 'string' ||
    !name.trim() ||
    !showable(name) ||
    typeof bundle !== 'string' ||
    !/^\/[^\p{Cc}]*\.appex$/u.test(bundle) ||
    bundle.split('/').includes('..') ||
    typeof mtime !== 'number' ||
    !Number.isSafeInteger(mtime) ||
    mtime < 0
  ) {
    return null;
  }
  return { id, name, bundle, mtime };
}

/**
 * The cache read back, if this reader wrote it; null otherwise. Options
 * and panes that don't have their shape are dropped.
 */
export function parseIndex(value: unknown): SettingsIndexFile | null {
  if (!isDict(value)) return null;
  const { reader, build, language, options, skipped, panes } = value;
  if (
    reader !== SETTINGS_READER_VERSION ||
    typeof build !== 'string' ||
    typeof language !== 'string' ||
    !Array.isArray(options)
  ) {
    return null;
  }
  return {
    reader,
    build,
    language,
    skipped:
      typeof skipped === 'number' &&
      Number.isSafeInteger(skipped) &&
      skipped >= 0
        ? skipped
        : 0,
    options: options
      .slice(0, MAX_OPTIONS)
      .map(cachedOption)
      .filter((option): option is SettingOption => option !== null),
    panes: (Array.isArray(panes) ? panes : [])
      .slice(0, MAX_PANES)
      .map(cachedPane)
      .filter((pane): pane is PaneBundle => pane !== null),
  };
}

/** Whether a cache was read for this macOS build and this language, so
 *  that it needn't be read again. */
export const isCurrentIndex = (
  index: SettingsIndexFile,
  build: string,
  language: string,
) => index.build === build && index.language === language;
