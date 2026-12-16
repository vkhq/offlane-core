// SPDX-License-Identifier: GPL-3.0-or-later
// Disk Tidy's duplicate finder: it looks through the person's own folders
// (never Library) for files that are exact copies, narrowed down by size,
// then a SHA-256 of each file's two ends, then a SHA-256 of all of it, and
// for pictures that look alike, by their difference hash. Each group has
// one suggested to keep. What the person ticks goes to the Trash, never
// deleted, and one of each group always stays. Paths stay here: a client
// names each file by the id this scan gave it. The Trash and the picture
// hash are passed in. No Electron import.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

import {
  blockedText,
  copyKeeperOrder,
  type DuplicateFile,
  type DuplicateGroup,
  type DuplicateKind,
  type DuplicatePage,
  type DuplicatePlace,
  type DuplicatePlaceState,
  type DuplicateReport,
  duplicatePlaces,
  duplicateSize,
  type FileFacts,
  foundText,
  groupTitle,
  isPicture,
  lookInside,
  partialIsWhole,
  partialRanges,
  type PictureFacts,
  pictureKeeperOrder,
  sameSizeSets,
  similarSets,
  SMALLEST_PICTURE,
  spareBytes,
  splitBy,
  tickedFirst,
} from '../../shared/tidy/duplicates';
import { insideHome, listable, movedText } from '../../shared/tidy/rules';
import { type HashPicture, hashPicture } from './pictureHash';

export type { DuplicatePage, DuplicateReport };

/** Most files looked at in one scan: past this the scan says it didn't
 *  see everything, so a huge folder never holds it up for long. */
const MOST_FILES = 500_000;

/** Most pictures compared by how they look in one scan: each is compared
 *  with every other. */
const MOST_PICTURES = 20_000;

/** Most groups in one page, and most files listed in one group: a page
 *  stays well under what one answer may carry. */
export const MOST_GROUPS_PER_PAGE = 20;
export const MOST_FILES_SHOWN = 100;
const MOST_MOVED = 10_000;

export interface DuplicateFinderDeps {
  /** The person's home folder: nothing outside it is ever read or moved. */
  home: string;
  /** The app macOS holds responsible, as Files & Folders names it. */
  appName: string;
  /** Moves a file to the Trash. */
  trash: (file: string) => Promise<void>;
  /** A folder never looked in, with all inside it: the Offlane folder's
   *  `support`, whose files aren't the person's to tidy. */
  leftOut?: () => string | null;
  /** A picture's difference hash; sharp's by default. */
  hashPicture?: HashPicture;
  now?: () => number;
}

/** One file found, with where it is, kept here. */
interface Found extends FileFacts {
  path: string;
  /** The folder it was found in, links resolved: it must still be that
   *  when it is moved. */
  folder: string;
  ino: number;
  width?: number;
  height?: number;
}

/** A group, with each file's id in it. A file in two groups (a copy kept
 *  that also looks like another picture) has an id in each. */
interface Group {
  id: string;
  kind: DuplicateKind;
  files: { id: string; found: Found }[];
}

interface Scan {
  scannedAt: number;
  smallest: number;
  pictures: boolean;
  places: { place: DuplicatePlace; state: DuplicatePlaceState }[];
  whole: boolean;
  groups: Group[];
}

const isErrno = (error: unknown, ...codes: string[]) =>
  codes.includes((error as NodeJS.ErrnoException | null)?.code ?? '');

/** The SHA-256 of a file's parts, or null if it can't be read whole. */
async function hashParts(
  file: string,
  ranges: readonly { start: number; length: number }[],
): Promise<string | null> {
  const handle = await open(file, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const hash = createHash('sha256');
    for (const { start, length } of ranges) {
      const buffer = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        const { bytesRead } = await handle.read(
          buffer,
          read,
          length - read,
          start + read,
        );
        if (bytesRead === 0) return null;
        read += bytesRead;
      }
      hash.update(buffer);
    }
    return hash.digest('hex');
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** The SHA-256 of all of a file, read as a stream, or null if it can't be
 *  read. */
async function hashWhole(file: string): Promise<string | null> {
  try {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
  } catch {
    return null;
  }
}

export class DuplicateFinder {
  private last: Scan | null = null;
  private running: Promise<DuplicateReport> | null = null;
  private scans = 0;
  /** Moves under way, so two never race over the same files. */
  private moving: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: DuplicateFinderDeps) {}

  /**
   * Looks for copies and similar pictures. One scan runs at a time: asked
   * again while one runs, the same answer is given. Every argument is
   * untrusted: places must be those offered, and a smallest size not
   * offered is the default.
   */
  scan(
    options: { places?: unknown; smallest?: unknown; pictures?: unknown } = {},
  ): Promise<DuplicateReport> {
    if (this.running) return this.running;
    let places: DuplicatePlace[];
    try {
      places = duplicatePlaces(options.places);
    } catch (error) {
      return Promise.reject(error);
    }
    const smallest = duplicateSize(options.smallest);
    const pictures = options.pictures !== false;
    this.running = this.read(places, smallest, pictures)
      .then((scan) => {
        this.last = scan;
        return this.reportOf(scan);
      })
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  /** The last scan's answer, as it is after what was moved since; null
   *  before the first. */
  report(): DuplicateReport | null {
    return this.last ? this.reportOf(this.last) : null;
  }

  /**
   * A page of the last scan's groups, of one kind or both, the most space
   * won back first. Every argument is untrusted: an unknown kind or a bad
   * offset is refused.
   */
  groups(
    query: { kind?: unknown; offset?: unknown; limit?: unknown } = {},
  ): DuplicatePage {
    const scan = this.last;
    if (!scan) throw new Error('Nothing has been looked at yet');
    const { kind, offset = 0, limit = MOST_GROUPS_PER_PAGE } = query;
    if (kind !== undefined && kind !== 'same' && kind !== 'similar') {
      throw new Error('There’s no such section');
    }
    if (!Number.isSafeInteger(offset) || (offset as number) < 0) {
      throw new Error('That page isn’t there');
    }
    if (
      !Number.isSafeInteger(limit) ||
      (limit as number) < 1 ||
      (limit as number) > MOST_GROUPS_PER_PAGE
    ) {
      throw new Error('That page is too long');
    }
    const all = scan.groups.filter(
      (group) => kind === undefined || group.kind === kind,
    );
    const start = offset as number;
    const end = start + (limit as number);
    return {
      groups: all.slice(start, end).map((group) => this.shown(group)),
      total: all.length,
      next: end < all.length ? end : null,
    };
  }

  /**
   * Moves the files named, by the ids the last scan gave them, to the
   * Trash. One of each group always stays: where every file of a group is
   * named, none of that group goes. Each file is looked at again first,
   * and so is the one that stays: a file changed or gone since the scan,
   * or whose folder has become a link elsewhere, is left where it is, and
   * nothing goes whose copy can't be found as it was.
   */
  moveToTrash(ids: unknown) {
    if (
      !Array.isArray(ids) ||
      ids.length > MOST_MOVED ||
      !ids.every((id) => typeof id === 'string')
    ) {
      return Promise.reject(new Error('Those can’t be moved'));
    }
    const scan = this.last;
    if (!scan)
      return Promise.reject(new Error('Nothing has been looked at yet'));
    const run = this.moving.then(() => this.move(scan, [...new Set(ids)]));
    this.moving = run.catch(() => undefined);
    return run;
  }

  private async move(scan: Scan, ids: string[]) {
    const home = await this.realHome();
    const byId = new Map<string, Found>();
    for (const group of scan.groups) {
      for (const { id, found } of group.files) byId.set(id, found);
    }
    let left = 0;
    // The files asked for, each once however many groups it is in.
    const asked = new Set<Found>();
    for (const id of ids) {
      const found = byId.get(id);
      if (found) asked.add(found);
      else left += 1;
    }
    // A group whose every file is asked for keeps them all.
    for (const group of scan.groups) {
      if (group.files.every(({ found }) => asked.has(found))) {
        for (const { found } of group.files) {
          if (asked.delete(found)) left += 1;
        }
      }
    }
    let moved = 0;
    let bytes = 0;
    const pending = new Set(asked);
    for (const found of asked) {
      pending.delete(found);
      const groups = scan.groups.filter((group) =>
        group.files.some((one) => one.found === found),
      );
      if (
        home === null ||
        !(await this.unchanged(found, home)) ||
        !(await this.keptCopies(groups, found, pending, home))
      ) {
        left += 1;
        continue;
      }
      try {
        await this.deps.trash(found.path);
      } catch {
        left += 1;
        continue;
      }
      moved += 1;
      bytes += found.bytes;
      this.forget(scan, found);
    }
    return { moved, left, bytes, text: movedText(moved, left, bytes) };
  }

  /** Whether each group a file is in keeps another file, not about to go
   *  and still as it was found, once this one goes. */
  private async keptCopies(
    groups: readonly Group[],
    going: Found,
    pending: ReadonlySet<Found>,
    home: string,
  ): Promise<boolean> {
    for (const group of groups) {
      let kept = false;
      for (const { found } of group.files) {
        if (found === going || pending.has(found)) continue;
        if (await this.unchanged(found, home)) {
          kept = true;
          break;
        }
      }
      if (!kept) return false;
    }
    return true;
  }

  /** Whether a file is still where it was, as it was: the same file, the
   *  same size and time, in the same folder inside the home folder. */
  private async unchanged(found: Found, home: string): Promise<boolean> {
    const stats = await lstat(found.path).catch(() => null);
    if (
      !stats?.isFile() ||
      stats.size !== found.bytes ||
      stats.mtimeMs !== found.modifiedMs ||
      stats.ino !== found.ino
    ) {
      return false;
    }
    const folder = await realpath(path.dirname(found.path)).catch(() => null);
    return folder === found.folder && insideHome(home, found.path);
  }

  /** Takes a file gone from every group it was in, and a group left with
   *  one file from the list. The one suggested to keep is chosen again. */
  private forget(scan: Scan, found: Found) {
    for (const group of scan.groups) {
      group.files = group.files.filter((one) => one.found !== found);
      group.files.sort((a, b) => keeperOrder(group.kind, a.found, b.found));
    }
    scan.groups = scan.groups.filter((group) => group.files.length >= 2);
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** The folder never looked in, as it really is, as the folders walked
   *  are; null when there is none. */
  private async leftOut(): Promise<string | null> {
    let folder: string | null;
    try {
      folder = this.deps.leftOut?.() ?? null;
    } catch {
      folder = null;
    }
    if (folder === null || !path.isAbsolute(folder)) return null;
    return realpath(folder).catch(() => folder);
  }

  /** The home folder with its links resolved; null where it isn't one,
   *  and then nothing is read or moved. */
  private async realHome(): Promise<string | null> {
    if (!path.isAbsolute(this.deps.home)) return null;
    const home = await realpath(this.deps.home).catch(() => null);
    return home !== null && home !== '/' ? home : null;
  }

  private async read(
    places: readonly DuplicatePlace[],
    smallest: number,
    pictures: boolean,
  ): Promise<Scan> {
    const number = (this.scans += 1);
    const scannedAt = this.now();
    const home = await this.realHome();
    const leftOut = await this.leftOut();
    const files: Found[] = [];
    const states: Scan['places'] = [];
    let whole = true;
    let next = 0;
    const key = () => `${number}-${(next += 1)}`;
    for (const place of places) {
      if (home === null) {
        states.push({ place, state: 'empty' });
        continue;
      }
      const read = await this.walk(home, place, files, key, leftOut);
      states.push({ place, state: read.state });
      if (!read.whole) whole = false;
    }

    const same = await this.copies(files, smallest);
    const groups: Group[] = [];
    let ids = 0;
    const group = (kind: DuplicateKind, set: Found[]): Group => ({
      id: `${number}-g${(ids += 1)}`,
      kind,
      files: set
        .sort((a, b) => keeperOrder(kind, a, b))
        .map((found) => ({ id: `${number}-f${(ids += 1)}`, found })),
    });
    for (const set of same) groups.push(group('same', set));

    if (pictures) {
      // A copy that isn't the one suggested to keep is already offered, so
      // it isn't offered again as a similar picture.
      const spare = new Set(
        groups.flatMap(({ files: set }) =>
          set.slice(1).map((one) => one.found),
        ),
      );
      const candidates = files.filter(
        (found) =>
          !spare.has(found) &&
          found.bytes >= SMALLEST_PICTURE &&
          isPicture(found.path),
      );
      if (candidates.length > MOST_PICTURES) whole = false;
      const looked = await this.looks(candidates.slice(0, MOST_PICTURES));
      for (const set of similarSets(looked)) {
        groups.push(
          group(
            'similar',
            set.map(({ found }) => found),
          ),
        );
      }
    }
    groups.sort(
      (a, b) =>
        spareOf(b) - spareOf(a) ||
        (a.kind === b.kind ? 0 : a.kind === 'same' ? -1 : 1),
    );
    return { scannedAt, smallest, pictures, places: states, whole, groups };
  }

  /**
   * Reads one place, every folder in it but those never looked inside,
   * without following links. A place that isn't there, or that is a link
   * to outside the home folder, has nothing; one macOS won't let be read
   * is blocked.
   */
  private async walk(
    home: string,
    place: DuplicatePlace,
    files: Found[],
    key: () => string,
    leftOut: string | null,
  ): Promise<{ state: DuplicatePlaceState; whole: boolean }> {
    let top: string;
    try {
      top = await realpath(path.join(home, place));
      await readdir(top);
    } catch (error) {
      return {
        state: isErrno(error, 'EPERM', 'EACCES') ? 'blocked' : 'empty',
        whole: true,
      };
    }
    if (!insideHome(home, top)) return { state: 'empty', whole: true };
    const kept = (folder: string) =>
      leftOut === null ||
      (folder !== leftOut && !folder.startsWith(`${leftOut}/`));
    if (!kept(top)) return { state: 'empty', whole: true };
    const folders: { folder: string; fromHome: string }[] = [
      { folder: top, fromHome: place },
    ];
    while (folders.length > 0) {
      const { folder, fromHome } = folders.pop() as (typeof folders)[number];
      const entries = await readdir(folder, { withFileTypes: true }).catch(
        () => [],
      );
      entries.sort((a, b) => a.name.localeCompare(b.name, 'en'));
      for (const entry of entries) {
        if (!listable(entry.name)) continue;
        const where = path.join(folder, entry.name);
        const label = `${fromHome}/${entry.name}`;
        if (entry.isDirectory()) {
          if (lookInside(entry.name, label) && kept(where)) {
            folders.push({ folder: where, fromHome: label });
          }
          continue;
        }
        if (!entry.isFile()) continue;
        if (files.length >= MOST_FILES) return { state: 'found', whole: false };
        const stats = await lstat(where).catch(() => null);
        if (!stats?.isFile() || !insideHome(home, where)) continue;
        files.push({
          key: key(),
          label: `~/${label}`,
          bytes: stats.size,
          modifiedMs: stats.mtimeMs,
          createdMs: stats.birthtimeMs,
          inode: `${stats.dev}:${stats.ino}`,
          ino: stats.ino,
          path: where,
          folder,
        });
      }
    }
    return { state: 'found', whole: true };
  }

  /** The sets of exact copies: by size, then by the hash of each one's
   *  ends, then by the hash of all of it. */
  private async copies(files: Found[], smallest: number): Promise<Found[][]> {
    const sets: Found[][] = [];
    for (const bySize of sameSizeSets(files, smallest)) {
      const partial = new Map<Found, string | null>();
      for (const found of bySize) {
        partial.set(
          found,
          await hashParts(found.path, partialRanges(found.bytes)),
        );
      }
      for (const byEnds of splitBy(
        bySize,
        (found) => partial.get(found) ?? null,
      )) {
        if (partialIsWhole(byEnds[0].bytes)) {
          sets.push(byEnds);
          continue;
        }
        const full = new Map<Found, string | null>();
        for (const found of byEnds)
          full.set(found, await hashWhole(found.path));
        sets.push(...splitBy(byEnds, (found) => full.get(found) ?? null));
      }
    }
    return sets;
  }

  /** Each picture's hash and size; those that can't be read are left out. */
  private async looks(
    candidates: Found[],
  ): Promise<(PictureFacts & { found: Found })[]> {
    const hash = this.deps.hashPicture ?? hashPicture;
    const looked: (PictureFacts & { found: Found })[] = [];
    for (const found of candidates) {
      const facts = await hash(found.path).catch(() => null);
      if (!facts) continue;
      found.width = facts.width;
      found.height = facts.height;
      looked.push({
        key: found.key,
        hash: facts.hash,
        width: facts.width,
        height: facts.height,
        bytes: found.bytes,
        modifiedMs: found.modifiedMs,
        found,
      });
    }
    return looked;
  }

  /** A group as the list shows it: its first files, the first suggested
   *  to keep. */
  private shown(group: Group): DuplicateGroup {
    const files: DuplicateFile[] = group.files
      .slice(0, MOST_FILES_SHOWN)
      .map(({ id, found }, at) => ({
        id,
        label: found.label,
        bytes: found.bytes,
        modifiedAt: found.modifiedMs,
        keep: at === 0,
        ticked: tickedFirst(group.kind, at === 0),
        ...(group.kind === 'similar' &&
        found.width !== undefined &&
        found.height !== undefined
          ? { width: found.width, height: found.height }
          : {}),
      }));
    return {
      id: group.id,
      kind: group.kind,
      title: groupTitle(group.kind, group.files.length),
      count: group.files.length,
      bytes: group.files.reduce((total, { found }) => total + found.bytes, 0),
      spareBytes: spareOf(group),
      files,
    };
  }

  private reportOf(scan: Scan): DuplicateReport {
    const tally = (kind: DuplicateKind) => {
      const groups = scan.groups.filter((group) => group.kind === kind);
      return {
        groups: groups.length,
        files: groups.reduce((total, { files }) => total + files.length, 0),
        spareBytes: groups.reduce((total, group) => total + spareOf(group), 0),
      };
    };
    const same = tally('same');
    const similar = tally('similar');
    return {
      scannedAt: scan.scannedAt,
      smallest: scan.smallest,
      pictures: scan.pictures,
      places: scan.places.map((one) => ({ ...one })),
      same,
      similar,
      whole: scan.whole,
      text: foundText(same, similar),
      blocked: blockedText(this.deps.appName, scan.places),
    };
  }
}

/** What keeping only the first of a group wins back. */
const spareOf = (group: Group) =>
  spareBytes(group.files.map(({ found }) => found));

/** The order a group's files are suggested to keep in. */
function keeperOrder(kind: DuplicateKind, a: Found, b: Found): number {
  if (kind === 'same') return copyKeeperOrder(a, b);
  return pictureKeeperOrder(pictureFacts(a), pictureFacts(b));
}

const pictureFacts = (found: Found): PictureFacts => ({
  key: found.key,
  hash: '',
  width: found.width ?? 0,
  height: found.height ?? 0,
  bytes: found.bytes,
  modifiedMs: found.modifiedMs,
});
