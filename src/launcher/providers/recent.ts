// SPDX-License-Identifier: GPL-3.0-or-later
// Just Now: the screenshot or download made in the last two minutes, one
// key away as the launcher shows. Off until the person turns it on, and
// until then nothing is asked of the disk. It asks Spotlight, as file
// search does, so no folder is opened (which could make macOS ask for
// permission), and it gives up after half a second, so the panel never
// waits for it. No Electron import, so unit tests can load it.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

import { ITEM_ACTIONS } from '../../../shared/launcher/commands';
import { kindOf } from '../../../shared/launcher/held';
import type { LauncherItem } from '../../../shared/launcher/types';
import { type FoundFile, NulSplitter, parseRecord } from './files';
import type { KeepsFile } from './ignore';

/** How long Spotlight is given: past that, there is no row this show. */
export const RECENT_MS = 500;

/** How new a file must be: changed in the last two minutes. */
export const JUST_NOW_MS = 120_000;

/** What a download still under way is called by browsers. */
const UNFINISHED = /\.(crdownload|download|part)$/i;

const DATE_ATTR = 'kMDItemFSContentChangeDate';

/** mdfind's arguments, as an array: there is no shell. Files changed in
 *  the last two minutes, in these folders. */
export const recentArgs = (dirs: readonly string[]): string[] => [
  '-0',
  '-attr',
  DATE_ATTR,
  '-attr',
  'kMDItemContentType',
  ...dirs.flatMap((dir) => ['-onlyin', dir]),
  `${DATE_ATTR} >= $time.now(-${JUST_NOW_MS / 1000})`,
];

/** Runs mdfind with these arguments until `signal` aborts, answering with
 *  what it printed; a fake in tests. */
export type RunSpotlight = (
  args: string[],
  signal: AbortSignal,
) => Promise<Buffer>;

export const runMdfind: RunSpotlight = (args, signal) =>
  new Promise((resolve, reject) =>
    execFile(
      '/usr/bin/mdfind',
      args,
      { signal, encoding: 'buffer', maxBuffer: 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    ),
  );

/**
 * The newest file of those found that is a finished file, not hidden, in
 * one of `dirs` itself (not a subfolder), and changed within JUST_NOW_MS
 * of `now`; null if none is.
 */
export function newestFile(
  found: readonly FoundFile[],
  dirs: readonly string[],
  now: number,
): FoundFile | null {
  let best: FoundFile | null = null;
  for (const file of found) {
    const name = path.basename(file.path);
    if (file.folder || file.mtime === null) continue;
    if (name.startsWith('.') || UNFINISHED.test(name)) continue;
    if (!dirs.includes(path.dirname(file.path))) continue;
    if (now - file.mtime > JUST_NOW_MS || file.mtime - now > 60_000) continue;
    if (!best || (best.mtime ?? 0) < file.mtime) best = file;
  }
  return best;
}

export interface RecentDeps {
  /** Whether Just Now is turned on (Settings › Launcher). */
  on: () => boolean;
  /** The folders looked in: Downloads, and where screenshots are saved. */
  dirs: () => Promise<string[]>;
  run?: RunSpotlight;
  /** Which found files the person's ignore file lets be listed. */
  ignore?: () => Promise<KeepsFile>;
  now?: () => number;
  /** A row's id; random, so it says nothing of the file. */
  newId?: () => string;
}

export class RecentFiles {
  /** The file behind the row handed out this show. */
  private handed: { id: string; file: FoundFile } | null = null;
  /** Which look is the latest: an older one answering late is dropped. */
  private turn = 0;

  constructor(private readonly deps: RecentDeps) {}

  /** The row for the file made just now, if Just Now is on and there is
   *  one, within RECENT_MS; null otherwise. */
  async look(): Promise<LauncherItem | null> {
    const turn = ++this.turn;
    this.handed = null;
    if (!this.deps.on()) return null;
    // Given half a second in all, whatever is still to answer.
    const stop = new AbortController();
    const { signal } = stop;
    const timer = setTimeout(() => stop.abort(), RECENT_MS);
    const stopped = new Promise<never>((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(new Error('Too slow'))),
    );
    stopped.catch(() => {});
    try {
      const dirs = await Promise.race([this.deps.dirs(), stopped]);
      if (dirs.length === 0 || signal.aborted) return null;
      const output = await Promise.race([
        (this.deps.run ?? runMdfind)(recentArgs(dirs), signal),
        stopped,
      ]);
      if (turn !== this.turn || signal.aborted) return null;
      // Not one the person's ignore file names: it is left out here as it
      // is from every search.
      const keeps = (await this.deps.ignore?.()) ?? (() => true);
      if (turn !== this.turn || signal.aborted) return null;
      const found = new NulSplitter()
        .push(Buffer.concat([output, Buffer.from([0])]))
        .flatMap((record) => parseRecord(record) ?? [])
        .filter(keeps);
      const file = newestFile(found, dirs, (this.deps.now ?? Date.now)());
      if (!file) return null;
      const id = `file:now-${(this.deps.newId ?? randomId)()}`;
      this.handed = { id, file };
      const name = path.basename(file.path);
      return {
        id,
        source: 'file',
        title: `Just now: ${name}`,
        subtitle: path.basename(path.dirname(file.path)),
        kind: kindOf(name),
        actions: [...ITEM_ACTIONS.file],
      };
    } catch {
      // Spotlight slow, off, or not there: no row this time.
      return null;
    } finally {
      clearTimeout(timer);
      // Whatever is still running for it stops.
      stop.abort();
    }
  }

  /** Whether this row was handed to the page this show. */
  has(itemId: string): boolean {
    return this.handed?.id === itemId;
  }

  /** The file behind the row handed out. */
  lookup(itemId: string): FoundFile | undefined {
    return this.handed?.id === itemId ? this.handed.file : undefined;
  }

  /** The panel hid: what was handed out can't be named again. */
  clear(): void {
    this.turn += 1;
    this.handed = null;
  }
}

const randomId = () => randomBytes(9).toString('base64url');

/** Where macOS saves screenshots, as `defaults` says; the Desktop where it
 *  says nothing. A path that isn't absolute is taken as from home. */
export function screenshotsFolder(said: string | null, home: string): string {
  const text = said?.trim() ?? '';
  if (!text) return path.join(home, 'Desktop');
  const expanded = text.startsWith('~') ? path.join(home, text.slice(1)) : text;
  return path.isAbsolute(expanded)
    ? path.normalize(expanded).replace(/\/+$/, '') || '/'
    : path.join(home, expanded);
}
