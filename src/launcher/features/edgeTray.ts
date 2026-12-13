// SPDX-License-Identifier: GPL-3.0-or-later
// The Top-Edge Tray, as the launcher's service keeps it: files dropped on
// the top centre of a display are held by where they are, never copied,
// until the person clears the tray. Each time the tray is looked at or used,
// each file is looked for: one moved or renamed is found again by macOS's
// bookmark of it or, in its own folder, by its number on the disk, and one
// gone is taken out.
//
// The one owner of what the tray holds, which EdgeTrayFile keeps sealed
// beside the launcher's database: every change is made in turn, read from
// that file and written back, so nothing is held only in memory, and an
// erased database leaves no tray behind. A face draws the tray from what it
// is told on `launcher:edge-tray` (names, never paths) and carries out the
// effects it is given. Nothing here shows a window. No Electron import, so
// unit tests load it.
import { randomBytes } from 'node:crypto';
import { readdir as readDir, stat as statFile } from 'node:fs/promises';
import path from 'node:path';

import { ITEM_ACTIONS } from '../../../shared/launcher/commands';
import { Confirm } from '../../../shared/launcher/confirm';
import {
  addedNote,
  addToTray,
  chosenItems,
  CLEAR_EDGE_TRAY_COMMAND,
  EDGE_TRAY_COMMAND,
  type EdgeTrayItem,
  type EdgeTrayState,
  type EdgeTrayZone,
  edgeTrayZones,
  type FoundAt,
  isTrayAction,
  isTrayItemId,
  isTrayPath,
  MAX_TRAY_ITEMS,
  nameOf,
  needsSearch,
  readTrayDisplays,
  removeFromTray,
  settleItem,
  settleTray,
  type TrayDisplay,
  trayState,
} from '../../../shared/launcher/edgeTray';
import type { Acted, Effect } from '../../../shared/launcher/effects';
import { kindOf } from '../../../shared/launcher/held';
import type { RunDone, RunResult } from '../../../shared/launcher/types';
import { isRecipeId } from '../../../shared/recipes/types';
import type { LauncherNative } from '../../native/launcher';
import type { EdgeTrayFile } from '../edgeTrayFile';
import { checkPaths } from '../intake';
import type { FoundFile } from '../providers/files';
import type { Views } from '../views';

/** What the disk says of a file: numbers as big ones, as a disk's may not
 *  fit a JavaScript number. */
export interface TrayStat {
  dev: bigint;
  ino: bigint;
  isDirectory(): boolean;
}

export interface EdgeTrayDeps {
  file: Pick<EdgeTrayFile, 'read' | 'write' | 'remove'>;
  native: () => Pick<
    LauncherNative,
    'trayDisplays' | 'fileBookmark' | 'followBookmark' | 'screens'
  > | null;
  /** Tells the faces what the tray holds now. */
  publish: (state: EdgeTrayState) => void;
  /** Holds these files in the launcher, as a drop on its panel would. */
  hold: (paths: string[]) => Promise<unknown>;
  /** Runs a kept recipe, by its id, on these files, as the launcher runs
   *  one: its card, or the form of what it asks at each run, shows there.
   *  Without it, the tray runs no recipe. */
  runRecipe?: (recipeId: string, paths: string[]) => Promise<RunResult>;
  views: Pick<Views, 'push'>;
  stat?: (file: string) => Promise<TrayStat>;
  readdir?: (folder: string) => Promise<string[]>;
  now?: () => number;
  /** An item's id, or a row's: random, so it says nothing of the file. */
  newId?: () => string;
}

/** The most names looked at in a file's folder for it, renamed: past that
 *  the folder is too big to look through each time. */
export const MAX_SIBLINGS = 5000;
/** How many of those are asked of the disk at once. */
const AT_ONCE = 32;

const note = (toast: string): RunDone => ({ kind: 'done', hide: false, toast });

const randomId = () => randomBytes(12).toString('base64url');

const bigStat: NonNullable<EdgeTrayDeps['stat']> = (file) =>
  statFile(file, { bigint: true });

const readNames: NonNullable<EdgeTrayDeps['readdir']> = (folder) =>
  readDir(folder);

/** What the face does once a recipe was asked of the tray: shows the form
 *  of what it asks at each run, or the launcher with its card. A recipe
 *  that couldn't start says why, as an error. */
function recipeEffects(result: RunResult): Effect[] {
  if (result.kind === 'push') {
    return [{ kind: 'pushView', viewId: result.viewId, view: result.view }];
  }
  if (result.kind === 'done' && result.toast && !result.job) {
    throw new Error(result.toast);
  }
  return [{ kind: 'show' }];
}

/** The ids a face sent, which are untrusted: each one the core could have
 *  made, and not too many. */
export function checkTrayIds(ids: unknown): string[] {
  if (
    !Array.isArray(ids) ||
    ids.length > MAX_TRAY_ITEMS ||
    !ids.every(isTrayItemId)
  ) {
    throw new Error('Not files in the tray');
  }
  return ids as string[];
}

export class EdgeTray {
  /** Every change waits for the one before, so two never overlap. */
  private turn: Promise<unknown> = Promise.resolve();
  /** The rows handed to the panel this show, each with its file. */
  private handed = new Map<string, FoundFile>();
  private readonly confirm: Confirm;

  constructor(private readonly deps: EdgeTrayDeps) {
    this.confirm = new Confirm(deps.now);
  }

  /** Runs `work` once every change before it is done. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.turn.then(work);
    this.turn = done.catch(() => {});
    return done;
  }

  private stat(file: string) {
    return (this.deps.stat ?? bigStat)(file);
  }

  /** A file as the disk has it now; null if nothing is there. */
  private async look(file: string): Promise<FoundAt | null> {
    try {
      const info = await this.stat(file);
      return {
        path: file,
        dev: info.dev.toString(),
        ino: info.ino.toString(),
        folder: info.isDirectory(),
      };
    } catch {
      return null;
    }
  }

  /** macOS's bookmark of a file; none where it can't make one. */
  private bookmark(file: string): string | undefined {
    try {
      return this.deps.native()?.fileBookmark?.(file) ?? undefined;
    } catch {
      return undefined;
    }
  }

  /** Where a bookmark leads now, if it is somewhere the tray may keep. */
  private follow(bookmark: string | undefined): string | null {
    if (!bookmark) return null;
    try {
      const led = this.deps.native()?.followBookmark?.(bookmark) ?? null;
      return isTrayPath(led) ? led : null;
    } catch {
      return null;
    }
  }

  /** The file in an item's folder that is still that file, renamed. */
  private async renamed(item: EdgeTrayItem): Promise<FoundAt | null> {
    const folder = path.dirname(item.path);
    let names: string[];
    try {
      names = (await (this.deps.readdir ?? readNames)(folder)).slice(
        0,
        MAX_SIBLINGS,
      );
    } catch {
      return null;
    }
    for (let at = 0; at < names.length; at += AT_ONCE) {
      const looked = await Promise.all(
        names
          .slice(at, at + AT_ONCE)
          .map((name) => this.look(path.join(folder, name))),
      );
      const same = looked.find(
        (one) => one && one.dev === item.dev && one.ino === item.ino,
      );
      if (same) return same;
    }
    return null;
  }

  /** An item as it is now, looked for where it may have gone; null if it
   *  is gone. */
  private async find(item: EdgeTrayItem): Promise<EdgeTrayItem | null> {
    const at = await this.look(item.path);
    if (!needsSearch(item, at)) {
      return settleItem(item, { at, followed: null, renamed: null });
    }
    const led = this.follow(item.bookmark);
    const followed = led ? await this.look(led) : null;
    const found =
      followed && followed.dev === item.dev && followed.ino === item.ino;
    const renamed = found ? null : await this.renamed(item);
    const settled = settleItem(item, { at, followed, renamed });
    if (!settled || settled.path === item.path) return settled;
    // Moved: a bookmark of where it is now, which follows it from there.
    const bookmark = this.bookmark(settled.path) ?? item.bookmark;
    const { bookmark: _old, ...rest } = settled;
    return bookmark ? { ...rest, bookmark } : rest;
  }

  /** What is kept, each file looked for, and kept again if any moved or
   *  went. Only ever called in turn. */
  private async settled(): Promise<EdgeTrayItem[]> {
    const items = await this.deps.file.read();
    if (items.length === 0) return items;
    const found = await Promise.all(items.map((item) => this.find(item)));
    const { items: kept, changed } = settleTray(items, found);
    if (changed) await this.keep(kept);
    return kept;
  }

  /** Keeps these, and tells the faces. */
  private async keep(items: readonly EdgeTrayItem[]): Promise<void> {
    await this.deps.file.write(items);
    this.deps.publish(trayState(items));
  }

  /** What the tray holds, each file looked for first. */
  state(): Promise<EdgeTrayState> {
    return this.inTurn(async () => trayState(await this.settled()));
  }

  /**
   * Puts dropped files in the tray, by where they are, which is untrusted:
   * those that aren't there are left out, and so are those it holds
   * already. Throws if none of them is there. What it then holds, with a
   * note of how many were added, or that it is full.
   */
  add(paths: unknown): Promise<EdgeTrayState & { note?: string }> {
    const given = checkPaths(paths);
    return this.inTurn(async () => {
      const now = (this.deps.now ?? Date.now)();
      const looked = await Promise.all(
        given.map((file) => {
          // Finder names a folder with a slash at its end.
          const plain = file.replace(/\/+$/, '') || '/';
          return isTrayPath(plain) ? this.look(plain) : null;
        }),
      );
      const there = looked.flatMap((one) => one ?? []);
      if (there.length === 0) throw new Error('Couldn’t find those files');
      const items = await this.settled();
      const adding = there.map((found): EdgeTrayItem => {
        const bookmark = this.bookmark(found.path);
        return {
          id: (this.deps.newId ?? randomId)(),
          path: found.path,
          folder: found.folder,
          added: now,
          dev: found.dev,
          ino: found.ino,
          ...(bookmark && { bookmark }),
        };
      });
      const { items: kept, added, left } = addToTray(items, adding);
      if (added > 0) await this.keep(kept);
      const said = addedNote(added, left);
      return { ...trayState(kept), ...(said && { note: said }) };
    });
  }

  /** Takes these out of the tray; the files themselves are left alone. */
  remove(ids: unknown): Promise<EdgeTrayState> {
    const chosen = checkTrayIds(ids);
    return this.inTurn(async () => {
      const items = await this.deps.file.read();
      const kept = removeFromTray(items, chosen);
      if (kept.length !== items.length) await this.keep(kept);
      return trayState(kept);
    });
  }

  /** Empties the tray: nothing of what it held is kept. */
  clear(): Promise<EdgeTrayState> {
    return this.inTurn(async () => {
      await this.deps.file.remove();
      this.handed.clear();
      const empty = trayState([]);
      this.deps.publish(empty);
      return empty;
    });
  }

  /**
   * Does something with the tray's files, or (`ids`) some of them, each
   * looked for first: what the face must then do, as effects. Sending them
   * to a tool holds them in the launcher, which shows with the tools for
   * them. Throws if the tray holds none of them.
   */
  act(action: unknown, ids?: unknown, recipe?: unknown): Promise<Acted<void>> {
    if (!isTrayAction(action)) throw new Error('Not something the tray does');
    // A recipe is named only to be run, and only by its id.
    if ((action === 'recipe') !== (recipe !== undefined)) {
      throw new Error('Not something the tray does');
    }
    const runRecipe = this.deps.runRecipe;
    if (action === 'recipe' && (!isRecipeId(recipe) || !runRecipe)) {
      throw new Error('That recipe isn’t there any more');
    }
    const chosen = ids === undefined ? undefined : checkTrayIds(ids);
    return this.inTurn(async () => {
      const items = chosenItems(await this.settled(), chosen);
      // A recipe works on files: the folders among them are left in the
      // tray as they are.
      const files = (
        action === 'recipe' ? items.filter(({ folder }) => !folder) : items
      ).map(({ path: file }) => file);
      if (files.length === 0) throw new Error('Those files aren’t in the tray');
      let effects: Effect[];
      switch (action) {
        case 'drag':
          effects = [{ kind: 'dragOut', files }];
          break;
        case 'airdrop':
          effects = [{ kind: 'airDrop', files }];
          break;
        case 'reveal':
          effects = [{ kind: 'reveal', paths: files }];
          break;
        case 'open':
          effects = files.map((file): Effect => ({ kind: 'open', path: file }));
          break;
        case 'tool':
          await this.deps.hold(files);
          effects = [{ kind: 'show' }];
          break;
        case 'recipe':
          if (!runRecipe || !isRecipeId(recipe)) {
            throw new Error('That recipe isn’t there any more');
          }
          effects = recipeEffects(await runRecipe(recipe, files));
          break;
      }
      return { value: undefined, effects };
    });
  }

  /** Where the tray opens on each display. Without the native part's
   *  notches, from the displays alone, as if none had one; none at all
   *  without either. */
  zones(): EdgeTrayZone[] {
    const native = this.deps.native();
    let displays: TrayDisplay[] = [];
    try {
      if (native?.trayDisplays) {
        displays = readTrayDisplays(native.trayDisplays());
      } else if (native?.screens) {
        displays = readTrayDisplays(
          native.screens().map(({ id, frame, visible }) => ({
            id,
            frame,
            menuBar: visible.y - frame.y,
            notch: null,
          })),
        );
      }
    } catch (error) {
      console.warn('[launcher] The displays couldn’t be read:', error);
    }
    return edgeTrayZones(displays);
  }

  // ---- In the launcher's panel

  /** Top-Edge Tray, as a view: a row for each file, which does what any
   *  file's row does. */
  view(): Promise<RunResult> {
    return this.inTurn(async () => {
      const items = await this.settled();
      this.handed.clear();
      const rows = items.map((item) => {
        const id = `file:tray-${(this.deps.newId ?? randomId)()}`;
        this.handed.set(id, {
          path: item.path,
          mtime: null,
          folder: item.folder,
        });
        const name = nameOf(item.path);
        return {
          id,
          source: 'file' as const,
          title: name,
          subtitle: nameOf(path.dirname(item.path)),
          ...(item.folder ? { folder: true } : { kind: kindOf(name) }),
          actions: [...ITEM_ACTIONS.file],
        };
      });
      return this.deps.views.push({
        type: 'list',
        title: EDGE_TRAY_COMMAND.title,
        searchPlaceholder:
          rows.length === 0
            ? 'Drag files to the top centre of the screen to keep them here'
            : 'Search the tray',
        sections: [{ title: 'In the Tray', items: rows }],
      });
    });
  }

  /** Whether a row was handed to the panel this show. */
  has(itemId: string): boolean {
    return this.handed.has(itemId);
  }

  /** The file behind a row handed out this show. */
  lookup(itemId: string): FoundFile | undefined {
    return this.handed.get(itemId);
  }

  /** The launcher's database was erased, and the tray's file with it:
   *  the faces are told it is empty, and no row of it can be run. */
  forgotten(): void {
    this.handed.clear();
    this.deps.publish(trayState([]));
  }

  /** The panel hid: the rows handed out can't be named again. */
  hidden(): void {
    this.handed.clear();
  }

  /** Clear Top-Edge Tray, asked for twice. */
  async clearCommand(): Promise<RunDone> {
    const id = CLEAR_EDGE_TRAY_COMMAND.id;
    const second = this.confirm.again(id);
    // One that can't be read now can still be cleared.
    const held = await this.inTurn(() => this.deps.file.read()).then(
      (items) => items.length,
      () => 1,
    );
    if (held === 0) return note('The tray is empty');
    if (!second) {
      this.confirm.note(id);
      return {
        kind: 'done',
        hide: false,
        confirm: true,
        toast: 'Press ↵ again to clear the tray',
      };
    }
    await this.clear();
    return note('Tray cleared');
  }
}
