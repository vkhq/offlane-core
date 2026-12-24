// SPDX-License-Identifier: GPL-3.0-or-later
// Recipes shown in Finder's right-click menu: the one owner of the Quick
// Actions Offlane writes in ~/Library/Services. Whether a recipe is shown
// there is the folder itself, so nothing else keeps it: a bundle is
// Offlane's only while its files are exactly as written for its recipe
// (see shared/recipes/quickAction.ts), and only such a bundle is renamed or
// removed, file by file, never a folder whole. One the person made, or
// changed since, is never touched, nor is anything reached through a link.
//
// No Electron import, so unit tests load it on a temporary folder.
import {
  lstat,
  mkdir,
  open,
  readdir,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import {
  MAX_INFO_BYTES,
  QUICK_ACTION_EXTENSION,
  QUICK_ACTION_FILES,
  quickActionFiles,
  quickActionFolder,
  readQuickAction,
} from '../../shared/recipes/quickAction';
import { isRecipeId } from '../../shared/recipes/types';
import { lastWrite } from '../storage/lastWrites';

/** How many names are tried for a new Quick Action before giving up. */
const MAX_TRIES = 50;

/** The most folders looked at in ~/Library/Services. */
const MAX_ENTRIES = 2000;

export interface FinderActionsDeps {
  /** ~/Library/Services. */
  dir: string;
  /** Has macOS read its Quick Actions again, so the menu follows at once:
   *  `pbs -update` on a Mac, nothing in tests. Never waited on to fail. */
  refresh?: () => Promise<void>;
}

/** One of Offlane's Quick Actions: its folder, recipe and name. */
interface Found {
  folder: string;
  id: string;
  name: string;
}

/** A recipe as the menu shows it. */
export interface Shown {
  id: string;
  name: string;
}

export class FinderActions {
  /** Every change waits for the one before, so two never overlap. */
  private turn: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: FinderActionsDeps) {}

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const done = this.turn.then(work);
    this.turn = done.catch(() => {});
    return done;
  }

  /** Resolves once every change asked for is written, as the core quits. */
  written(): Promise<void> {
    return lastWrite(() => this.turn);
  }

  /** The recipes shown in Finder now, by id. */
  shown(): Promise<string[]> {
    return this.inTurn(async () => [
      ...new Set((await this.found()).map(({ id }) => id)),
    ]);
  }

  /**
   * Shows a recipe in Finder's menu under its name, or stops showing it.
   * Shown already under another name, it is shown under this one instead.
   */
  set(recipe: Shown, on: boolean): Promise<void> {
    if (!isRecipeId(recipe.id)) throw new Error('Not a recipe');
    return this.inTurn(async () => {
      const mine = (await this.found()).filter(({ id }) => id === recipe.id);
      const keep = on ? mine.find(({ name }) => name === recipe.name) : null;
      for (const found of mine) {
        if (found !== keep) await this.remove(found);
      }
      if (on && !keep) await this.write(recipe);
      await this.changed(mine.length > 0 || on);
    });
  }

  /**
   * Follows the recipes kept: one deleted is taken out of the menu, and one
   * renamed is shown under its new name. Called only with every recipe
   * kept, read whole: a list that couldn't be read is never passed.
   */
  sync(recipes: readonly Shown[]): Promise<void> {
    return this.inTurn(async () => {
      const kept = new Map(recipes.map((recipe) => [recipe.id, recipe.name]));
      let changed = false;
      for (const found of await this.found()) {
        const name = kept.get(found.id);
        if (name === found.name) continue;
        await this.remove(found);
        if (name !== undefined) await this.write({ id: found.id, name });
        changed = true;
      }
      await this.changed(changed);
    });
  }

  /** Takes every recipe out of Finder's menu: as Offlane is uninstalled. */
  removeAll(): Promise<void> {
    return this.sync([]);
  }

  private async changed(changed: boolean): Promise<void> {
    if (!changed || !this.deps.refresh) return;
    await this.deps.refresh().catch((error) => {
      console.warn('[recipes] Finder’s menu wasn’t read again:', error);
    });
  }

  /** Offlane's Quick Actions in the folder, each exactly as written. */
  private async found(): Promise<Found[]> {
    let names: string[];
    try {
      names = await readdir(this.deps.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new Error('Finder’s Quick Actions couldn’t be read');
    }
    const found: Found[] = [];
    for (const folder of names.slice(0, MAX_ENTRIES)) {
      if (!folder.endsWith(QUICK_ACTION_EXTENSION)) continue;
      const read = await this.read(folder);
      if (read) found.push({ folder, ...read });
    }
    return found;
  }

  /** A bundle's recipe and name, if it is Offlane's, as written: a real
   *  folder holding only its two files, none of them a link. */
  private async read(folder: string) {
    const where = path.join(this.deps.dir, folder);
    try {
      if (!(await lstat(where)).isDirectory()) return null;
      const top = await readdir(where);
      if (top.length !== 1 || top[0] !== 'Contents') return null;
      const contents = path.join(where, 'Contents');
      if (!(await lstat(contents)).isDirectory()) return null;
      const inside = (await readdir(contents)).sort();
      const expected = QUICK_ACTION_FILES.map((file) => path.basename(file))
        .slice()
        .sort();
      if (inside.join('/') !== expected.join('/')) return null;
      const [info, workflow] = await Promise.all(
        QUICK_ACTION_FILES.map((file) => readSmall(path.join(where, file))),
      );
      if (info === null || workflow === null) return null;
      return readQuickAction(info, workflow);
    } catch {
      return null;
    }
  }

  /** Takes one of Offlane's bundles away, file by file; anything added to
   *  it meanwhile, it is left with. */
  private async remove(found: Found): Promise<void> {
    const where = path.join(this.deps.dir, found.folder);
    // Looked at again just before: it must still be as written.
    const now = await this.read(found.folder);
    if (!now || now.id !== found.id) return;
    for (const file of QUICK_ACTION_FILES) {
      await unlink(path.join(where, file)).catch(() => {});
    }
    await rmdir(path.join(where, 'Contents')).catch(() => {});
    await rmdir(where).catch(() => {});
  }

  /** Writes a new bundle for a recipe, in a folder of its own that wasn't
   *  there: "Name (2)" and on where one is taken. */
  private async write(recipe: Shown): Promise<void> {
    await mkdir(this.deps.dir, { recursive: true });
    const files = quickActionFiles(recipe.id, recipe.name);
    for (let tries = 1; tries <= MAX_TRIES; tries += 1) {
      const where = path.join(
        this.deps.dir,
        quickActionFolder(recipe.name, tries),
      );
      try {
        // Made here and now, or it is someone else's: never written into.
        await mkdir(where);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw new Error('The Quick Action couldn’t be made');
      }
      try {
        await mkdir(path.join(where, 'Contents'));
        for (const [file, text] of Object.entries(files)) {
          await writeFile(path.join(where, file), text, { flag: 'wx' });
        }
        return;
      } catch {
        // Half made: what was written goes, so nothing is left behind.
        for (const file of QUICK_ACTION_FILES) {
          await unlink(path.join(where, file)).catch(() => {});
        }
        await rmdir(path.join(where, 'Contents')).catch(() => {});
        await rmdir(where).catch(() => {});
        throw new Error('The Quick Action couldn’t be made');
      }
    }
    throw new Error('The Quick Action couldn’t be made');
  }
}

/** A file's text if it is a plain file no larger than an Info.plist of
 *  Offlane's would be; null for anything else. */
async function readSmall(file: string): Promise<string | null> {
  const info = await lstat(file);
  if (!info.isFile() || info.size > MAX_INFO_BYTES * 4) return null;
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(MAX_INFO_BYTES * 4 + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_INFO_BYTES * 4) return null;
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close().catch(() => {});
  }
}
