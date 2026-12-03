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
import { kindOf } from '../../../shared/launcher/held';
import { matchQuality } from '../../../shared/launcher/rank';
import type {
  LauncherItem,
  ResultsChunk,
  ScoredItem,
  SearchRequest,
} from '../../../shared/launcher/types';
import { stopChild } from '../../signal';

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

/** One mdfind record: the path, then its date and type ("(null)" if
 *  unknown). */
export function parseRecord(record: string): FoundFile | null {
  const match = RECORD.exec(record);
  if (!match) return null;
  const [, filePath = '', date = '', type = ''] = match;
  const time = Date.parse(
    date.replace(/^(\S+) (\S+) ([+-]\d\d)(\d\d)$/, '$1T$2$3:$4'),
  );
  return {
    path: filePath,
    mtime: Number.isFinite(time) ? time : null,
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
    spawn = (args) =>
      spawnChild('/usr/bin/mdfind', args, {
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    isOff = spotlightIsOff,
  } = options;
  if (signal.aborted) return;
  const wanted = parseFileQuery(query, home);
  if (!wanted) {
    emit([], true);
    return;
  }
  await wait(debounceMs);
  if (signal.aborted) return;

  const found: { file: FoundFile; scored: ScoredItem }[] = [];
  let seen = 0;
  const best = () => {
    found.sort(
      (a, b) =>
        b.scored.score - a.scored.score ||
        a.file.path.localeCompare(b.file.path),
    );
    return found.slice(0, MAX_FILES);
  };

  await new Promise<void>((resolve) => {
    const child = spawn(mdfindArgs(wanted.name, wanted.dir));
    const splitter = new NulSplitter();
    let emitted = 0;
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
        if (!file || !isListed(file.path, home, wanted.library)) continue;
        const item = fileItem(file, home);
        const score = scoreFile(wanted.name, item, file.mtime, now());
        found.push({ file, scored: { item, score } });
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
   *  `kinds`, only files of those kinds, and never a folder. */
  search({ requestId, query, kinds }: SearchRequest): void {
    this.cancel();
    const running = new AbortController();
    this.running = running;
    const fits = (item: LauncherItem) =>
      !kinds ||
      (!item.folder && item.kind !== undefined && kinds.includes(item.kind));
    void searchFiles(
      query,
      running.signal,
      (found, done, note) => {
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
      },
      this.options,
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
