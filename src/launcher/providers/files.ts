// SPDX-License-Identifier: GPL-3.0-or-later
// Files by name, for the launcher's files view ("f ") and a tool picked
// first, found only in Offlane's own file index (../fileIndex/), never by
// Spotlight: its answer is one read of a database on this Mac, a few ms,
// so it goes out at once and whole. With nothing typed, the index's newest
// files are listed. No file is touched to answer: a stat in Desktop,
// Documents or Downloads could make macOS ask the person for permission
// while they type.
//
// Spotlight's mdfind is still how files are found by the words inside them
// (./fileContents.ts) and by when they changed (./recent.ts): what it prints
// is read here. No Electron import, so unit tests can load it.
import { type ChildProcess, spawn as spawnChild } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';

import { ITEM_ACTIONS } from '../../../shared/launcher/commands';
import {
  type FileFilters,
  isInside,
  keepsFile,
  parseFileFilters,
} from '../../../shared/launcher/fileFilters';
import {
  type FileCandidate,
  newestFiles,
  rankFilesSteps,
} from '../../../shared/launcher/fileRank';
import { kindOf } from '../../../shared/launcher/held';
import type {
  LauncherItem,
  ResultsChunk,
  ScoredItem,
  SearchRequest,
} from '../../../shared/launcher/types';
import { stopChild } from '../../signal';
import { nextTurn, runInTurns } from '../turns';
import type { KeepsFile } from './ignore';

/** At most this many files in an answer. */
export const MAX_FILES = 50;
/** How many of the index's newest are read for the files view with
 *  nothing typed: enough that filters and the ignore file leave plenty. */
const NEWEST_READ = 500;

/** How many ranked files are filtered between two turns. */
const FILTER_STEP = 256;

/** mdfind gives files in no useful order, so at most this many are read
 *  of what it finds; then it is stopped. */
const MAX_READ = 2000;
/** An mdfind that takes longer is stopped. */
const TIMEOUT_MS = 5000;

const DATE_ATTR = 'kMDItemFSContentChangeDate';
const TYPE_ATTR = 'kMDItemContentType';

/** One file found, by the index or by mdfind. */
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
 * What to look for and where, or null when there is nothing to look for:
 * the home folder, unless the query begins with ~/Library, whose files are
 * otherwise never listed. Leading dashes, slashes and spaces are dropped,
 * and a query with no letter or digit finds nothing.
 */
export function parseFileQuery(
  query: string,
  home: string,
): { name: string; dir: string; library: boolean } | null {
  const library = /^~\/Library(\/|\s|$)/i.test(query.trim());
  const text = library ? query.trim().slice('~/Library'.length) : query;
  const name = text.replace(/^[\s/-]+/, '').trim();
  if (!/[\p{L}\p{N}]/u.test(name) || name.includes('\0')) return null;
  return { name, dir: library ? path.join(home, 'Library') : home, library };
}

const RECORD = new RegExp(
  `^(/[\\s\\S]*) {3}${DATE_ATTR} = (.*?) {3}${TYPE_ATTR} = (.*?)\\s*$`,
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

/** Offlane's file index, as file search reads it (../fileIndex/host.ts). */
export interface FileIndexSource {
  /** What may match `text`, unranked, inside `within` when given; and
   *  whether more matched than were read. */
  search(
    text: string,
    within: string | null,
  ): { found: FileCandidate[]; capped: boolean };
  /** The newest files, newest first, inside `within` when given. */
  newest(limit: number, within: string | null): FileCandidate[];
  /** The line the files view shows above what was found, if any. */
  note(capped: boolean): string | undefined;
}

export interface FileSearchOptions {
  home?: string;
  now?: () => number;
  /** Starts mdfind, for a search of what is inside files; a stub in
   *  tests. */
  spawn?: (args: string[]) => ChildProcess;
  /** How long typing must pause before a search of what is inside files
   *  starts. */
  debounceMs?: number;
  /** Which found files the person's ignore file lets be listed, as it is
   *  when a search starts. */
  ignore?: () => Promise<KeepsFile>;
  /** What narrows the search: a kind, a date, a folder. */
  filters?: FileFilters;
  /** Offlane's own index of files: the only place names are looked for.
   *  Without it nothing is found. */
  index?: FileIndexSource;
  /** How much Offlane opened a file lately, by its path, for ranking. */
  opened?: (filePath: string) => number;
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

/** Files so far (best first, at most MAX_FILES; each answer replaces the
 *  one before), and whether that is all. */
export type EmitFiles = (
  files: { file: FoundFile; scored: ScoredItem }[],
  done: boolean,
  note?: string,
) => void;

/** Files in their order, as rows: scored only to keep this order wherever
 *  rows are sorted by score. */
const inOrder = (files: readonly FoundFile[], home: string) =>
  files.map((file, index) => ({
    file,
    scored: { item: fileItem(file, home), score: 1 - index / (MAX_FILES + 1) },
  }));

/** A candidate as a found file, with only what a row needs. */
const foundOf = ({ path: filePath, mtime, folder }: FileCandidate) => ({
  path: filePath,
  mtime,
  folder,
});

/**
 * Finds files by name in the index, best first, and answers once, with
 * `done`. The filters, the ignore file and ~/Library are applied to what
 * the index found. Nothing once `signal` aborts.
 */
export async function searchFiles(
  query: string,
  signal: AbortSignal,
  emit: EmitFiles,
  options: FileSearchOptions = {},
): Promise<void> {
  const { home = homedir(), now = Date.now, filters = {}, index } = options;
  if (signal.aborted) return;
  const parsed = parseFileQuery(query, home);
  if (!index || !parsed) {
    emit([], true, index?.note(false));
    return;
  }
  const wanted = placeOf(parsed, home, filters);
  const keeps = await ignoreOf(options);
  // The index is read a turn later, so the next key's search, if it has
  // come, ends this one before it reads anything.
  await nextTurn();
  if (signal.aborted) return;
  // It looks only where the search does, but everywhere it lists when that
  // is the whole home folder, as the folders the person added are searched
  // too.
  const within = filters.folder || wanted.library ? wanted.dir : null;
  const { found, capped } = index.search(parsed.name, within);
  // The index can give thousands: they are ranked and filtered a few
  // hundred at a time, a turn between, so the next key ends this search
  // wherever it has got to.
  const ranked = await runInTurns(
    rankFilesSteps(parsed.name, found, { opened: options.opened, base: home }),
    () => signal.aborted,
  );
  if (!ranked) return;
  const files: FoundFile[] = [];
  for (let i = 0; i < ranked.length; i++) {
    if (i > 0 && i % FILTER_STEP === 0) {
      await nextTurn();
      if (signal.aborted) return;
    }
    const file = ranked[i];
    if (!isListed(file.path, home, wanted.library)) continue;
    if (!keepsFile(file, filters, now()) || !keeps(file)) continue;
    files.push(foundOf(file));
    if (files.length === MAX_FILES) break;
  }
  if (signal.aborted) return;
  emit(inOrder(files, home), true, index.note(capped));
}

/**
 * The index's newest files, newest first: what the files view lists before
 * anything is typed. One answer, with `done`; nothing once `signal`
 * aborts.
 */
export async function newestListed(
  signal: AbortSignal,
  emit: EmitFiles,
  options: FileSearchOptions = {},
): Promise<void> {
  const { home = homedir(), now = Date.now, filters = {}, index } = options;
  if (signal.aborted) return;
  if (!index) {
    emit([], true);
    return;
  }
  const keeps = await ignoreOf(options);
  await nextTurn();
  if (signal.aborted) return;
  const place = placeOf({ dir: home, library: false }, home, filters);
  const files = newestFiles(
    index
      .newest(NEWEST_READ, filters.folder ?? null)
      .filter(
        (file) =>
          isListed(file.path, home, place.library) &&
          keepsFile(file, filters, now()) &&
          keeps(file),
      ),
    MAX_FILES,
  ).map(foundOf);
  emit(inOrder(files, home), true, index.note(false));
}

/**
 * The launcher's file search: one at a time, each new query ending the one
 * before. The files handed to the page this show are kept with their paths,
 * so the page names a file by id and main alone decides what that is.
 */
export class FileSearch {
  private running: AbortController | null = null;
  /** The connection whose search is under way, if one was named. */
  private owner: string | undefined;
  private readonly returned = new Map<string, FoundFile>();
  /** Files moved to the Trash this show: the index may still list them,
   *  until it hears of the move. */
  private readonly gone = new Set<string>();

  constructor(
    private readonly send: (chunk: ResultsChunk) => void,
    private readonly options: FileSearchOptions = {},
  ) {}

  /** Starts a (checked) search; its results go out through `send`. With
   *  `kinds`, only files of those kinds, and never a folder. In the files
   *  view (`view`), filters typed among the words narrow it, with no words
   *  left the index's newest files are listed, and the index's line (how
   *  far its first look is) goes with them. */
  search(
    { requestId, query, kinds }: SearchRequest,
    view = false,
    owner?: string,
  ): void {
    this.cancel();
    const running = new AbortController();
    this.running = running;
    this.owner = owner;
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
        ...(note && view && { note }),
      });
    };
    void (
      view && !text
        ? newestListed(running.signal, emit, options)
        : searchFiles(text, running.signal, emit, options)
    ).catch((error) => {
      console.warn('[launcher] File search failed:', error);
      if (running.signal.aborted) return;
      this.send({ requestId, source: 'file', items: [], done: true });
    });
  }

  /** Stops the search under way. */
  /** Stops the search under way; with `owner`, only if it is that
   *  connection's: one connection's search never ends another's. */
  cancel(owner?: string): void {
    if (owner !== undefined && this.owner !== owner) return;
    this.running?.abort();
    this.running = null;
    this.owner = undefined;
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
