// Files by name, through Spotlight's mdfind, for the launcher's Files
// section. mdfind gives each file's date and type with its path, so no file
// is touched: a stat in Desktop, Documents or Downloads could make macOS ask
// the person for permission while they type. No Electron import, so unit
// tests can load it.
import {
  type ChildProcess,
  execFile,
  spawn as spawnChild,
} from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';

import { ITEM_ACTIONS } from '../../../shared/launcher/commands';
import {
  ADDED_ATTR,
  type FileFilters,
  isInside,
  keepsFile,
  parseFileFilters,
  type RecentFile,
  recentFilesArgs,
  recentOrder,
  USED_ATTR,
} from '../../../shared/launcher/fileFilters';
import { kindOf } from '../../../shared/launcher/held';
import { matchQuality } from '../../../shared/launcher/rank';
import type {
  LauncherItem,
  ResultsChunk,
  ScoredItem,
  SearchRequest,
} from '../../../shared/launcher/types';
import { stopChild } from '../../signal';
import type { KeepsFile } from './ignore';

/** Shorter queries match too much of the disk to be of use. */
const MIN_QUERY = 2;
/** How long typing must pause before a search starts. */
const DEBOUNCE_MS = 120;
/** The first results go out once this many are in, or after this long… */
const FIRST_COUNT = 8;
const FIRST_MS = 60;
/** …and later ones at most this often. */
const NEXT_MS = 100;
/** At most this many files in an answer. */
export const MAX_FILES = 50;
/** mdfind gives files in no useful order, so this many are read to find the
 *  best; then it is stopped. */
const MAX_READ = 2000;
/** A search that takes longer is stopped: "re" alone takes seconds. */
const TIMEOUT_MS = 5000;
/** How much a file changed just now is lifted, halving every 30 days. */
const RECENCY_WEIGHT = 0.2;
const RECENCY_HALF_LIFE = 30 * 24 * 60 * 60 * 1000;

const DATE_ATTR = 'kMDItemFSContentChangeDate';
const TYPE_ATTR = 'kMDItemContentType';

export const SPOTLIGHT_OFF =
  'Spotlight indexing is off; file search unavailable.';

/** One file mdfind found. */
export interface FoundFile {
  path: string;
  /** When its contents last changed (ms), if Spotlight knows. */
  mtime: number | null;
  folder: boolean;
}

/** Splits a stream of bytes at NULs. A piece may end anywhere, even inside
 *  a character, so bytes are kept until their NUL comes. */
export class NulSplitter {
  private rest: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): string[] {
    let data = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    const parts: string[] = [];
    for (let end = data.indexOf(0); end >= 0; end = data.indexOf(0)) {
      if (end > 0) parts.push(data.toString('utf8', 0, end));
      data = data.subarray(end + 1);
    }
    this.rest = data;
    return parts;
  }
}

/**
 * What to look for and where, or null when it isn't worth asking. Home,
 * unless the query begins with ~/Library, whose files are otherwise hidden.
 *
 * Leading dashes and spaces are dropped: mdfind reads "-live" as an option
 * even straight after -name. A query with no letter or digit is refused, as
 * mdfind answers one such as `"` with nearly every file there is.
 */
export function parseFileQuery(
  query: string,
  home: string,
): { name: string; dir: string; library: boolean } | null {
  const library = /^~\/Library(\/|\s|$)/i.test(query.trim());
  const text = library ? query.trim().slice('~/Library'.length) : query;
  const name = text.replace(/^[\s/-]+/, '').trim();
  if (name.length < MIN_QUERY || !/[\p{L}\p{N}]/u.test(name)) return null;
  if (name.includes('\0')) return null;
  return { name, dir: library ? path.join(home, 'Library') : home, library };
}

/** mdfind's arguments, as an array for spawn: there is no shell. */
export const mdfindArgs = (name: string, dir: string): string[] => [
  '-0',
  '-attr',
  DATE_ATTR,
  '-attr',
  TYPE_ATTR,
  '-name',
  name,
  '-onlyin',
  dir,
];

const RECORD = new RegExp(
  `^(/[\\s\\S]*) {3}${DATE_ATTR} = (.*?) {3}${TYPE_ATTR} = (.*?)\\s*$`,
);
const RECENT_RECORD = new RegExp(
  `^(/[\\s\\S]*) {3}${DATE_ATTR} = (.*?) {3}${TYPE_ATTR} = (.*?) {3}${USED_ATTR} = (.*?) {3}${ADDED_ATTR} = (.*?)\\s*$`,
);

/** A date as mdfind prints it, in ms; null for "(null)". */
function readDate(date: string): number | null {
  const time = Date.parse(
    date.replace(/^(\S+) (\S+) ([+-]\d\d)(\d\d)$/, '$1T$2$3:$4'),
  );
  return Number.isFinite(time) ? time : null;
}

/** One mdfind record: the path, then its date and type ("(null)" if
 *  unknown). */
export function parseRecord(record: string): FoundFile | null {
  const match = RECORD.exec(record);
  if (!match) return null;
  const [, filePath = '', date = '', type = ''] = match;
  return {
    path: filePath,
    mtime: readDate(date),
    folder: type === 'public.folder',
  };
}

/** The same, of a record that also says when the file was last opened and
 *  when it came to its folder. */
export function parseRecentRecord(record: string): RecentFile | null {
  const match = RECENT_RECORD.exec(record);
  if (!match) return null;
  const [, filePath = '', date = '', type = '', used = '', added = ''] = match;
  return {
    path: filePath,
    mtime: readDate(date),
    folder: type === 'public.folder',
    used: readDate(used),
    added: readDate(added),
  };
}

/** Whether a found file is one a person would look for: not in ~/Library
 *  (unless asked for), a node_modules, the Trash or an app's insides, and
 *  not an app, which has a row of its own. */
export function isListed(
  filePath: string,
  home: string,
  library: boolean,
): boolean {
  return (
    (library || !filePath.startsWith(path.join(home, 'Library') + path.sep)) &&
    !filePath.includes('/node_modules/') &&
    !filePath.startsWith(path.join(home, '.Trash') + path.sep) &&
    !filePath.includes('.app/') &&
    !filePath.endsWith('.app')
  );
}

/** A found file as a row. Its folder is shown with ~ for home. */
export function fileItem(file: FoundFile, home: string): LauncherItem {
  const title = path.basename(file.path);
  const dir = path.dirname(file.path);
  const inHome = dir === home || dir.startsWith(home + path.sep);
  return {
    id: `file:${file.path}`,
    source: 'file',
    title,
    subtitle: inHome ? `~${dir.slice(home.length)}` : dir,
    ...(file.folder ? { folder: true } : { kind: kindOf(title) }),
    actions: [...ITEM_ACTIONS.file],
  };
}

/** How files rank among themselves: by name, then how lately they changed. */
function scoreFile(
  name: string,
  item: LauncherItem,
  mtime: number | null,
  now: number,
): number {
  const age = mtime === null ? Infinity : Math.max(0, now - mtime);
  return (
    matchQuality(name, item) + RECENCY_WEIGHT * 2 ** (-age / RECENCY_HALF_LIFE)
  );
}

/** Whether Spotlight says it isn't indexing the disk home is on. mdutil
 *  can't tell for a folder ("unknown indexing state"), so the data volume
 *  is asked about. */
function spotlightIsOff(): Promise<boolean> {
  return new Promise((resolve) =>
    execFile(
      '/usr/bin/mdutil',
      ['-s', '/System/Volumes/Data'],
      { encoding: 'utf8', timeout: 2000 },
      (_error, stdout) => resolve(/disabled/i.test(stdout)),
    ),
  );
}

export interface FileSearchOptions {
  home?: string;
  now?: () => number;
  debounceMs?: number;
  /** Starts mdfind; a stub in tests. */
  spawn?: (args: string[]) => ChildProcess;
  isOff?: () => Promise<boolean>;
  /** Which found files the person's ignore file lets be listed, as it is
   *  when a search starts. */
  ignore?: () => Promise<KeepsFile>;
  /** What narrows the search: a kind, a date, a folder. */
  filters?: FileFilters;
  /** Offlane's own index of files, when it is on: what it lists whose
   *  name or folders have the words typed, inside `within` if given. Its
   *  files are merged with Spotlight's, each path once. */
  indexed?: (text: string, within: string | null) => FoundFile[];
}

/** The ignore file's say, for one search; everything is listed when there
 *  is none or it can't be read. */
export const ignoreOf = (options: FileSearchOptions): Promise<KeepsFile> =>
  options.ignore?.().catch((): KeepsFile => () => true) ??
  Promise.resolve<KeepsFile>(() => true);

/** Where a search looks and whether ~/Library's files are listed: a folder
 *  asked for by a filter is looked in instead, even one in ~/Library. */
export function placeOf(
  wanted: { dir: string; library: boolean },
  home: string,
  filters: FileFilters,
): { dir: string; library: boolean } {
  const library = path.join(home, 'Library');
  const { folder } = filters;
  if (!folder) return wanted;
  return {
    dir: folder,
    library: wanted.library || folder === library || isInside(folder, library),
  };
}

const startMdfind = (args: string[]) =>
  spawnChild('/usr/bin/mdfind', args, {
    stdio: ['ignore', 'pipe', 'ignore'],
  });

/**
 * Runs mdfind to its end and gives what it found, read by `parse`: at most
 * MAX_READ records that `keep` passes, in no more than `timeoutMs`. When
 * `signal` aborts mdfind is killed, and what was read so far is given.
 */
export function readFound<File>(
  args: string[],
  signal: AbortSignal,
  parse: (record: string) => File | null,
  keep: (file: File) => boolean,
  {
    spawn = startMdfind,
    timeoutMs = TIMEOUT_MS,
  }: Pick<FileSearchOptions, 'spawn'> & { timeoutMs?: number } = {},
): Promise<File[]> {
  return new Promise((resolve) => {
    const found: File[] = [];
    const child = spawn(args);
    const splitter = new NulSplitter();
    const stop = () => stopChild(child);
    const limit = setTimeout(stop, timeoutMs);
    const end = () => {
      clearTimeout(limit);
      signal.removeEventListener('abort', stop);
      resolve(found);
    };
    signal.addEventListener('abort', stop);
    if (signal.aborted) stop();
    child.on('error', end);
    child.on('close', end);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (signal.aborted || found.length >= MAX_READ) return;
      for (const record of splitter.push(chunk)) {
        const file = parse(record);
        if (!file || !keep(file)) continue;
        found.push(file);
        if (found.length >= MAX_READ) {
          stop();
          break;
        }
      }
    });
  });
}

/** What the index lists for a search; none when it is off, or can't be
 *  read: Spotlight still answers. */
function indexedFiles(
  options: FileSearchOptions,
  text: string,
  within: string | null,
): FoundFile[] {
  try {
    return options.indexed?.(text, within) ?? [];
  } catch (error) {
    console.warn('[launcher] The file index couldn’t be searched:', error);
    return [];
  }
}

/** Files so far (best first, at most MAX_FILES; each answer replaces the
 *  one before), and whether that is all. */
export type EmitFiles = (
  files: { file: FoundFile; scored: ScoredItem }[],
  done: boolean,
  note?: string,
) => void;

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Finds files by name, calling `emit` as they come and once more, with
 * `done`, at the end. When `signal` aborts (the next query, or the panel
 * hiding) mdfind is killed and nothing more is emitted.
 */
export async function searchFiles(
  query: string,
  signal: AbortSignal,
  emit: EmitFiles,
  options: FileSearchOptions = {},
): Promise<void> {
  const {
    home = homedir(),
    now = Date.now,
    debounceMs = DEBOUNCE_MS,
    spawn = startMdfind,
    isOff = spotlightIsOff,
    filters = {},
  } = options;
  if (signal.aborted) return;
  const parsed = parseFileQuery(query, home);
  if (!parsed) {
    emit([], true);
    return;
  }
  const wanted = { ...parsed, ...placeOf(parsed, home, filters) };
  await wait(debounceMs);
  if (signal.aborted) return;
  const keeps = await ignoreOf(options);
  if (signal.aborted) return;

  const found: { file: FoundFile; scored: ScoredItem }[] = [];
  /** Each path found, so that one both Spotlight and the index know of is
   *  listed once. */
  const paths = new Set<string>();
  const take = (file: FoundFile) => {
    if (paths.has(file.path) || !isListed(file.path, home, wanted.library)) {
      return false;
    }
    // mdfind takes a name or a query, never both, so the filters and the
    // ignore file are applied to what it finds.
    if (!keepsFile(file, filters, now()) || !keeps(file)) return false;
    paths.add(file.path);
    const item = fileItem(file, home);
    const score = scoreFile(wanted.name, item, file.mtime, now());
    found.push({ file, scored: { item, score } });
    return true;
  };
  let seen = 0;
  const best = () => {
    found.sort(
      (a, b) =>
        b.scored.score - a.scored.score ||
        a.file.path.localeCompare(b.file.path),
    );
    return found.slice(0, MAX_FILES);
  };

  // The index answers at once, from its own database: what it has goes out
  // before Spotlight's first. It looks only where the search does, but
  // everywhere it lists when that is the whole home folder, as the folders
  // the person added to it are searched too.
  let emitted = 0;
  const within = filters.folder || wanted.library ? wanted.dir : null;
  for (const file of indexedFiles(options, wanted.name, within)) take(file);
  if (found.length > 0) {
    emitted = found.length;
    emit(best(), false);
  }

  await new Promise<void>((resolve) => {
    const child = spawn(mdfindArgs(wanted.name, wanted.dir));
    const splitter = new NulSplitter();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const send = () => {
      timer = null;
      if (signal.aborted || found.length === emitted) return;
      emitted = found.length;
      emit(best(), false);
    };
    const stop = () => stopChild(child);
    const limit = setTimeout(stop, TIMEOUT_MS);
    const end = () => {
      clearTimeout(limit);
      if (timer) clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      resolve();
    };
    signal.addEventListener('abort', stop);
    child.on('error', end);
    child.on('close', end);
    child.stdout?.on('data', (chunk: Buffer) => {
      if (signal.aborted || seen >= MAX_READ) return;
      for (const record of splitter.push(chunk)) {
        const file = parseRecord(record);
        if (!file || !take(file)) continue;
        seen += 1;
        if (seen >= MAX_READ) {
          stop();
          break;
        }
      }
      if (emitted === 0 && found.length >= FIRST_COUNT) {
        if (timer) clearTimeout(timer);
        send();
      } else if (!timer && found.length > emitted) {
        timer = setTimeout(send, emitted === 0 ? FIRST_MS : NEXT_MS);
      }
    });
  });
  if (signal.aborted) return;
  const off = found.length === 0 && (await isOff().catch(() => false));
  if (signal.aborted) return;
  emit(best(), true, off ? SPOTLIGHT_OFF : undefined);
}

/**
 * The files opened lately and what is in Downloads, newest first: what the
 * files view lists before anything is typed. Asked of Spotlight, as a search
 * is, so no folder is opened. One answer, with `done`; nothing once `signal`
 * aborts.
 */
export async function recentFiles(
  signal: AbortSignal,
  emit: EmitFiles,
  options: FileSearchOptions = {},
): Promise<void> {
  const {
    home = homedir(),
    now = Date.now,
    isOff = spotlightIsOff,
    filters = {},
  } = options;
  if (signal.aborted) return;
  const keeps = await ignoreOf(options);
  if (signal.aborted) return;
  const downloads = path.join(home, 'Downloads');
  const place = placeOf({ dir: home, library: false }, home, filters);
  const keep = (file: RecentFile) =>
    isListed(file.path, home, place.library) &&
    keepsFile(file, filters, now()) &&
    keeps(file);
  const read = (dir: string, what: 'used' | 'added') =>
    readFound(recentFilesArgs(dir, what), signal, parseRecentRecord, keep, {
      spawn: options.spawn,
    });
  // Downloads is asked about only where the search reaches it.
  const reaches = place.dir === downloads || isInside(downloads, place.dir);
  const [used, added] = await Promise.all([
    read(place.dir, 'used'),
    reaches ? read(downloads, 'added') : [],
  ]);
  if (signal.aborted) return;
  const files = recentOrder([...used, ...added], downloads, MAX_FILES);
  const off = files.length === 0 && (await isOff().catch(() => false));
  if (signal.aborted) return;
  emit(
    // Scored only to keep this order wherever rows are sorted by score.
    files.map((file, index) => ({
      file,
      scored: {
        item: fileItem(file, home),
        score: 1 - index / (MAX_FILES + 1),
      },
    })),
    true,
    off ? SPOTLIGHT_OFF : undefined,
  );
}

/**
 * The launcher's file search: one at a time, each new query ending the one
 * before. The files handed to the page this show are kept with their paths,
 * so the page names a file by id and main alone decides what that is.
 */
export class FileSearch {
  private running: AbortController | null = null;
  private readonly returned = new Map<string, FoundFile>();
  /** Files moved to the Trash this show: Spotlight may still list them. */
  private readonly gone = new Set<string>();

  constructor(
    private readonly send: (chunk: ResultsChunk) => void,
    private readonly options: FileSearchOptions = {},
  ) {}

  /** Starts a (checked) search; its results go out through `send`. With
   *  `kinds`, only files of those kinds, and never a folder. In the files
   *  view (`view`), filters typed among the words narrow it, and with no
   *  words left the files opened lately and Downloads are listed. */
  search({ requestId, query, kinds }: SearchRequest, view = false): void {
    this.cancel();
    const running = new AbortController();
    this.running = running;
    const fits = (item: LauncherItem) =>
      !kinds ||
      (!item.folder && item.kind !== undefined && kinds.includes(item.kind));
    const { text, filters } = view
      ? parseFileFilters(query, this.options.home ?? homedir())
      : { text: query, filters: {} };
    const options = { ...this.options, filters };
    const emit: EmitFiles = (found, done, note) => {
      const files = found.filter(
        ({ file, scored }) => !this.gone.has(file.path) && fits(scored.item),
      );
      for (const { file, scored } of files) {
        this.returned.set(scored.item.id, file);
      }
      this.send({
        requestId,
        source: 'file',
        items: files.map(({ scored }) => scored),
        done,
        ...(note && { note }),
      });
    };
    void (
      view && !text
        ? recentFiles(running.signal, emit, options)
        : searchFiles(text, running.signal, emit, options)
    ).catch((error) => {
      console.warn('[launcher] File search failed:', error);
      if (running.signal.aborted) return;
      this.send({ requestId, source: 'file', items: [], done: true });
    });
  }

  /** Stops the search under way. */
  cancel(): void {
    this.running?.abort();
    this.running = null;
  }

  /** Whether main handed this file to the page since the panel last hid. */
  has(itemId: string): boolean {
    return this.returned.has(itemId);
  }

  /** The file behind an item main handed the page. */
  lookup(itemId: string): FoundFile | undefined {
    return this.returned.get(itemId);
  }

  /** A file found some other way than by name, for a view's row: it can
   *  then be acted on as one this search handed out can. Whether it may be
   *  listed: not one moved to the Trash this show. */
  admit(file: FoundFile): boolean {
    if (this.gone.has(file.path)) return false;
    this.returned.set(`file:${file.path}`, file);
    return true;
  }

  /** A file just moved to the Trash: it isn't listed again this show. */
  forget(filePath: string): void {
    this.gone.add(filePath);
    this.returned.delete(`file:${filePath}`);
  }

  /** Stops, and forgets what was handed out: the panel has hidden. */
  clear(): void {
    this.cancel();
    this.returned.clear();
    this.gone.clear();
  }
}
