// SPDX-License-Identifier: GPL-3.0-or-later
// Disk Tidy for apps: apps not opened for the chosen number of months, what
// apps that are gone left in ~/Library, and what starts at login. The rules
// are in shared/tidy/apps.ts; here the disk is read and what the person
// ticks is moved to the Trash, never deleted. Paths stay here: a client
// names each thing by the id this scan gave it, so nothing it sends can
// point anywhere else. The installed apps, how much each is used, the
// running apps, the login items macOS keeps and the Trash are passed in.
// No Electron import.
import { execFile } from 'node:child_process';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import {
  LIBRARY_PLACES,
  type LibraryPlace,
  leftoverLabel,
  type RemovableApp,
} from '../../shared/launcher/leftovers';
import { parsePlist } from '../../shared/launcher/plist';
import {
  agentListable,
  agentText,
  agentTickedAtFirst,
  APP_TIDY_SECTIONS,
  APP_TIDY_SPECS,
  type AppKeptReason,
  appMovable,
  type AppTidyGroup,
  type AppTidyItem,
  type AppTidyMoved,
  type AppTidyPage,
  type AppTidyReport,
  type AppTidySection,
  bundleIdOfEntry,
  checkable,
  DEFAULT_UNUSED_MONTHS,
  isAppTidySection,
  lastOpenedText,
  launchAgentFacts,
  leftByText,
  type LoginItem,
  loginItemsRefusedText,
  loginItemText,
  type OwnApp,
  removedLeftovers,
  stillInUse,
  UNUSED_UNKNOWN_TEXT,
  unusedFor,
  unusedListable,
  unusedMonths,
} from '../../shared/tidy/apps';
import {
  insideHome,
  type KeptApp,
  listable,
  movedText,
  type TidyGroupState,
} from '../../shared/tidy/rules';
import { measure } from '../launcher/features/appRemover';

export type { AppTidyMoved, AppTidyPage, AppTidyReport };

/** Most entries counted for one thing's size, as the rest of Disk Tidy
 *  counts. */
const MOST_COUNTED = 200_000;

/** Most things listed in one page, and most moved in one go. */
export const MOST_APP_ITEMS_PER_PAGE = 200;
const MOST_MOVED = 10_000;

/** Most entries read from one ~/Library folder: past this the rest are
 *  left unlisted. */
const MOST_ENTRIES = 50_000;

/** The largest LaunchAgent plist read: launchd's own are a few KB. */
const MOST_AGENT_BYTES = 256 * 1024;

/** Where user LaunchAgents are, from the home folder. */
const AGENTS = 'Library/LaunchAgents';

/** One installed app, as the app list has it. */
export type InstalledApp = RemovableApp;

/** How much each app has been used, by its path: when it was last opened,
 *  in ms. */
export type AppUses = ReadonlyMap<string, { lastUsed: number }>;

/** What System Events said of the login items: the items, or that macOS
 *  wouldn't let them be read. */
export type LoginItemsAnswer = LoginItem[] | 'refused';

export interface AppTidyDeps {
  /** The person's home folder: nothing outside it is ever read or moved,
   *  apart from apps in /Applications. */
  home: string;
  /** Every app installed, as the app list has it. */
  installed: () => Promise<readonly InstalledApp[]>;
  /** When each app was last opened, as macOS counts it; null where it
   *  can't be read. An app it has no record of has never been opened, as
   *  far as it knows. */
  uses: () => Promise<AppUses | null>;
  /** The apps that run now; null where they can't be read, and then no
   *  app, nor anything an app may be using, is moved. */
  running: () => readonly KeptApp[] | null;
  /** Offlane's own: never listed, nor anything of its own. */
  own: OwnApp;
  /** The app macOS holds responsible, as Automation names it. */
  appName: string;
  /** Of these bundle ids, those Spotlight finds an app for anywhere on
   *  this Mac. Without it only the app list is asked. */
  appsWithIds?: (ids: readonly string[]) => Promise<ReadonlySet<string>>;
  /** The login items System Events lists. Without it none are listed. */
  loginItems?: () => Promise<LoginItemsAnswer>;
  /** When an app came onto this Mac, in ms; null where it can't be told.
   *  Its bundle's birth time by default. */
  addedAt?: (app: string) => Promise<number | null>;
  /** Moves a file or folder to the Trash. */
  trash: (file: string) => Promise<void>;
  now?: () => number;
}

/** One thing found, with where it is and what to look at again before it
 *  is moved, kept here. */
interface Found {
  item: AppTidyItem;
  path: string;
  /** The folder it was found in, links resolved: it must still be that
   *  when it is moved. */
  folder: string;
  /** An unused app, as the app list had it. */
  app?: InstalledApp;
  /** When an unused app was last opened, as it was read. */
  lastUsed?: number | null;
  /** The bundle id of the removed app a leftover is named for. */
  appId?: string;
}

interface SectionScan {
  section: AppTidySection;
  found: Found[];
  state: TidyGroupState;
  note: string | null;
}

interface Scan {
  scannedAt: number;
  months: number;
  sections: SectionScan[];
  byId: Map<string, Found>;
}

const isErrno = (error: unknown, ...codes: string[]) =>
  codes.includes((error as NodeJS.ErrnoException | null)?.code ?? '');

/** When a bundle was made on this Mac: when it was copied here or
 *  installed. */
async function birthTime(app: string): Promise<number | null> {
  const stats = await lstat(app).catch(() => null);
  return stats && stats.birthtimeMs > 0 ? stats.birthtimeMs : null;
}

export class AppTidy {
  private last: Scan | null = null;
  private running: Promise<AppTidyReport> | null = null;
  private scans = 0;
  /** Moves under way, so two never race over the same things. */
  private moving: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: AppTidyDeps) {}

  /**
   * Looks for unused apps, what removed apps left and login items. One
   * scan runs at a time: asked again while one runs, the same answer is
   * given. The months are one of those offered, or the default.
   */
  scan(options: { months?: unknown } = {}): Promise<AppTidyReport> {
    if (this.running) return this.running;
    const months = unusedMonths(options.months ?? DEFAULT_UNUSED_MONTHS);
    this.running = this.read(months)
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
  report(): AppTidyReport | null {
    return this.last ? this.reportOf(this.last) : null;
  }

  /**
   * A page of what the last scan found, for one section or for all,
   * biggest first within each. Every argument is untrusted: an unknown
   * section or a bad offset is refused.
   */
  items(
    query: { section?: unknown; offset?: unknown; limit?: unknown } = {},
  ): AppTidyPage {
    const scan = this.last;
    if (!scan) throw new Error('Nothing has been looked at yet');
    const { section, offset = 0, limit = MOST_APP_ITEMS_PER_PAGE } = query;
    if (section !== undefined && !isAppTidySection(section)) {
      throw new Error('There’s no such section');
    }
    if (!Number.isSafeInteger(offset) || (offset as number) < 0) {
      throw new Error('That page isn’t there');
    }
    if (
      !Number.isSafeInteger(limit) ||
      (limit as number) < 1 ||
      (limit as number) > MOST_APP_ITEMS_PER_PAGE
    ) {
      throw new Error('That page is too long');
    }
    const all = scan.sections
      .filter((one) => section === undefined || one.section === section)
      .flatMap((one) => one.found.map(({ item }) => item));
    const start = offset as number;
    const end = start + (limit as number);
    return {
      items: all.slice(start, end),
      total: all.length,
      next: end < all.length ? end : null,
    };
  }

  /**
   * Moves the things named, by the ids the last scan gave them, to the
   * Trash. Each is looked at again first: an app that is open now or was
   * opened since, a leftover whose app is back, one that is gone, or one
   * whose folder has become a link elsewhere, is left where it is. Ids
   * from another scan, and login items macOS keeps, are left too.
   */
  moveToTrash(ids: unknown): Promise<AppTidyMoved> {
    if (
      !Array.isArray(ids) ||
      ids.length > MOST_MOVED ||
      !ids.every((id) => typeof id === 'string')
    ) {
      return Promise.reject(new Error('Those can’t be moved'));
    }
    const scan = this.last;
    if (!scan) {
      return Promise.reject(new Error('Nothing has been looked at yet'));
    }
    const run = this.moving.then(() => this.move(scan, [...new Set(ids)]));
    this.moving = run.catch(() => undefined);
    return run;
  }

  private async move(scan: Scan, ids: string[]): Promise<AppTidyMoved> {
    const home = await this.realHome();
    const apps = this.apps();
    // Read again only if something asks: what is installed and used may
    // have changed since the scan.
    let known: string[] | null = null;
    let uses: AppUses | null | undefined;
    let moved = 0;
    let left = 0;
    let bytes = 0;
    for (const id of ids) {
      const found = scan.byId.get(id);
      if (!found || home === null) {
        left += 1;
        continue;
      }
      const { item } = found;
      let kept: AppKeptReason = item.kept === 'listed' ? 'listed' : null;
      if (kept === null && item.section === 'unused-apps' && found.app) {
        kept = runningReason(found.app, apps);
        if (kept === null) {
          uses ??= await this.readUses();
          // Opened since the scan, or can't be told now: it stays.
          const lastUsed = uses?.get(found.app.path)?.lastUsed ?? null;
          if (uses === null || lastUsed !== (found.lastUsed ?? null)) {
            left += 1;
            continue;
          }
        }
      }
      if (kept === null && item.section === 'leftovers' && found.appId) {
        if (apps === null) kept = 'apps-unknown';
        else {
          known ??= await this.known(apps);
          if (stillInUse(found.appId, known)) kept = 'running';
        }
      }
      if (!appMovable({ kept })) {
        left += 1;
        continue;
      }
      const stats = await lstat(found.path).catch(() => null);
      if (!stats) {
        // Gone already: there is nothing to move, and nothing to say.
        this.forget(scan, found);
        continue;
      }
      if (!(await this.stillThere(found, home))) {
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
      bytes += item.bytes;
      this.forget(scan, found);
    }
    return { moved, left, bytes, text: movedText(moved, left, bytes) };
  }

  /** Whether a thing's folder is still where it was, with no link swapped
   *  in on the way since the scan: inside the home folder, or, for an
   *  app, where App Remover's rules let it go from. */
  private async stillThere(found: Found, home: string): Promise<boolean> {
    const folder = await realpath(path.dirname(found.path)).catch(() => null);
    if (folder === null || folder !== found.folder) return false;
    if (found.app) {
      return unusedListable(
        { ...found.app, path: found.path },
        this.deps.home,
        this.deps.own,
      );
    }
    return insideHome(home, found.path);
  }

  private forget(scan: Scan, found: Found) {
    scan.byId.delete(found.item.id);
    for (const one of scan.sections) {
      const before = one.found.length;
      one.found = one.found.filter((other) => other !== found);
      if (before > 0 && one.found.length === 0 && one.state === 'found') {
        one.state = 'empty';
      }
    }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** The apps that run now; null where they can't be read. Offlane's own
   *  is kept apart: it is never listed, nor anything named for it. */
  private apps(): KeptApp[] | null {
    let running: readonly KeptApp[] | null;
    try {
      running = this.deps.running();
    } catch (error) {
      console.warn('[tidy] The running apps couldn’t be listed:', error);
      running = null;
    }
    return running === null ? null : [...running];
  }

  private async readUses(): Promise<AppUses | null> {
    try {
      return await this.deps.uses();
    } catch (error) {
      console.warn('[tidy] App use couldn’t be read:', error);
      return null;
    }
  }

  /** Every bundle id something on this Mac still has: the installed apps,
   *  those that run (where they can be read) and Offlane's own. */
  private async known(apps: readonly KeptApp[] | null): Promise<string[]> {
    const installed = await this.deps.installed();
    const ids = [
      ...installed.map(({ bundleId }) => bundleId),
      ...(apps ?? []).map(({ bundleId }) => bundleId),
      this.deps.own.bundleId,
    ];
    return ids.filter((id) => id !== '' && !id.includes('/'));
  }

  /** The home folder with its links resolved; null where it isn't one,
   *  and then nothing is read or moved. */
  private async realHome(): Promise<string | null> {
    if (!path.isAbsolute(this.deps.home)) return null;
    const home = await realpath(this.deps.home).catch(() => null);
    return home !== null && home !== '/' ? home : null;
  }

  private async read(months: number): Promise<Scan> {
    const number = (this.scans += 1);
    const scannedAt = this.now();
    const home = await this.realHome();
    const apps = this.apps();
    let next = 0;
    const id = () => `${number}-${(next += 1)}`;
    const scan: Scan = { scannedAt, months, sections: [], byId: new Map() };
    if (home === null) {
      for (const section of APP_TIDY_SECTIONS) {
        scan.sections.push({ section, found: [], state: 'empty', note: null });
      }
      return scan;
    }
    const agents = await this.readAgents(home, id);
    scan.sections.push(await this.readUnused(apps, months, scannedAt, id));
    scan.sections.push(await this.readLeftovers(home, apps, agents.alive, id));
    scan.sections.push(await this.readLoginItems(agents.section, id));
    for (const one of scan.sections) {
      for (const found of one.found) scan.byId.set(found.item.id, found);
    }
    return scan;
  }

  /** Apps App Remover could remove, not opened for `months`. */
  private async readUnused(
    apps: readonly KeptApp[] | null,
    months: number,
    now: number,
    id: () => string,
  ): Promise<SectionScan> {
    const section: SectionScan = {
      section: 'unused-apps',
      found: [],
      state: 'empty',
      note: null,
    };
    const uses = await this.readUses();
    // With no record of any app opened, every app would look unused.
    if (uses === null || uses.size === 0) {
      section.state = 'blocked';
      section.note = UNUSED_UNKNOWN_TEXT;
      return section;
    }
    const added = this.deps.addedAt ?? birthTime;
    const installed = await this.deps.installed();
    for (const app of installed) {
      if (!unusedListable(app, this.deps.home, this.deps.own)) continue;
      const lastUsed = uses.get(app.path)?.lastUsed ?? null;
      const addedAt = await added(app.path).catch(() => null);
      if (!unusedFor({ lastUsed, addedAt }, now, months)) continue;
      const where = await realpath(app.path).catch(() => null);
      if (where === null) continue;
      const size = await measure(where, MOST_COUNTED);
      if (!size) continue;
      const kept = runningReason(app, apps);
      section.found.push({
        item: {
          id: id(),
          section: 'unused-apps',
          label: app.name,
          detail: lastOpenedText(lastUsed, now),
          ...size,
          kept,
          // Each is the person's to choose: none is ticked at first.
          ticked: false,
        },
        path: where,
        folder: path.dirname(where),
        app,
        lastUsed,
      });
    }
    section.found.sort((a, b) => b.item.bytes - a.item.bytes);
    section.state = section.found.length > 0 ? 'found' : 'empty';
    return section;
  }

  /** What apps that are no longer here left in ~/Library. */
  private async readLeftovers(
    home: string,
    apps: readonly KeptApp[] | null,
    alive: readonly string[],
    id: () => string,
  ): Promise<SectionScan> {
    const section: SectionScan = {
      section: 'leftovers',
      found: [],
      state: 'empty',
      note: null,
    };
    const library = path.join(home, 'Library');
    const listing = new Map<LibraryPlace, string[]>();
    const folders = new Map<LibraryPlace, string>();
    let blocked = false;
    for (const place of LIBRARY_PLACES) {
      const folder = await realpath(path.join(library, place)).catch(
        (error: unknown) => {
          if (isErrno(error, 'EPERM', 'EACCES')) blocked = true;
          return null;
        },
      );
      if (folder === null || !insideHome(home, folder)) continue;
      const names = await readdir(folder).catch((error: unknown) => {
        if (isErrno(error, 'EPERM', 'EACCES')) blocked = true;
        return [] as string[];
      });
      listing.set(place, names.filter(listable).slice(0, MOST_ENTRIES));
      folders.set(place, folder);
    }
    let known = [...alive, ...(await this.known(apps))];
    // Without the running apps, nothing could be told apart from what an
    // open app uses: each is listed, kept.
    const unknown = apps === null;
    // Spotlight may know an app the app list doesn't (one in a folder of
    // its own elsewhere): asked for those that look gone.
    const asked = [
      ...new Set(removedLeftovers(listing, known).map(({ appId }) => appId)),
    ];
    if (asked.length > 0 && this.deps.appsWithIds) {
      const there = await this.deps.appsWithIds(asked).catch((error) => {
        console.warn('[tidy] Spotlight couldn’t be asked for apps:', error);
        return null;
      });
      // If Spotlight can't say, nothing is offered: an app may be there.
      if (there === null) known = [...known, ...asked];
      else known = [...known, ...there];
    }
    for (const leftover of removedLeftovers(listing, known)) {
      // LaunchAgents are listed with the login items, each once.
      if (leftover.place === 'LaunchAgents') continue;
      const folder = folders.get(leftover.place);
      if (folder === undefined) continue;
      const where = path.join(folder, leftover.name);
      if (!insideHome(home, where)) continue;
      const size = await measure(where, MOST_COUNTED);
      if (!size) continue;
      const kept: AppKeptReason = unknown ? 'apps-unknown' : null;
      section.found.push({
        item: {
          id: id(),
          section: 'leftovers',
          label: leftoverLabel(leftover),
          detail: leftByText(leftover.appId),
          ...size,
          kept,
          // Usually safe, but each is looked at first: none is ticked.
          ticked: false,
        },
        path: where,
        folder,
        appId: leftover.appId,
      });
    }
    section.found.sort((a, b) => b.item.bytes - a.item.bytes);
    section.state =
      section.found.length > 0 ? 'found' : blocked ? 'blocked' : 'empty';
    return section;
  }

  /**
   * The user LaunchAgents: each may go to the Trash, and one whose program
   * is gone is ticked. Also the bundle ids of those whose program is still
   * there, so that what they keep is never called a removed app's.
   */
  private async readAgents(
    home: string,
    id: () => string,
  ): Promise<{ section: SectionScan; alive: string[] }> {
    const section: SectionScan = {
      section: 'login-items',
      found: [],
      state: 'empty',
      note: null,
    };
    const alive: string[] = [];
    let folder: string;
    let names: string[];
    try {
      folder = await realpath(path.join(home, AGENTS));
      if (!insideHome(home, folder)) return { section, alive };
      names = (await readdir(folder)).filter(
        (name) => listable(name) && /\.plist$/i.test(name),
      );
    } catch (error) {
      if (isErrno(error, 'EPERM', 'EACCES')) section.state = 'blocked';
      return { section, alive };
    }
    for (const name of names.sort((a, b) => a.localeCompare(b, 'en'))) {
      const where = path.join(folder, name);
      const stats = await lstat(where).catch(() => null);
      if (!stats?.isFile()) continue;
      const text =
        stats.size <= MOST_AGENT_BYTES
          ? await readFile(where, 'utf8').catch(() => null)
          : null;
      const facts = launchAgentFacts(text === null ? null : parsePlist(text));
      if (!agentListable(name, facts, this.deps.own)) continue;
      const missing = checkable(facts?.program ?? null)
        ? (await lstat(facts?.program as string).catch(() => null)) === null
        : null;
      if (missing !== true) {
        for (const one of [facts?.label, name.replace(/\.plist$/i, '')]) {
          const named = one ? bundleIdOfEntry('LaunchAgents', one) : null;
          if (named) alive.push(named);
        }
      }
      section.found.push({
        item: {
          id: id(),
          section: 'login-items',
          label: `~/${AGENTS}/${name}`,
          detail: agentText(facts, missing),
          bytes: stats.size,
          whole: true,
          kept: null,
          ticked: agentTickedAtFirst(missing),
        },
        path: where,
        folder,
      });
    }
    if (section.found.length > 0) section.state = 'found';
    return { section, alive };
  }

  /** Adds the login items macOS keeps in System Settings to the agents:
   *  listed only, as they are removed there. */
  private async readLoginItems(
    section: SectionScan,
    id: () => string,
  ): Promise<SectionScan> {
    if (!this.deps.loginItems) return section;
    const answer = await this.deps.loginItems().catch((error) => {
      console.warn('[tidy] Login items couldn’t be read:', error);
      return null;
    });
    if (answer === 'refused') {
      section.note = loginItemsRefusedText(this.deps.appName);
      if (section.state === 'empty') section.state = 'blocked';
      return section;
    }
    for (const item of answer ?? []) {
      const missing = checkable(item.path)
        ? (await lstat(item.path).catch(() => null)) === null
        : null;
      section.found.push({
        item: {
          id: id(),
          section: 'login-items',
          label: item.name,
          detail: loginItemText(missing),
          bytes: 0,
          whole: true,
          kept: 'listed',
          ticked: false,
        },
        // Never moved: only the agents above are.
        path: '',
        folder: '',
      });
    }
    if (section.found.length > 0) section.state = 'found';
    return section;
  }

  private reportOf(scan: Scan): AppTidyReport {
    const groups: AppTidyGroup[] = scan.sections.map(
      ({ section, found, state, note }) => {
        const spec = APP_TIDY_SPECS.find(({ id }) => id === section);
        const items = found.map(({ item }) => item);
        return {
          section,
          title: spec?.title ?? '',
          why: spec?.why ?? '',
          sure: spec?.sure ?? 'check',
          state,
          note,
          count: items.length,
          bytes: sum(items),
          whole: items.every(({ whole }) => whole),
          movableBytes: sum(items.filter((item) => appMovable(item))),
        };
      },
    );
    return {
      scannedAt: scan.scannedAt,
      months: scan.months,
      groups,
      count: groups.reduce((total, { count }) => total + count, 0),
      bytes: groups.reduce((total, { bytes }) => total + bytes, 0),
      movableBytes: groups.reduce(
        (total, { movableBytes }) => total + movableBytes,
        0,
      ),
    };
  }
}

/** Why an app stays: it runs, or which apps run can't be told. */
function runningReason(
  app: Pick<InstalledApp, 'bundleId' | 'path'>,
  apps: readonly KeptApp[] | null,
): AppKeptReason {
  if (apps === null) return 'apps-unknown';
  const id = app.bundleId.toLowerCase();
  return apps.some(
    (one) =>
      (one.bundleId !== '' && one.bundleId.toLowerCase() === id) ||
      (one.path !== '' && one.path === app.path),
  )
    ? 'running'
    : null;
}

const sum = (items: readonly { bytes: number }[]) =>
  items.reduce((total, { bytes }) => total + bytes, 0);

/** Bundle ids asked of Spotlight in one go. */
const IDS_PER_ASK = 40;

/**
 * Of these bundle ids, those Spotlight finds an application for anywhere
 * on this Mac. Each id is checked to be one before it goes into the query,
 * so nothing else can be put in it.
 */
export async function findAppsWithIds(
  ids: readonly string[],
): Promise<ReadonlySet<string>> {
  const safe = ids.filter((id) => /^[A-Za-z0-9._-]+$/.test(id));
  const found = new Set<string>();
  for (let at = 0; at < safe.length; at += IDS_PER_ASK) {
    const part = safe.slice(at, at + IDS_PER_ASK);
    const query = `kMDItemContentType == 'com.apple.application-bundle' && (${part
      .map((id) => `kMDItemCFBundleIdentifier == '${id}'c`)
      .join(' || ')})`;
    const out = await new Promise<string>((resolve, reject) =>
      execFile(
        '/usr/bin/mdfind',
        ['-attr', 'kMDItemCFBundleIdentifier', query],
        { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 10_000 },
        (error, stdout) => (error ? reject(error) : resolve(stdout)),
      ),
    );
    for (const id of parseFoundIds(out, part)) found.add(id);
  }
  return found;
}

/** Of the ids asked, those `mdfind -attr kMDItemCFBundleIdentifier` names
 *  on a line: "<path>   kMDItemCFBundleIdentifier = <id>". */
export function parseFoundIds(out: string, asked: readonly string[]): string[] {
  const named = new Set<string>();
  for (const line of out.split('\n')) {
    const match = /kMDItemCFBundleIdentifier = "?([^"\s]+)"?\s*$/.exec(line);
    if (match?.[1]) named.add(match[1].toLowerCase());
  }
  return asked.filter((id) => named.has(id.toLowerCase()));
}
