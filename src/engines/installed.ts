// SPDX-License-Identifier: GPL-3.0-or-later
//
// The downloaded engines' parts on this Mac: which are installed, where
// their files are, and installing, updating and removing them, each part
// on its own. The one owner of <userData>/engines: nothing else writes
// there.
//
// Each part lives in <root>/<program>/<part>/, a model inside its
// program's folder, so removing a program takes its models with it. A
// part's current.json points at the build in use, written only once that
// build is downloaded, checked and laid out; one pointing outside the
// part's folder, or at files that are gone, counts as not installed. Read
// again on every lookup, so a change applies to the next run.
//
// A handler never sees these paths: the engines ask for a part's file
// here, and only once it has been checked against the hash it was
// installed with.
//
// No Electron import: tests drive it against a local server.
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { DownloadPart } from '../../shared/engines';
import type { ToolkitInstallState } from '../../shared/toolkits';
import { isFile } from '../files';
import { InstallCanceled, inside } from '../toolkits/installer';
import {
  type PartPointer,
  PartPlaces,
  hashFile,
  installPart,
  sweepBuilds,
} from '../toolkits/partInstaller';
import {
  type PublishedPart,
  downloadPart,
  installOrder,
  partFor,
  removedWith,
  spaceNeeded,
} from '../toolkits/parts';
import { publishedParts } from '../toolkits/publishedParts';

/** A part as it is installed. */
export type InstalledPart = {
  id: string;
  release: string;
  version: string;
  /** Absolute path of the build in use. */
  dir: string;
  /** Its files, as paths inside `dir`, with their SHA-256. */
  files: Record<string, string>;
  bytes: number;
};

/** There isn't room for a download; its words are the person's. */
export class NotEnoughSpace extends Error {
  constructor(
    readonly needed: number,
    readonly free: number,
  ) {
    super(
      `There isn’t enough space on this Mac: this needs ${gigabytes(needed)} free, and there is ${gigabytes(free)}.`,
    );
    this.name = 'NotEnoughSpace';
  }
}

const gigabytes = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

export type InstalledEnginesDeps = {
  /** <userData>/engines */
  root: string;
  /** "<os>-<arch>": which programs this Mac can run. */
  target: string;
  /** Every published part; tests give their own. */
  catalog?: readonly PublishedPart[];
  /** Where a release's file downloads from; tests use a local server. */
  url?: (release: string, name: string) => string;
  /** Bytes free on the disk holding `dir`; tests give their own. */
  freeBytes?: (dir: string) => Promise<number>;
  /** Why part `id` can't be removed now, naming the queued or running
   *  jobs that need it; null when none does. */
  inUse?: (id: string) => string | null;
};

/** Bytes free to this user on the disk holding `dir`. */
async function diskFree(dir: string): Promise<number> {
  const stats = await fs.statfs(dir);
  return stats.bavail * stats.bsize;
}

const isInside = (parent: string, child: string) =>
  child.startsWith(path.resolve(parent) + path.sep);

export class InstalledEngines extends EventEmitter<{ changed: [] }> {
  private readonly catalog: readonly PublishedPart[];
  private readonly places: PartPlaces;
  private readonly states = new Map<string, ToolkitInstallState>();
  /** Installs under way, by part, with how each ends. */
  private readonly running = new Map<
    string,
    { controller: AbortController; done: Promise<unknown> }
  >();
  /** Parts being removed: no install of them starts meanwhile. */
  private readonly removing = new Set<string>();
  /** Files checked against their hash this run, by path, with the size
   *  and time they had then. */
  private readonly checked = new Map<string, string>();
  private lastProgress = 0;
  /** A progress update held back, sent once the pause is over, so the
   *  last bytes before a stall are still told. */
  private progressTimer: NodeJS.Timeout | null = null;
  /** Set while the app quits: stopped downloads are kept for next time. */
  private suspending = false;

  constructor(private readonly deps: InstalledEnginesDeps) {
    super();
    this.catalog = deps.catalog ?? publishedParts;
    this.places = new PartPlaces(deps.root);
  }

  private published(id: string): PublishedPart | undefined {
    return this.catalog.find((part) => part.id === id);
  }

  /** Part `id` as published for this Mac, as the download sheet lists
   *  it; null if it isn't offered here. */
  part(id: string): DownloadPart | null {
    const part = this.published(id);
    return part && partFor(part, this.deps.target) ? downloadPart(part) : null;
  }

  /** Part `id` as installed, or null. */
  installed(id: string): InstalledPart | null {
    const part = this.published(id);
    if (!part) return null;
    const home = this.places.dirOf(part);
    try {
      const parsed = JSON.parse(
        readFileSync(this.places.pointerFile(part), 'utf8'),
      ) as Partial<PartPointer>;
      const dir = path.resolve(home, String(parsed.dir ?? ''));
      if (!isInside(home, dir) || path.basename(dir).startsWith('.')) {
        return null;
      }
      const files: Record<string, string> = {};
      for (const [name, hash] of Object.entries(parsed.files ?? {})) {
        if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) {
          return null;
        }
        files[name] = hash;
      }
      // Everything the part should hold is there, and was hashed.
      const contained = Object.keys(files).every((relative) =>
        isInside(dir, path.resolve(dir, relative)),
      );
      const complete = part.contents.every((relative) => {
        const full = path.resolve(dir, relative);
        return relative in files && isInside(dir, full) && isFile(full);
      });
      if (!contained || !complete) return null;
      return {
        id,
        release: String(parsed.release ?? ''),
        version: String(parsed.version ?? ''),
        dir,
        files,
        bytes: typeof parsed.bytes === 'number' ? parsed.bytes : 0,
      };
    } catch {
      // Missing or corrupt: not installed.
      return null;
    }
  }

  /** The bytes installed part `id` keeps; null if it isn't installed. */
  installedBytes(id: string): number | null {
    return this.installed(id)?.bytes ?? null;
  }

  /** Whether part `id` is installed from an older release than the one
   *  published now. */
  updateAvailable(id: string): boolean {
    const installed = this.installed(id);
    const part = this.published(id);
    return (
      installed !== null &&
      part !== undefined &&
      partFor(part, this.deps.target) &&
      installed.release !== part.release
    );
  }

  /** How part `id`'s install is going. */
  state(id: string): ToolkitInstallState {
    return this.states.get(id) ?? { state: 'idle' };
  }

  busy(id: string): boolean {
    return this.running.has(id);
  }

  /** How many parts are being installed now. */
  installing(): number {
    return this.running.size;
  }

  /**
   * What downloading `ids` needs free, and what the disk has: the bytes
   * still to come (less what an interrupted download already holds),
   * room to unpack, and a gigabyte to spare. Parts already installed
   * from the release published now take nothing.
   */
  async space(ids: readonly string[]): Promise<{
    needed: number;
    free: number;
  }> {
    const parts = this.toFetch(ids);
    const have = new Map<PublishedPart['files'][number], number>();
    for (const part of parts) {
      for (const [index, file] of part.files.entries()) {
        have.set(file, await this.places.have(part, index));
      }
    }
    const needed = spaceNeeded(parts, (_part, file) => have.get(file) ?? 0);
    await fs.mkdir(this.deps.root, { recursive: true });
    const free = await (this.deps.freeBytes ?? diskFree)(this.deps.root);
    return { needed, free };
  }

  /** The parts of `ids` an install would download, programs first. */
  private toFetch(ids: readonly string[]) {
    return installOrder(this.catalog, ids, this.deps.target).filter(
      (part) => this.installed(part.id)?.release !== part.release,
    );
  }

  /**
   * Downloads and installs each part of `ids` not already installed from
   * its current release (so it also updates), programs first, each on its
   * own: a model that fails leaves its program installed. Refused before
   * anything downloads if the disk hasn't room for all of them, or if one
   * is already being installed or removed.
   */
  async install(ids: readonly string[]): Promise<void> {
    const parts = this.toFetch(ids);
    const clash = parts.find(
      (part) => this.running.has(part.id) || this.removing.has(part.id),
    );
    if (clash) throw new Error(`${clash.name} is already being changed.`);
    if (parts.length === 0) return;
    // Claimed together, before anything is awaited, so a second click
    // can't start the same parts again.
    const claimed = parts.map((part) => {
      const controller = new AbortController();
      let settle: () => void = () => {};
      const done = new Promise<void>((resolve) => (settle = resolve));
      this.running.set(part.id, { controller, done });
      this.setState(part.id, { state: 'downloading', received: 0, total: 0 });
      return { part, controller, settle };
    });
    try {
      const { needed, free } = await this.space(ids);
      if (free < needed) throw new NotEnoughSpace(needed, free);
      let failed: unknown = null;
      for (const { part, controller } of claimed) {
        // Left out when its program didn't install, or all were stopped.
        if (controller.signal.aborted) continue;
        try {
          await installPart(
            part,
            controller.signal,
            {
              places: this.places,
              url: this.deps.url,
              onState: (state) => this.setState(part.id, state),
              inUse: () => !!this.deps.inUse?.(part.id),
            },
            () => this.suspending,
          );
          this.setState(part.id, { state: 'idle' });
        } catch (error) {
          failed ??= error;
          const canceled = error instanceof InstallCanceled;
          this.setState(
            part.id,
            canceled
              ? { state: 'idle' }
              : {
                  state: 'error',
                  message:
                    error instanceof Error ? error.message : String(error),
                },
          );
          // A cancel stops them all; a failure, only the parts it runs.
          for (const other of claimed) {
            if (canceled || other.part.program === part.id) {
              other.controller.abort();
            }
          }
        }
      }
      if (failed) throw failed;
    } finally {
      for (const { part, settle } of claimed) {
        // Whatever stopped it, a part not in error is no longer busy.
        if (this.state(part.id).state !== 'error') {
          this.setState(part.id, { state: 'idle' });
        }
        this.running.delete(part.id);
        settle();
      }
      this.emit('changed');
    }
  }

  /** Stops installing part `id`; what it downloaded is deleted. */
  cancel(id: string) {
    this.running.get(id)?.controller.abort();
  }

  cancelAll() {
    for (const { controller } of this.running.values()) controller.abort();
  }

  /** Stops every install because the app is quitting; each keeps what it
   *  downloaded and picks up from there at the next launch. */
  suspendAll() {
    this.suspending = true;
    this.cancelAll();
  }

  /**
   * Removes part `id` and, for a program, every part it runs: their
   * files, any download of them under way or left from before, and what
   * this run remembered of them. Nothing of them is left behind.
   */
  async remove(id: string): Promise<void> {
    const part = this.published(id);
    if (!part) throw new Error('That isn’t a part of an engine.');
    const ids = removedWith(this.catalog, id);
    // Refused while a job needs it, or anything going with it.
    for (const one of ids) {
      const busy = this.deps.inUse?.(one);
      if (busy) throw new Error(busy);
    }
    for (const one of ids) this.removing.add(one);
    try {
      for (const one of ids) this.cancel(one);
      await Promise.all(ids.map((one) => this.running.get(one)?.done));
      const folder = part.program
        ? this.places.dirOf(part)
        : path.dirname(this.places.dirOf(part));
      await fs.rm(folder, { recursive: true, force: true });
      for (const one of ids) {
        await fs.rm(this.places.resumeFile(one), { force: true });
        this.states.delete(one);
      }
      for (const file of this.checked.keys()) {
        if (file === folder || file.startsWith(folder + path.sep)) {
          this.checked.delete(file);
        }
      }
    } finally {
      for (const one of ids) this.removing.delete(one);
      this.emit('changed');
    }
  }

  /**
   * Deletes the builds updates left for jobs that were using them, once no
   * job needs that part. Call as jobs end.
   */
  async sweep(): Promise<void> {
    for (const part of this.catalog) {
      const busy = () =>
        this.running.has(part.id) || this.removing.has(part.id);
      const installed = this.installed(part.id);
      if (!installed || busy() || this.deps.inUse?.(part.id)) continue;
      await sweepBuilds(
        this.places.dirOf(part),
        path.basename(installed.dir),
        busy,
      );
    }
  }

  /**
   * Installs the app quit in the middle of, or whose connection dropped,
   * started again from where they stopped; what such installs left that
   * is no longer wanted (a release since replaced, a part no longer
   * published, half-made builds) is deleted. Call once at startup.
   */
  async resumeInterrupted(): Promise<void> {
    const entries = await fs.readdir(this.deps.root).catch(() => []);
    const resume: string[] = [];
    for (const entry of entries) {
      if (!entry.startsWith('.resume-')) continue;
      const id = entry.slice('.resume-'.length);
      const part = this.published(id);
      const release = await fs
        .readFile(path.join(this.deps.root, entry), 'utf8')
        .catch(() => '');
      if (
        part &&
        partFor(part, this.deps.target) &&
        release.trim() === part.release &&
        this.installed(id)?.release !== part.release
      ) {
        resume.push(id);
        continue;
      }
      await fs.rm(path.join(this.deps.root, entry), { force: true });
    }
    // Downloads and staging folders no resumed install will use.
    for (const part of this.catalog) {
      if (!resume.includes(part.id) && !this.running.has(part.id)) {
        await this.places.clearDownloads(part);
      }
    }
    if (resume.length > 0) {
      this.install(resume).catch((error) =>
        console.error('[engines] resuming a download failed:', error),
      );
    }
  }

  /**
   * The absolute path of `relative`, one of installed part `id`'s files,
   * once it has been checked against the hash it was installed with
   * (once a run, and again if it changes); null if the part isn't
   * installed or the file isn't as installed. What engines run, never
   * what a page is given.
   */
  async file(id: string, relative: string): Promise<string | null> {
    const installed = this.installed(id);
    const expected = installed?.files[relative];
    if (!installed || !expected) return null;
    const full = inside(installed.dir, relative);
    const stat = await fs.stat(full).catch(() => null);
    if (!stat?.isFile()) return null;
    const seen = `${stat.size}:${stat.mtimeMs}:${expected}`;
    if (this.checked.get(full) === seen) return full;
    const actual = await hashFile(full).catch(() => null);
    if (actual?.sha256 !== expected) return null;
    this.checked.set(full, seen);
    return full;
  }

  /** Whether every file of installed part `id` is as installed. */
  async verify(id: string): Promise<boolean> {
    const installed = this.installed(id);
    if (!installed) return false;
    for (const relative of Object.keys(installed.files)) {
      if (!(await this.file(id, relative))) return false;
    }
    return true;
  }

  private setState(id: string, state: ToolkitInstallState) {
    this.states.set(id, state);
    // Byte counts arrive per network chunk; a few updates a second is
    // enough.
    if (state.state === 'downloading') {
      const wait = this.lastProgress + 150 - Date.now();
      if (wait > 0 && state.received < (state.total ?? 0)) {
        this.progressTimer ??= setTimeout(() => {
          this.progressTimer = null;
          this.lastProgress = Date.now();
          this.emit('changed');
        }, wait);
        return;
      }
      this.lastProgress = Date.now();
    }
    if (this.progressTimer) {
      clearTimeout(this.progressTimer);
      this.progressTimer = null;
    }
    this.emit('changed');
  }
}
