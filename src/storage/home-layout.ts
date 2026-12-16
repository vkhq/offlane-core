// SPDX-License-Identifier: GPL-3.0-or-later
// Home's layout, as the app passes it on, in userData/home-layout.json:
// kept so this Mac's own settings in the Offlane folder hold it even before
// the app passes it on again, and so a layout taken back from the folder
// waits here for the app. This store is the one owner of that file. What
// is passed on, by the app or a folder, is checked field by field
// (shared/folder/homeLayout.ts). No Electron import.
import { rmSync } from 'node:fs';

import type { Fields } from '../../shared/folder/envelope';
import {
  type HomeLayout,
  readHomeLayout,
} from '../../shared/folder/homeLayout';
import { JsonFile } from './json-file';
import { Watchers } from './watchers';

export class HomeLayoutStore {
  private readonly file: JsonFile<unknown>;
  private layout: HomeLayout | null;
  private readonly watchers = new Watchers();

  constructor(private readonly filePath: string) {
    this.file = new JsonFile<unknown>(filePath, 500, { marker: 'v' });
    // A file changed by hand that isn't a layout is as good as none.
    this.layout = readHomeLayout(this.file.read(null));
  }

  /** The layout kept, or null where the app hasn't passed one on. */
  get(): HomeLayout | null {
    return this.layout && structuredClone(this.layout);
  }

  /** The app passes its layout on. Throws, keeping what was kept, if it
   *  isn't one. */
  set(raw: unknown): HomeLayout {
    const layout = readHomeLayout(raw);
    if (!layout) throw new Error('Invalid layout');
    this.keep(layout, false);
    return structuredClone(layout);
  }

  /** As the Offlane folder reads it: the layout kept. */
  read(): HomeLayout | null {
    return this.get();
  }

  /** Takes the layout back from the Offlane folder, for the app to use;
   *  written at once. Throws if it isn't one. */
  takeIn(raw: Fields): void {
    const layout = readHomeLayout(raw);
    if (!layout) throw new Error('Invalid layout');
    this.keep(layout, true);
  }

  /** Forgets the layout, so Home is as it first was (Settings › Storage).
   *  Its file goes too, after any write still waiting, so nothing of the
   *  old one is left behind. */
  clear(): void {
    this.file.flush();
    rmSync(this.filePath, { force: true });
    if (this.layout === null) return;
    this.layout = null;
    this.watchers.tell();
  }

  /** Calls `listener` each time the layout changes; gives what stops it. */
  watch(listener: () => void): () => void {
    return this.watchers.add(listener);
  }

  flush(): void {
    this.file.flush();
  }

  private keep(layout: HomeLayout, now: boolean): void {
    if (JSON.stringify(layout) === JSON.stringify(this.layout)) return;
    this.layout = layout;
    this.file.write(layout);
    if (now) this.file.flush();
    this.watchers.tell();
  }
}
