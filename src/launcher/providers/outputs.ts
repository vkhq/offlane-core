// The files Offlane made lately: finished downloads, and what tools and
// recipes saved. Main already knows them; nothing more is stored. No
// Electron import, so unit tests can load it.
import { statSync } from 'node:fs';
import { homedir } from 'node:os';

import type { FileKind } from '../../../shared/fileKinds';
import { rankScored } from '../../../shared/launcher/rank';
import type { LauncherItem } from '../../../shared/launcher/types';
import { fileItem, type FoundFile } from './files';

/** At most this many are listed… */
export const MAX_OUTPUTS = 20;
/** …and this many before anything is typed. */
export const SUGGESTED_OUTPUTS = 3;

/** An output as a row: as a file's, but known to be Offlane's. */
export const outputItem = (file: FoundFile, home: string): LauncherItem => ({
  ...fileItem(file, home),
  id: `output:${file.path}`,
  source: 'output',
});

/** The newest of these files, by when they last changed. */
export function newestFiles(files: string[], count: number): FoundFile[] {
  return files
    .flatMap((path): (FoundFile & { mtime: number })[] => {
      const info = statSync(path, { throwIfNoEntry: false });
      return info?.isFile()
        ? [{ path, mtime: info.mtimeMs, folder: false }]
        : [];
    })
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, count);
}

/** The recent outputs, looked up once each time the launcher shows. Those
 *  handed to the page are kept, so it names one by id. */
export class Outputs {
  private recent: FoundFile[] | null = null;
  private readonly returned = new Map<string, FoundFile>();

  constructor(
    /** Every file Offlane made that is still there. */
    private readonly savedFiles: () => string[],
    private readonly home = homedir(),
  ) {}

  /** Those whose name matches, best first; all of them for no text, the
   *  newest first. With `kinds`, only those of these kinds. */
  search(text: string, kinds?: readonly FileKind[]): LauncherItem[] {
    const items = this.list()
      .map((file) => outputItem(file, this.home))
      .filter((item) => !kinds || (item.kind && kinds.includes(item.kind)));
    return this.hand(
      text.trim()
        ? rankScored(text, items, undefined, MAX_OUTPUTS).map(
            ({ item }) => item,
          )
        : items,
    );
  }

  /** The newest few, for before anything is typed. */
  suggested(): LauncherItem[] {
    return this.hand(
      this.list()
        .slice(0, SUGGESTED_OUTPUTS)
        .map((file) => outputItem(file, this.home)),
    );
  }

  has(itemId: string): boolean {
    return this.returned.has(itemId);
  }

  /** The file behind an output main handed the page. */
  lookup(itemId: string): FoundFile | undefined {
    return this.returned.get(itemId);
  }

  /** One just moved to the Trash. */
  forget(itemId: string): void {
    this.returned.delete(itemId);
    this.recent = null;
  }

  /** The panel is showing: look again, as more may have been made. Not
   *  when it hides: its page also asks while it is hidden. */
  refresh(): void {
    this.recent = null;
  }

  /** The panel has hidden: what it was handed is forgotten. */
  clear(): void {
    this.recent = null;
    this.returned.clear();
  }

  private hand(items: LauncherItem[]): LauncherItem[] {
    for (const item of items) {
      const file = this.list().find(({ path }) => `output:${path}` === item.id);
      if (file) this.returned.set(item.id, file);
    }
    return items;
  }

  private list(): FoundFile[] {
    this.recent ??= newestFiles(this.savedFiles(), MAX_OUTPUTS);
    return this.recent;
  }
}
