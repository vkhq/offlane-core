// SPDX-License-Identifier: GPL-3.0-or-later
// What narrows a search for files: filters typed with the words (kind:pdf,
// date:week, in:Documents), the Spotlight queries made from them, the order
// of the files listed before anything is typed, and how a long list is cut
// into pages. Decisions only: main runs mdfind. No Electron, Node or React
// imports, so main, the launcher page and the unit tests all load it.
import { kindOf } from './held';

/** The kinds a search can be narrowed to: a tool's kinds, a folder, or
 *  `file` for anything else. */
export const FILTER_KINDS = [
  'image',
  'video',
  'audio',
  'pdf',
  'document',
  'folder',
  'file',
] as const;
export type FilterKind = (typeof FILTER_KINDS)[number];

/** How lately a file must have changed, counted in days before today. */
export const DATE_FILTERS = {
  today: 0,
  yesterday: 1,
  week: 7,
  month: 30,
  year: 365,
} as const;
export type DateFilter = keyof typeof DATE_FILTERS;

export interface FileFilters {
  kind?: FilterKind;
  date?: DateFilter;
  /** Only files in this folder, as a whole path. */
  folder?: string;
}

/** A file as Spotlight gives it. */
export interface ListedFile {
  path: string;
  /** When its contents last changed (ms), if Spotlight knows. */
  mtime: number | null;
  folder: boolean;
}

/** The words a person may type for each kind. */
const KIND_WORDS: Record<string, FilterKind> = {
  image: 'image',
  images: 'image',
  picture: 'image',
  pictures: 'image',
  photo: 'image',
  photos: 'image',
  video: 'video',
  videos: 'video',
  audio: 'audio',
  music: 'audio',
  pdf: 'pdf',
  pdfs: 'pdf',
  document: 'document',
  documents: 'document',
  folder: 'folder',
  folders: 'folder',
  other: 'file',
};

/** The choices a list offers for kind, the first being no filter. */
export const KIND_OPTIONS: { value: string; label: string }[] = [
  { value: 'all', label: 'All Kinds' },
  { value: 'pdf', label: 'PDFs' },
  { value: 'image', label: 'Images' },
  { value: 'video', label: 'Videos' },
  { value: 'audio', label: 'Audio' },
  { value: 'document', label: 'Documents' },
  { value: 'file', label: 'Other Files' },
];

export const isFilterKind = (value: unknown): value is FilterKind =>
  (FILTER_KINDS as readonly unknown[]).includes(value);

/**
 * A folder as typed, as a whole path: "~" and "~/Work" are from home, and so
 * is a plain "Documents". "." and ".." are worked out here, so what goes to
 * mdfind is the folder it will look in. Null for nothing, or a NUL.
 */
export function resolveFolder(typed: string, home: string): string | null {
  if (!typed || typed.includes('\0')) return null;
  const from = typed.startsWith('/')
    ? typed
    : `${home}/${typed === '~' ? '' : typed.replace(/^~\//, '')}`;
  const parts: string[] = [];
  for (const part of from.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `/${parts.join('/')}`;
}

const TOKEN = /(^|\s)(kind|date|in):("[^"]*"|\S+)/giu;

/**
 * What was typed, split into its filters and the words left. A filter whose
 * value means nothing ("kind:big") stays among the words, and of two for
 * the same thing the last counts.
 */
export function parseFileFilters(
  typed: string,
  home: string,
): { text: string; filters: FileFilters } {
  const filters: FileFilters = {};
  const text = typed.replace(
    TOKEN,
    (whole, space: string, key: string, raw: string) => {
      const value = raw.replace(/^"([^"]*)"$/, '$1');
      const name = value.toLowerCase();
      switch (key.toLowerCase()) {
        case 'kind':
          if (!Object.hasOwn(KIND_WORDS, name)) return whole;
          filters.kind = KIND_WORDS[name];
          return space;
        case 'date':
          if (!Object.hasOwn(DATE_FILTERS, name)) return whole;
          filters.date = name as DateFilter;
          return space;
        default: {
          const folder = resolveFolder(value, home);
          if (!folder) return whole;
          filters.folder = folder;
          return space;
        }
      }
    },
  );
  return { text: text.replace(/\s+/g, ' ').trim(), filters };
}

/** The start of the day `days` before the one `now` is in, as this Mac
 *  counts days: what Spotlight's $time.today(-days) means. */
export function dayStart(now: number, days: number): number {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  day.setDate(day.getDate() - days);
  return day.getTime();
}

const baseName = (filePath: string) =>
  filePath.slice(filePath.lastIndexOf('/') + 1);

/** Whether a file is in a folder, at any depth. */
export const isInside = (filePath: string, folder: string) =>
  filePath.startsWith(folder === '/' ? '/' : `${folder}/`);

/** Whether a found file passes the filters. One whose date Spotlight
 *  doesn't know passes no date filter. */
export function keepsFile(
  file: ListedFile,
  filters: FileFilters,
  now: number,
): boolean {
  const { kind, date, folder } = filters;
  if (kind === 'folder' && !file.folder) return false;
  if (
    kind &&
    kind !== 'folder' &&
    (file.folder || kindOf(baseName(file.path)) !== kind)
  ) {
    return false;
  }
  if (
    date &&
    (file.mtime === null || file.mtime < dayStart(now, DATE_FILTERS[date]))
  ) {
    return false;
  }
  return !folder || isInside(file.path, folder);
}

// --- Spotlight's queries ------------------------------------------------------

export const CHANGED_ATTR = 'kMDItemFSContentChangeDate';
export const TYPE_ATTR = 'kMDItemContentType';
export const USED_ATTR = 'kMDItemLastUsedDate';
export const ADDED_ATTR = 'kMDItemDateAdded';

/** How far back the list of recent files goes. */
export const RECENT_DAYS = 30;

/** "Since the start of the day, this many days ago", as Spotlight says it. */
const since = (attr: string, days: number) =>
  `${attr} >= $time.today${days > 0 ? `(-${days})` : ''}`;

/**
 * The words to look for inside files, or null when they aren't worth
 * asking for: under two characters, or with no letter or digit, which
 * would match nearly every file there is.
 */
export function contentWords(typed: string): string | null {
  const words = typed.trim();
  if (words.length < 2 || !/[\p{L}\p{N}]/u.test(words)) return null;
  return words.includes('\0') ? null : words;
}

/**
 * Spotlight's query for files holding these words, whatever their case or
 * accents. The words go inside a quoted string, so a quote, a backslash
 * and a star are escaped: none can end the string or widen the search.
 */
export function contentQuery(words: string, filters: FileFilters = {}): string {
  const quoted = words.replace(/[\\"*]/g, '\\$&');
  const holds = `kMDItemTextContent == "${quoted}"cd`;
  return filters.date
    ? `${holds} && ${since(CHANGED_ATTR, DATE_FILTERS[filters.date])}`
    : holds;
}

/** mdfind's arguments for a search inside files, as an array for spawn:
 *  there is no shell. The query begins with a letter, so it is never read
 *  as an option. */
export const contentArgs = (
  words: string,
  dir: string,
  filters: FileFilters = {},
): string[] => [
  '-0',
  '-attr',
  CHANGED_ATTR,
  '-attr',
  TYPE_ATTR,
  '-onlyin',
  dir,
  contentQuery(words, filters),
];

/** mdfind's arguments for the files opened lately in a folder, and for
 *  those added lately to Downloads, each with when it was. */
export const recentFilesArgs = (
  dir: string,
  what: 'used' | 'added',
): string[] => [
  '-0',
  '-attr',
  CHANGED_ATTR,
  '-attr',
  TYPE_ATTR,
  '-attr',
  USED_ATTR,
  '-attr',
  ADDED_ATTR,
  '-onlyin',
  dir,
  since(what === 'used' ? USED_ATTR : ADDED_ATTR, RECENT_DAYS),
];

// --- The list before anything is typed ------------------------------------------

/** A file with when it was last opened and when it came to its folder. */
export interface RecentFile extends ListedFile {
  used: number | null;
  added: number | null;
}

/** What a download still under way is called by browsers. */
const UNFINISHED = /\.(crdownload|download|part)$/i;

/** When a file counts as recent from: the later of its last use and, for
 *  one in Downloads itself, its arrival there. Null if neither is known. */
export function recentWhen(file: RecentFile, downloads: string): number | null {
  const directly = file.path.slice(0, file.path.lastIndexOf('/')) === downloads;
  const arrived = directly ? (file.added ?? file.mtime) : null;
  const used = file.folder && !directly ? null : file.used;
  if (used === null) return arrived;
  return arrived === null ? used : Math.max(used, arrived);
}

/**
 * The files opened lately and what is in Downloads, newest first, each
 * once, at most `limit`. Hidden files and downloads still under way are
 * left out, and so is a folder that isn't in Downloads itself: opening a
 * file marks every folder above it as used.
 */
export function recentOrder<File extends RecentFile>(
  files: readonly File[],
  downloads: string,
  limit: number,
): File[] {
  const seen = new Set<string>();
  const dated: { file: File; when: number }[] = [];
  for (const file of files) {
    const name = baseName(file.path);
    if (seen.has(file.path)) continue;
    seen.add(file.path);
    if (name.startsWith('.') || UNFINISHED.test(name)) continue;
    const when = recentWhen(file, downloads);
    if (when !== null) dated.push({ file, when });
  }
  return dated
    .sort((a, b) => b.when - a.when || a.file.path.localeCompare(b.file.path))
    .slice(0, limit)
    .map(({ file }) => file);
}

/** Found files, those changed last first; one with no date known comes
 *  after the rest. */
export function newestFirst<File extends ListedFile>(
  files: readonly File[],
): File[] {
  return [...files].sort(
    (a, b) =>
      (b.mtime ?? -Infinity) - (a.mtime ?? -Infinity) ||
      a.path.localeCompare(b.path),
  );
}

// --- Pages ----------------------------------------------------------------------

/** The first `pages` pages of a list, and whether there is more to show. */
export function pagesOf<Row>(
  all: readonly Row[],
  pages: number,
  size: number,
): { shown: Row[]; more: boolean } {
  const count = Math.max(1, pages) * size;
  return { shown: all.slice(0, count), more: all.length > count };
}
