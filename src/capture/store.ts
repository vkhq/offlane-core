// SPDX-License-Identifier: GPL-3.0-or-later
// The capture folder and what is known of each capture in it: the only
// thing that writes or deletes there. Each picture is a file named by its
// id alone, and `captures.json` lists them with their sizes, the last area
// picked and the person's choices for captures. The folder is the person's
// alone (0700), and everything in it that the list doesn't name is a
// leftover of a core that stopped half-way, deleted at the next sweep.
//
// Each capture also has a link to its picture under `named/<id>/`, named
// by when it was taken, for what leaves the folder: a drag, a copy, and
// Screenshot Finder. It goes with the capture.
//
// No Electron import: tests run it on a temporary folder.
import {
  copyFile,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
} from 'node:fs/promises';
import path from 'node:path';

import { captureSaveName } from '../../shared/capture/card';
import {
  type Area,
  type CaptureOptions,
  type CaptureRecord,
  captureOptionsOf,
  checkArea,
  checkRecord,
  DEFAULT_CAPTURE_OPTIONS,
  expiredCaptures,
} from '../../shared/capture/types';
import { writeTextAtomic } from '../files';

/** The list, in the capture folder. */
export const CAPTURE_LIST = 'captures.json';

/** The folder of each capture's named link, in the capture folder. */
export const CAPTURE_NAMED = 'named';

interface State {
  captures: CaptureRecord[];
  lastArea: Area | null;
  options: CaptureOptions;
}

const empty = (): State => ({
  captures: [],
  lastArea: null,
  options: { ...DEFAULT_CAPTURE_OPTIONS },
});

/** The list as kept, each part checked: what doesn't fit is dropped. */
export function readState(text: string): State {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return empty();
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return empty();
  }
  const given = raw as Record<string, unknown>;
  const seen = new Set<string>();
  const captures: CaptureRecord[] = [];
  for (const item of Array.isArray(given.captures) ? given.captures : []) {
    const record = checkRecord(item);
    if (!record || seen.has(record.id)) continue;
    seen.add(record.id);
    captures.push(record);
  }
  return {
    captures,
    lastArea: checkArea(given.lastArea),
    options: captureOptionsOf(given.options),
  };
}

export class CaptureStore {
  private state: State = empty();
  private loaded: Promise<void> | null = null;
  /** Writes in the order they were made, one at a time. */
  private writing: Promise<void> = Promise.resolve();
  /** How many of those are still to finish. */
  private unwritten = 0;

  constructor(private readonly dir: string) {}

  /** The folder pictures are written in, made if it isn't there. */
  async folder(): Promise<string> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    return this.dir;
  }

  /** Reads the list once; a list that can't be read starts empty, and the
   *  pictures it named are then swept as leftovers. */
  load(): Promise<void> {
    this.loaded ??= readFile(path.join(this.dir, CAPTURE_LIST), 'utf8').then(
      (text) => {
        this.state = readState(text);
      },
      () => {
        this.state = empty();
      },
    );
    return this.loaded;
  }

  /** Every capture, newest first. */
  async list(): Promise<CaptureRecord[]> {
    await this.load();
    return [...this.state.captures].sort((a, b) => b.at - a.at);
  }

  async get(id: string): Promise<CaptureRecord | null> {
    await this.load();
    return this.state.captures.find((one) => one.id === id) ?? null;
  }

  /** Where a capture's file is, for the parts of the core that save or send
   *  it on; never for a page. */
  async pathOf(id: string): Promise<string | null> {
    const record = await this.get(id);
    return record ? path.join(this.dir, record.file) : null;
  }

  /**
   * Where a capture's picture is under the name it leaves the folder by,
   * as "Capture 2026-12-13 at 14.05.32.png": a link to it, made if it isn't
   * there (a copy where the disk can't link). Null for a capture that
   * isn't kept, or whose picture is gone.
   */
  async namedPathOf(id: string): Promise<string | null> {
    const record = await this.get(id);
    if (!record) return null;
    const folder = path.join(this.dir, CAPTURE_NAMED, record.id);
    const named = path.join(folder, captureSaveName(record.at));
    const there = await lstat(named).catch(() => null);
    if (there?.isFile()) return named;
    const file = path.join(this.dir, record.file);
    try {
      // Anything else in its place goes first, as nothing but the link
      // belongs there.
      await rm(folder, { recursive: true, force: true });
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await link(file, named).catch(() => copyFile(file, named));
    } catch {
      return null;
    }
    // Deleted meanwhile: what was just made goes too.
    if (!(await this.get(id))) {
      await rm(folder, { recursive: true, force: true });
      return null;
    }
    return named;
  }

  /** Keeps a capture whose file is already written. */
  async add(record: CaptureRecord): Promise<void> {
    await this.load();
    this.state.captures = [
      ...this.state.captures.filter((one) => one.id !== record.id),
      record,
    ];
    await this.save();
  }

  /** Deletes a capture and its file; false where there was none. */
  async remove(id: string): Promise<boolean> {
    await this.load();
    const record = this.state.captures.find((one) => one.id === id);
    if (!record) return false;
    // The file goes first: a list naming a file that is gone is mended at
    // the next sweep, but a file the list forgot would be kept for good
    // if the core stopped in between.
    await rm(path.join(this.dir, record.file), { force: true });
    await rm(path.join(this.dir, CAPTURE_NAMED, record.id), {
      recursive: true,
      force: true,
    });
    this.state.captures = this.state.captures.filter((one) => one !== record);
    await this.save();
    return true;
  }

  async lastArea(): Promise<Area | null> {
    await this.load();
    return this.state.lastArea;
  }

  async setLastArea(area: Area): Promise<void> {
    await this.load();
    this.state.lastArea = area;
    await this.save();
  }

  async options(): Promise<CaptureOptions> {
    await this.load();
    return { ...this.state.options };
  }

  async setOptions(options: CaptureOptions): Promise<CaptureOptions> {
    await this.load();
    this.state.options = captureOptionsOf(options);
    await this.save();
    return { ...this.state.options };
  }

  /**
   * Deletes the captures kept long enough (seven days, or the oldest past
   * the most kept), the records whose file is gone, and every file the
   * list doesn't name, but for `writing`: the files of captures being
   * taken now. Returns the ids of the captures deleted.
   */
  async sweep(now: number, writing: ReadonlySet<string>): Promise<string[]> {
    await this.load();
    const gone = new Set(expiredCaptures(this.state.captures, now));
    for (const id of gone) {
      const record = this.state.captures.find((one) => one.id === id);
      if (record) await rm(path.join(this.dir, record.file), { force: true });
    }
    // Only records made before the folder is read are held against it: one
    // added meanwhile has a file this reading may have missed.
    const before = [...this.state.captures];
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      names = [];
    }
    for (const record of before) {
      if (!gone.has(record.id) && !names.includes(record.file)) {
        gone.add(record.id);
      }
    }
    for (const name of names) {
      if (name === CAPTURE_LIST || writing.has(name)) continue;
      if (name === CAPTURE_NAMED) continue;
      // The list's own copy, while it is being written.
      if (this.unwritten > 0 && name.startsWith(CAPTURE_LIST)) continue;
      // Asked of the list as it is now: a capture being written as the
      // folder was read may have been kept since.
      const kept = this.state.captures.some(
        (record) => record.file === name && !gone.has(record.id),
      );
      if (kept) continue;
      // Only what is in the folder itself: nothing is followed out of it.
      const file = path.join(this.dir, name);
      const info = await lstat(file).catch(() => null);
      if (info) await rm(file, { recursive: true, force: true });
    }
    if (gone.size > 0) {
      this.state.captures = this.state.captures.filter(
        (record) => !gone.has(record.id),
      );
      await this.save();
    }
    await this.sweepNamed();
    return [...gone];
  }

  /** Deletes the named links of captures no longer kept, and anything else
   *  in their folder; a link is made again when it is next asked for. */
  private async sweepNamed(): Promise<void> {
    const named = path.join(this.dir, CAPTURE_NAMED);
    const info = await lstat(named).catch(() => null);
    if (!info) return;
    if (!info.isDirectory()) {
      await rm(named, { force: true });
      return;
    }
    const names = await readdir(named).catch(() => [] as string[]);
    for (const name of names) {
      if (this.state.captures.some((record) => record.id === name)) continue;
      await rm(path.join(named, name), { recursive: true, force: true });
    }
  }

  /** Deletes every capture, the last area and the choices: the folder and
   *  all in it. */
  async clear(): Promise<void> {
    await this.load();
    this.state = empty();
    await this.writing;
    await rm(this.dir, { recursive: true, force: true });
  }

  /** Writes the list as it is now, after any write before it. */
  private save(): Promise<void> {
    const text = JSON.stringify({ v: 1, ...this.state });
    const write = this.writing.then(async () => {
      await this.folder();
      await writeTextAtomic(path.join(this.dir, CAPTURE_LIST), text);
    });
    // One write that fails doesn't stop the next.
    this.unwritten += 1;
    this.writing = write
      .catch(() => undefined)
      .then(() => {
        this.unwritten -= 1;
      });
    return write;
  }
}
