// Files and links given to the launcher, by a drop, ⌘V or the file dialog:
// checked, and held. No Electron import, so unit tests can load it.
import { stat as statFile } from 'node:fs/promises';
import path from 'node:path';

import type { FileKind } from '../../../shared/fileKinds';
import {
  type HeldOrigin,
  type HeldState,
  isPackage,
  MAX_HELD,
} from '../../../shared/launcher/held';
import { lookedKinds } from './facts';
import type { FolderScan } from './folders';
import type { Held } from './held';

export interface IntakeDeps {
  held: Held;
  /** Whether the panel is there: given while it isn't, as by a drop it hid
   *  during, files are kept for a moment, as those held before it hid. */
  visible: () => boolean;
  /** Something is held now. */
  taken: () => void;
  stat?: (file: string) => Promise<{ isDirectory(): boolean }>;
  kindsOf?: (paths: readonly string[]) => Promise<FileKind[]>;
  /** Looks directly inside a folder given on its own, until `signal`
   *  aborts; none, and a folder is held with nothing offered for it. */
  scanTop?: (folder: string, signal: AbortSignal) => Promise<FolderScan>;
}

const gone = () => new Error('Couldn’t find that file');

/** What the page sent as the files of a drop, which is untrusted: whole
 *  paths, and not too many. */
export function checkPaths(paths: unknown): string[] {
  if (
    !Array.isArray(paths) ||
    paths.length === 0 ||
    !paths.every(
      (file) =>
        typeof file === 'string' &&
        file.length <= 1024 &&
        path.isAbsolute(file) &&
        !file.includes('\0'),
    )
  ) {
    throw new Error('Not files to hold');
  }
  if (paths.length > MAX_HELD) {
    throw new Error(
      `Offlane takes at most ${MAX_HELD.toLocaleString('en-US')} files at once`,
    );
  }
  return paths as string[];
}

export class Intake {
  /** Which came last: one slower to be looked at doesn't replace it. */
  private turn = 0;
  /** Stops looking inside a folder given. */
  private scanning: AbortController | null = null;

  constructor(private readonly deps: IntakeDeps) {}

  /** Holds these, or adds them to what is held, if files are. Those that
   *  aren't there are left out; throws if none is. */
  async files(
    given: unknown,
    origin: HeldOrigin,
    add: boolean,
  ): Promise<HeldState | null> {
    const turn = ++this.turn;
    this.scanning?.abort();
    const { held, stat = statFile, kindsOf = lookedKinds } = this.deps;
    const looked = await Promise.all(
      checkPaths(given).map(async (file) => {
        // Finder names a folder with a slash at its end.
        const plain = file.length > 1 ? file.replace(/\/+$/, '') || '/' : file;
        const info = await stat(plain).catch(() => null);
        return info && { file: plain, folder: info.isDirectory() };
      }),
    );
    const there = looked.filter((one) => one !== null);
    if (there.length === 0) throw gone();
    const paths = there.map(({ file }) => file);
    const kinds = await kindsOf(paths);
    if (turn !== this.turn) return held.state();
    const folders = new Set(
      there.filter(({ folder }) => folder).map(({ file }) => file),
    );
    const adding = add && held.paths().length > 0;
    // A folder on its own: what is directly inside it is offered.
    const inside = new Map<string, FolderScan>();
    const [only] = there;
    if (
      !adding &&
      there.length === 1 &&
      only.folder &&
      !isPackage(only.file) &&
      this.deps.scanTop
    ) {
      const scanning = new AbortController();
      this.scanning = scanning;
      inside.set(
        only.file,
        await this.deps.scanTop(only.file, scanning.signal),
      );
      if (this.scanning === scanning) this.scanning = null;
      if (turn !== this.turn) return held.state();
    }
    if (adding) held.add(paths, { kinds, folders });
    else held.hold(paths, origin, { kinds, folders, inside });
    this.held();
    return held.state();
  }

  /** Holds a web link in place of what was held. */
  link(url: unknown, origin: HeldOrigin): void {
    if (typeof url !== 'string') throw new Error('Not a web link');
    this.turn += 1;
    this.deps.held.holdLink(url, origin);
    this.held();
  }

  /** Stops looking at what was given, and holds none of it: what is held
   *  was let go, or the panel hid. */
  stop(): void {
    this.turn += 1;
    this.scanning?.abort();
    this.scanning = null;
  }

  /** Stops looking inside a folder given: it is held with what was found
   *  so far, as the panel hides. */
  hurry(): void {
    this.scanning?.abort();
  }

  private held(): void {
    this.deps.taken();
    if (!this.deps.visible()) this.deps.held.suspend();
  }
}
