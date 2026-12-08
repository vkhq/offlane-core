// SPDX-License-Identifier: GPL-3.0-or-later
// Disk Tidy's scanner: it reads the places the rules in shared/tidy/rules.ts
// name, inside the home folder only, counts what each thing found takes,
// and moves what the person ticks to the Trash. Nothing is ever deleted
// directly: the Trash is only emptied, and only when asked. Paths stay
// here: a client names each thing by the id this scan gave it, so nothing
// it sends can point anywhere else. The running apps, the Trash and
// emptying it are passed in. No Electron import.
import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

import {
  DEFAULT_DOWNLOAD_AGE,
  downloadAge,
  fullDiskAccessText,
  groupState,
  insideHome,
  itemLabel,
  type KeptApp,
  keptReason,
  listable,
  movable,
  movedText,
  needsFullDiskAccess,
  oldEnough,
  placeLabel,
  TIDY_RULE_IDS,
  TIDY_RULES,
  type TidyGroup,
  type TidyItem,
  type TidyRule,
  type TidyRuleId,
  tickedAtFirst,
  tidyRule,
} from '../../shared/tidy/rules';
import { measure } from '../launcher/features/appRemover';

/** Most entries counted for one thing's size: past this it is said to be
 *  at least what was counted, so one huge folder never holds the scan up
 *  for long. */
const MOST_COUNTED = 200_000;

/** Most things listed in one page, and most moved in one go. */
export const MOST_PER_PAGE = 200;
const MOST_MOVED = 10_000;

export interface DiskTidyDeps {
  /** The person's home folder: nothing outside it is ever read or moved. */
  home: string;
  /** The apps that run now; null where they can't be read, and then
   *  nothing an app may be using is moved. */
  running: () => readonly KeptApp[] | null;
  /** Offlane's own: kept as if always running. */
  own: KeptApp;
  /** The app macOS holds responsible, as Full Disk Access names it. */
  appName: string;
  /** Moves a file or folder to the Trash. */
  trash: (file: string) => Promise<void>;
  /** Empties the Trash, as Finder does. */
  emptyTrash: () => Promise<void>;
  now?: () => number;
}

/** A scan's answer: one group for each rule, and what they add up to. The
 *  things found are read a page at a time with `items`. */
export interface TidyReport {
  scannedAt: number;
  /** The age, in days, Downloads were found older than. */
  downloadAge: number;
  groups: TidyGroup[];
  count: number;
  bytes: number;
  /** What may go now, of that. */
  movableBytes: number;
  /** Said when a private place was kept from the scan; null otherwise. */
  fullDiskAccess: string | null;
}

/** A page of what a scan found, biggest first within each rule. */
export interface TidyPage {
  items: TidyItem[];
  total: number;
  /** Where the next page starts; null at the end. */
  next: number | null;
}

/** What moving to the Trash did. */
export interface TidyMoved {
  moved: number;
  left: number;
  bytes: number;
  text: string;
}

/** One thing found, with where it is, kept here. */
interface Found {
  item: TidyItem;
  path: string;
  /** The folder it was found in, links resolved: it must still be that
   *  when it is moved. */
  folder: string;
}

/** One rule's places, as they were read. */
interface RuleScan {
  rule: TidyRule;
  found: Found[];
  states: ('found' | 'empty' | 'blocked')[];
}

/** A finished scan. */
interface Scan {
  scannedAt: number;
  downloadAge: number;
  rules: RuleScan[];
  /** Every thing found, by id. */
  byId: Map<string, Found>;
}

const isErrno = (error: unknown, ...codes: string[]) =>
  codes.includes((error as NodeJS.ErrnoException | null)?.code ?? '');

export class DiskTidy {
  private last: Scan | null = null;
  private running: Promise<TidyReport> | null = null;
  private scans = 0;
  /** Moves under way, so two never race over the same things. */
  private moving: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: DiskTidyDeps) {}

  /**
   * Reads every rule's places and counts what is there. One scan runs at a
   * time: asked again while one runs, the same answer is given. The age
   * Downloads are found older than is one of those offered, or the
   * default.
   */
  scan(options: { downloadAge?: unknown } = {}): Promise<TidyReport> {
    if (this.running) return this.running;
    const age = downloadAge(options.downloadAge ?? DEFAULT_DOWNLOAD_AGE);
    this.running = this.read(age)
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
  report(): TidyReport | null {
    return this.last ? this.reportOf(this.last) : null;
  }

  /**
   * A page of what the last scan found, for one rule or for all, biggest
   * first within each rule. Every argument is untrusted: an unknown rule
   * or a bad offset is refused.
   */
  items(query: { rule?: unknown; offset?: unknown; limit?: unknown } = {}) {
    const scan = this.last;
    if (!scan) throw new Error('Nothing has been looked at yet');
    const { rule, offset = 0, limit = MOST_PER_PAGE } = query;
    if (rule !== undefined && !TIDY_RULE_IDS.includes(rule as TidyRuleId)) {
      throw new Error('There’s no such section');
    }
    if (!Number.isSafeInteger(offset) || (offset as number) < 0) {
      throw new Error('That page isn’t there');
    }
    if (
      !Number.isSafeInteger(limit) ||
      (limit as number) < 1 ||
      (limit as number) > MOST_PER_PAGE
    ) {
      throw new Error('That page is too long');
    }
    const all = scan.rules
      .filter((one) => rule === undefined || one.rule.id === rule)
      .flatMap((one) => one.found.map(({ item }) => item));
    const start = offset as number;
    const end = start + (limit as number);
    return {
      items: all.slice(start, end),
      total: all.length,
      next: end < all.length ? end : null,
    } satisfies TidyPage;
  }

  /**
   * Moves the things named, by the ids the last scan gave them, to the
   * Trash. Each is looked at again first: one an app has started using
   * since, one that is gone, one whose folder has become a link elsewhere,
   * or a download changed since, is left where it is. Ids from another
   * scan, or of what only ever stays (backups, the Trash), are left too.
   */
  moveToTrash(ids: unknown): Promise<TidyMoved> {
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

  /** Empties the Trash, as Finder does, after which the scan's Trash is
   *  said to be empty. */
  async emptyTrash(): Promise<void> {
    await this.deps.emptyTrash();
    const scan = this.last;
    const trash = scan?.rules.find(({ rule }) => rule.id === 'trash');
    if (!scan || !trash) return;
    for (const { item } of trash.found) scan.byId.delete(item.id);
    trash.found = [];
    trash.states = trash.states.map((state) =>
      state === 'found' ? 'empty' : state,
    );
  }

  private async move(scan: Scan, ids: string[]): Promise<TidyMoved> {
    const home = await this.realHome();
    const now = this.now();
    let moved = 0;
    let left = 0;
    let bytes = 0;
    for (const id of ids) {
      const found = scan.byId.get(id);
      if (!found) {
        left += 1;
        continue;
      }
      const rule = tidyRule(found.item.rule);
      const name = path.basename(found.path);
      // Looked at again: an app may have opened since the scan.
      const kept = keptReason(rule, name, this.apps());
      if (!movable(rule, { kept })) {
        left += 1;
        continue;
      }
      const stats = await lstat(found.path).catch(() => null);
      if (!stats) {
        // Gone already: there is nothing to move, and nothing to say.
        this.forget(scan, found);
        continue;
      }
      if (
        home === null ||
        !(await this.stillThere(found, home)) ||
        (rule.aged &&
          !oldEnough(
            { modifiedMs: stats.mtimeMs, createdMs: stats.birthtimeMs },
            now,
            scan.downloadAge,
          ))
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
      bytes += found.item.bytes;
      this.forget(scan, found);
    }
    return { moved, left, bytes, text: movedText(moved, left, bytes) };
  }

  /** Whether a thing's folder is still where it was, inside the home
   *  folder, with no link swapped in on the way since the scan. */
  private async stillThere(found: Found, home: string): Promise<boolean> {
    const folder = await realpath(path.dirname(found.path)).catch(() => null);
    return (
      folder !== null && folder === found.folder && insideHome(home, found.path)
    );
  }

  private forget(scan: Scan, found: Found) {
    scan.byId.delete(found.item.id);
    for (const one of scan.rules) {
      one.found = one.found.filter((other) => other !== found);
      if (one.found.length === 0) {
        one.states = one.states.map((state) =>
          state === 'found' ? 'empty' : state,
        );
      }
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** The apps to keep things for: those running, and Offlane itself. Null
   *  where the running apps can't be read. */
  private apps(): KeptApp[] | null {
    let running: readonly KeptApp[] | null;
    try {
      running = this.deps.running();
    } catch (error) {
      console.warn('[tidy] The running apps couldn’t be listed:', error);
      running = null;
    }
    return running === null ? null : [...running, this.deps.own];
  }

  /** The home folder with its links resolved; null where it isn't one,
   *  and then nothing is read or moved. */
  private async realHome(): Promise<string | null> {
    if (!path.isAbsolute(this.deps.home)) return null;
    const home = await realpath(this.deps.home).catch(() => null);
    return home !== null && home !== '/' ? home : null;
  }

  private async read(age: number): Promise<Scan> {
    const number = (this.scans += 1);
    const scannedAt = this.now();
    const home = await this.realHome();
    const apps = this.apps();
    const scan: Scan = {
      scannedAt,
      downloadAge: age,
      rules: [],
      byId: new Map(),
    };
    let next = 0;
    for (const rule of TIDY_RULES) {
      const ruleScan: RuleScan = { rule, found: [], states: [] };
      for (const place of rule.places) {
        if (home === null) {
          ruleScan.states.push('empty');
          continue;
        }
        const read = await this.readPlace(home, rule, place, apps, {
          now: scannedAt,
          age,
          id: () => `${number}-${(next += 1)}`,
        });
        ruleScan.states.push(read.state);
        ruleScan.found.push(...read.found);
      }
      ruleScan.found.sort((a, b) => b.item.bytes - a.item.bytes);
      for (const found of ruleScan.found) scan.byId.set(found.item.id, found);
      scan.rules.push(ruleScan);
    }
    return scan;
  }

  /**
   * Reads one place: each thing in it, or, for a rule that takes it
   * whole, the place as one thing. A place that isn't there, or that is a link to outside the home
   * folder, has nothing; one macOS won't let be read is blocked.
   */
  private async readPlace(
    home: string,
    rule: TidyRule,
    place: string,
    apps: readonly KeptApp[] | null,
    at: { now: number; age: number; id: () => string },
  ): Promise<{ state: 'found' | 'empty' | 'blocked'; found: Found[] }> {
    const none = { state: 'empty' as const, found: [] };
    let folder: string;
    try {
      folder = await realpath(path.join(home, place));
    } catch (error) {
      return isErrno(error, 'EPERM', 'EACCES')
        ? { state: 'blocked', found: [] }
        : none;
    }
    if (!insideHome(home, folder)) return none;
    let names: string[];
    try {
      names = (await readdir(folder)).filter(listable);
    } catch (error) {
      return isErrno(error, 'EPERM', 'EACCES')
        ? { state: 'blocked', found: [] }
        : none;
    }
    if (names.length === 0) return none;

    if (rule.whole) {
      const size = await measure(folder, MOST_COUNTED);
      const stats = await lstat(folder).catch(() => null);
      if (!size || !stats) return none;
      const kept = keptReason(rule, path.basename(folder), apps);
      const item: TidyItem = {
        id: at.id(),
        rule: rule.id,
        label: placeLabel(place),
        ...size,
        modifiedAt: stats.mtimeMs,
        kept,
        ticked: tickedAtFirst(rule, { kept }),
      };
      return {
        state: 'found',
        found: [{ item, path: folder, folder: path.dirname(folder) }],
      };
    }

    const found: Found[] = [];
    for (const name of names.sort((a, b) => a.localeCompare(b, 'en'))) {
      const where = path.join(folder, name);
      if (!insideHome(home, where)) continue;
      const stats = await lstat(where).catch(() => null);
      if (!stats) continue;
      if (
        rule.aged &&
        !oldEnough(
          { modifiedMs: stats.mtimeMs, createdMs: stats.birthtimeMs },
          at.now,
          at.age,
        )
      ) {
        continue;
      }
      const size = await measure(where, MOST_COUNTED);
      if (!size) continue;
      const kept = keptReason(rule, name, apps);
      found.push({
        item: {
          id: at.id(),
          rule: rule.id,
          label: itemLabel(place, name),
          ...size,
          modifiedAt: stats.mtimeMs,
          kept,
          ticked: tickedAtFirst(rule, { kept }),
        },
        path: where,
        folder,
      });
    }
    return { state: found.length > 0 ? 'found' : 'empty', found };
  }

  private reportOf(scan: Scan): TidyReport {
    const groups: TidyGroup[] = scan.rules.map(({ rule, found, states }) => {
      const items = found.map(({ item }) => item);
      return {
        rule: rule.id,
        title: rule.title,
        why: rule.why,
        sure: rule.sure,
        action: rule.action,
        state: groupState(states),
        count: items.length,
        bytes: sum(items),
        whole: items.every(({ whole }) => whole),
        movableBytes: sum(items.filter((item) => movable(rule, item))),
      };
    });
    return {
      scannedAt: scan.scannedAt,
      downloadAge: scan.downloadAge,
      groups,
      count: groups.reduce((total, { count }) => total + count, 0),
      bytes: groups.reduce((total, { bytes }) => total + bytes, 0),
      movableBytes: groups.reduce(
        (total, { movableBytes }) => total + movableBytes,
        0,
      ),
      fullDiskAccess: needsFullDiskAccess(groups)
        ? fullDiskAccessText(this.deps.appName)
        : null,
    };
  }
}

const sum = (items: readonly { bytes: number }[]) =>
  items.reduce((total, { bytes }) => total + bytes, 0);
