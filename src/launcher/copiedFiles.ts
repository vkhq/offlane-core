// SPDX-License-Identifier: GPL-3.0-or-later
// Files copied in the last minute, held by themselves as the launcher shows,
// as Finder's selection is: copied in Finder, with another app in front by
// the time the launcher is opened, they are there without ⌘V.
//
// macOS keeps only a count of the clipboard's changes, not when each was
// made. So when the count first changed is noted here, by looking at the
// count alone, never at what is there: told by clipboard history's watcher
// while it runs, and looked at once a second otherwise, only while the
// launcher is on. A copy already there as it is turned on has no known time,
// and isn't held.
//
// Nothing is read of a copy marked as a password, nor of one made in an app
// whose copies are left alone; and nothing about the files is logged. No
// Electron import, so unit tests can load it.
import { type FileKind } from '../../shared/fileKinds';
import { SECRET_MARKERS } from '../../shared/launcher/clipboard';
import type { PasteClipboard } from './pasted';
import { FINDER_BUNDLE_ID, keptSelection } from './providers/finder';
import type { Clock } from './scheduler';

/** How long ago a copy may have been made to be held by itself. */
export const COPIED_FRESH_MS = 60_000;

/** How often the count is looked at while clipboard history isn't watching. */
export const COUNT_LOOK_MS = 1000;

/** The copy on the clipboard: its count, when that was first seen (null if
 *  it was there before anything was noted), and the app in front then. */
export interface Copy {
  count: number;
  at: number | null;
  app: string | null;
}

export interface CopyClockDeps {
  /** The clipboard's change count; null where it can't be had. */
  count: () => number | null;
  /** The bundle id of the app in front; null where it can't be had. */
  frontApp: () => string | null;
  /** Whether clipboard history's watcher looks at the count now, and tells
   *  of it here. */
  watching: () => boolean;
  clock?: Clock;
}

const realClock: Clock = {
  now: Date.now,
  wait: (ms, then) => {
    const timer = setTimeout(then, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

/** When the clipboard last changed, as near as the count can tell. */
export class CopyClock {
  private readonly clock: Clock;
  private running = false;
  private last: Copy | null = null;
  private callOff: (() => void) | null = null;

  constructor(private readonly deps: CopyClockDeps) {
    this.clock = deps.clock ?? realClock;
  }

  now(): number {
    return this.clock.now();
  }

  /** Starts noting, while the launcher is on; what is there now has no
   *  known time. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.last = null;
    this.note();
    this.next();
  }

  /** Stops, and forgets what it noted. */
  stop(): void {
    this.running = false;
    this.callOff?.();
    this.callOff = null;
    this.last = null;
  }

  /** The count as clipboard history's watcher read it. */
  counted(count: number | null): void {
    if (this.running) this.see(count);
  }

  /** Looks at the count now: a copy made a moment before the launcher
   *  shows is timed by this. */
  note(): void {
    if (!this.running) return;
    try {
      this.see(this.deps.count());
    } catch {
      // Not known: nothing is noted.
    }
  }

  /** The copy on the clipboard, as last noted. */
  current(): Copy | null {
    return this.last;
  }

  private see(count: number | null): void {
    if (count === null || count === this.last?.count) return;
    const first = this.last === null;
    let app: string | null = null;
    try {
      app = first ? null : this.deps.frontApp();
    } catch {
      app = null;
    }
    this.last = { count, at: first ? null : this.clock.now(), app };
  }

  private next(): void {
    this.callOff = this.clock.wait(COUNT_LOOK_MS, () => {
      this.callOff = null;
      if (!this.running) return;
      if (!this.deps.watching()) this.note();
      this.next();
    });
  }
}

/**
 * Whether the copy now on the clipboard may be held by itself: its time is
 * known and at most a minute ago; it is the one noted (the count hasn't
 * moved since); it wasn't let go of, used or pasted already; and it was
 * made in an app whose copies aren't left alone, which must be known.
 */
export function copyHeldBySelf(
  copy: Copy | null,
  count: number | null,
  {
    now,
    spent,
    pasted,
    excluded,
  }: {
    now: number;
    /** The count of a copy that was let go of, or used. */
    spent: number | null;
    /** The count of a copy that was pasted. */
    pasted: number | null;
    excluded: (bundleId: string) => boolean;
  },
): boolean {
  if (!copy || copy.at === null || count === null || copy.count !== count) {
    return false;
  }
  const age = now - copy.at;
  if (age < 0 || age > COPIED_FRESH_MS) return false;
  if (count === spent || count === pasted) return false;
  return copy.app !== null && !excluded(copy.app);
}

/** Whether the launcher waits for Finder's answer before holding copied
 *  files: where asking it is on, and Finder is in front or that can't be
 *  told. */
export const waitsForFinder = (finderOn: boolean, front: string | null) =>
  finderOn && (front === null || front === FINDER_BUNDLE_ID);

export interface CopiedFilesDeps {
  clock: Pick<CopyClock, 'note' | 'current' | 'now'>;
  clipboard: Pick<PasteClipboard, 'has' | 'filePaths' | 'changeCount'>;
  /** Whether a copy made in an app, by its bundle id, is left alone. */
  excluded: (bundleId: string) => boolean;
  /** The count of the copy last pasted with ⌘V, if any. */
  pasted: () => number | null;
  /** Whether Finder's answer is waited for (waitsForFinder). */
  waitsForFinder: () => boolean;
  /** Whether nothing is held: only then are copied files held. */
  free: () => boolean;
  /** Holds the files, with the kind of each, as Finder's selection. */
  hold: (paths: string[], kinds?: FileKind[]) => void;
  /** Each file's kind, looked inside where its name can't tell. */
  kindsOf?: (paths: string[]) => Promise<FileKind[]>;
  /** Whether a path is a folder (an app is one too); throws for one that
   *  isn't there. */
  isFolder: (file: string) => Promise<boolean>;
}

/** Whether what is on the clipboard is marked never to be read. If that
 *  can't be told, it is taken to be. */
const concealed = (from: Pick<PasteClipboard, 'has'>) =>
  Promise.all(SECRET_MARKERS.map((marker) => from.has(marker))).then(
    (marks) => marks.some(Boolean),
    () => true,
  );

/** The files gone left out, or none if a folder or an app is among them;
 *  a file that can't be looked at is kept, to be said so as it is used. */
async function filesThere(
  paths: readonly string[],
  isFolder: (file: string) => Promise<boolean>,
): Promise<string[]> {
  const found = await Promise.all(
    paths.map((file) =>
      isFolder(file).then(
        (folder) => (folder ? 'folder' : 'there'),
        (error: unknown) => {
          const code = (error as { code?: unknown } | null)?.code;
          return code === 'ENOENT' || code === 'ENOTDIR' ? 'gone' : 'there';
        },
      ),
    ),
  );
  if (found.includes('folder')) return [];
  return paths.filter((_, at) => found[at] === 'there');
}

/**
 * Holds files copied in the last minute as the launcher shows, where
 * nothing is held already; after Finder's selection, where that is asked
 * and Finder is in front. Each copy is held by itself once only: let go
 * of, used, or pasted, it isn't again, though ⌘V still takes it.
 */
export class CopiedFiles {
  /** Which show a look is for: one that ends after its show is dropped. */
  private show = 0;
  private showing = false;
  /** The count of the copy held by itself now, if one is. */
  private held: number | null = null;
  /** The count of the copy let go of or used. */
  private spent: number | null = null;

  constructor(private readonly deps: CopiedFilesDeps) {}

  /** As the launcher shows, with Finder's look for this show. */
  async look(finder: Promise<unknown>): Promise<void> {
    // Its failure is Finder's own, and is no reason to hold nothing.
    const answered = finder.catch(() => undefined);
    this.clear();
    this.showing = true;
    const show = this.show;
    try {
      this.deps.clock.note();
      // Finder's selection wins; it may hold files meanwhile.
      if (this.deps.waitsForFinder()) await answered;
      if (show !== this.show || !this.deps.free()) return;
      const { clipboard } = this.deps;
      const count = clipboard.changeCount();
      const fresh = copyHeldBySelf(this.deps.clock.current(), count, {
        now: this.deps.clock.now(),
        spent: this.spent,
        pasted: this.deps.pasted(),
        excluded: this.deps.excluded,
      });
      if (!fresh || (await concealed(clipboard))) return;
      // Copied again while the markers were looked for: that copy wasn't.
      if (show !== this.show || clipboard.changeCount() !== count) return;
      const copied = clipboard.filePaths();
      // Too many, or a folder by its path, as for Finder's selection.
      if (keptSelection(copied).length !== copied.length) return;
      const paths = await filesThere(copied, this.deps.isFolder);
      if (paths.length === 0 || show !== this.show) return;
      const kinds = await this.deps.kindsOf?.(paths).catch(() => undefined);
      // Hidden, held something else, or copied something else meanwhile.
      if (show !== this.show || !this.deps.free()) return;
      if (clipboard.changeCount() !== count) return;
      this.deps.hold(paths, kinds);
      this.held = count;
    } catch {
      // Not what was copied, nor where: only that it couldn't be looked at.
      console.warn('[launcher] Copied files couldn’t be looked at');
    }
  }

  /** The panel has hidden: a look under way is dropped. */
  clear(): void {
    this.show += 1;
    this.showing = false;
  }

  /** What was held was let go of: by the person, while the panel shows,
   *  which a copy held by itself isn't held again after; or as it hid. */
  released(): void {
    if (this.showing && this.held !== null) this.spent = this.held;
    this.held = null;
  }

  /** A row was used on what is held. */
  used(): void {
    if (this.held !== null) this.spent = this.held;
  }

  /** The launcher was turned off: nothing is kept. */
  stop(): void {
    this.clear();
    this.held = null;
    this.spent = null;
  }
}
