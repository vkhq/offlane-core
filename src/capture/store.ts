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
// A recording under way is listed as pending, so the parts it is written in
// are never swept; it becomes a capture once its parts are one file, or is
// dropped where nothing was recorded. What the helper notes as it records
// (the pointer, clicks and shortcuts) is in a file of its own beside the
// parts while it is pending, and once kept, matched to the recording, in
// `<id>.events.json` beside it: deleted with it, and swept with anything
// else no capture names.
//
// No Electron import: tests run it on a temporary folder.
import {
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
} from 'node:fs/promises';
import path from 'node:path';

import { captureSaveName } from '../../shared/capture/card';
import {
  checkEvents,
  eventsFileOf,
  eventsName,
  MAX_NOTES_BYTES,
  notesName,
  type RecordingEvents,
} from '../../shared/capture/notes';
import {
  checkPending,
  DEFAULT_RECORD_OPTIONS,
  type PartOnDisk,
  partOf,
  type PendingRecording,
  type RecordOptions,
  recordOptionsOf,
  recordingPartName,
  recordingPartStem,
  recordingSaveName,
} from '../../shared/capture/recording';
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
import { isAsideOf, openKept } from '../storage/kept';

/** The list, in the capture folder. */
export const CAPTURE_LIST = 'captures.json';

/** The folder of each capture's named link, in the capture folder. */
export const CAPTURE_NAMED = 'named';

interface State {
  captures: CaptureRecord[];
  lastArea: Area | null;
  options: CaptureOptions;
  /** Recordings started and not yet kept. */
  recordings: PendingRecording[];
  /** The person's choices for recordings. */
  record: RecordOptions;
}

const empty = (): State => ({
  captures: [],
  lastArea: null,
  options: { ...DEFAULT_CAPTURE_OPTIONS },
  recordings: [],
  record: { ...DEFAULT_RECORD_OPTIONS },
});

/** The list as kept, each part checked: what doesn't fit is dropped. */
export function readState(text: string): State {
  try {
    return stateOf(JSON.parse(text));
  } catch {
    return empty();
  }
}

/** What a list's contents hold, checked, as readState. */
function stateOf(raw: unknown): State {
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
  const recordings: PendingRecording[] = [];
  for (const item of Array.isArray(given.recordings) ? given.recordings : []) {
    const pending = checkPending(item);
    if (!pending || seen.has(pending.id)) continue;
    seen.add(pending.id);
    recordings.push(pending);
  }
  return {
    captures,
    lastArea: checkArea(given.lastArea),
    options: captureOptionsOf(given.options),
    recordings,
    record: recordOptionsOf(given.record),
  };
}

export class CaptureStore {
  private state: State = empty();
  private loaded: Promise<void> | null = null;
  /** Writes in the order they were made, one at a time. */
  private writing: Promise<void> = Promise.resolve();
  /** How many of those are still to finish. */
  private unwritten = 0;
  /** Recordings whose events are being written: their file's copy, while
   *  it is, is never swept. */
  private readonly eventsWriting = new Set<string>();
  /** Set when the list is to be left as it is: a newer Offlane's, or one
   *  the disk refused. Nothing is then written or swept: the pictures it
   *  names are another Offlane's to keep. */
  private held = false;

  constructor(private readonly dir: string) {}

  /** The folder pictures are written in, made if it isn't there. */
  async folder(): Promise<string> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    return this.dir;
  }

  /** Reads the list once; a list that can't be read is set aside and
   *  starts empty, and the pictures it named are then swept as leftovers. */
  load(): Promise<void> {
    const file = path.join(this.dir, CAPTURE_LIST);
    this.loaded ??= openKept(file, { marker: 'v' }).then((opened) => {
      if (opened.state === 'held') this.held = true;
      this.state = opened.state === 'read' ? stateOf(opened.value) : empty();
    });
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
    const named = path.join(
      folder,
      record.kind === 'recording'
        ? recordingSaveName(record.at)
        : captureSaveName(record.at),
    );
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
    await rm(path.join(this.dir, eventsName(record.id)), { force: true });
    await rm(path.join(this.dir, CAPTURE_NAMED, record.id), {
      recursive: true,
      force: true,
    });
    this.state.captures = this.state.captures.filter((one) => one !== record);
    await this.save();
    return true;
  }

  // ---- Recordings

  async recordOptions(): Promise<RecordOptions> {
    await this.load();
    return { ...this.state.record };
  }

  async setRecordOptions(options: RecordOptions): Promise<RecordOptions> {
    await this.load();
    this.state.record = recordOptionsOf(options);
    await this.save();
    return { ...this.state.record };
  }

  /** Recordings started and not yet kept. */
  async pending(): Promise<PendingRecording[]> {
    await this.load();
    return this.state.recordings.map((one) => ({ ...one }));
  }

  /** Lists a recording as under way, or changes what is known of it. */
  async setPending(pending: PendingRecording): Promise<void> {
    await this.load();
    this.state.recordings = [
      ...this.state.recordings.filter((one) => one.id !== pending.id),
      { ...pending },
    ];
    await this.save();
  }

  /** What the helper names a recording's parts by, in the folder. */
  async partStem(id: string): Promise<string> {
    return path.join(await this.folder(), recordingPartStem(id));
  }

  /** Where the helper notes what happens as a recording is made. */
  async notesPath(id: string): Promise<string> {
    return path.join(await this.folder(), notesName(id));
  }

  /** What the helper noted of a pending recording, as far as it is read;
   *  null where there is nothing. Only a file of its own is read. */
  async readNotes(id: string): Promise<string | null> {
    const file = path.join(this.dir, notesName(id));
    const info = await lstat(file).catch(() => null);
    if (!info?.isFile() || info.size === 0) return null;
    const handle = await open(file, 'r').catch(() => null);
    if (!handle) return null;
    try {
      const bytes = Buffer.alloc(Math.min(info.size, MAX_NOTES_BYTES));
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      return bytes.subarray(0, bytesRead).toString('utf8');
    } catch {
      return null;
    } finally {
      await handle.close().catch(() => undefined);
    }
  }

  /** Keeps a recording's events beside it, before the recording itself is
   *  listed as kept: until then they go with its other files. */
  async keepEvents(id: string, events: RecordingEvents): Promise<void> {
    await this.folder();
    this.eventsWriting.add(id);
    try {
      await writeTextAtomic(
        path.join(this.dir, eventsName(id)),
        JSON.stringify(events),
      );
    } finally {
      this.eventsWriting.delete(id);
    }
  }

  /** A kept recording's events, checked; null where it has none. */
  async events(id: string): Promise<RecordingEvents | null> {
    const record = await this.get(id);
    if (!record?.noted) return null;
    const file = path.join(this.dir, eventsName(id));
    const info = await lstat(file).catch(() => null);
    // Only a file of its own, and never one too big to be events.
    if (!info?.isFile() || info.size > MAX_NOTES_BYTES) return null;
    try {
      return checkEvents(JSON.parse(await readFile(file, 'utf8')));
    } catch {
      return null;
    }
  }

  /** Where a recording's part is. */
  partPath(id: string, part: number): string {
    return path.join(this.dir, recordingPartName(id, part));
  }

  /** The parts of a recording on disk, in order. */
  async partsOf(id: string): Promise<PartOnDisk[]> {
    const names = await readdir(this.dir).catch(() => [] as string[]);
    const parts: PartOnDisk[] = [];
    for (const name of names) {
      const found = partOf(name);
      if (!found || found.id !== id) continue;
      // Only a file of its own: nothing is followed out of the folder.
      const info = await lstat(path.join(this.dir, name)).catch(() => null);
      if (!info?.isFile()) continue;
      parts.push({
        part: found.part,
        bytes: info.size,
        changed: info.mtimeMs,
      });
    }
    return parts.sort((a, b) => a.part - b.part);
  }

  /** The size of a pending recording's own file, where it is there: its
   *  one part moved into place by a core that stopped before listing it. */
  async wholeBytes(id: string): Promise<number> {
    const info = await lstat(path.join(this.dir, `${id}.mov`)).catch(
      () => null,
    );
    return info?.isFile() ? info.size : 0;
  }

  /**
   * Keeps a pending recording as a capture: its one part, moved to the
   * capture's own file, or with `part` null, the file its parts were
   * joined into, already written. The list names it before its parts go,
   * so a core that stops in between leaves only leftovers to sweep.
   */
  async keepRecording(
    record: CaptureRecord,
    part: number | null,
  ): Promise<void> {
    await this.load();
    if (part !== null) {
      await rename(
        this.partPath(record.id, part),
        path.join(this.dir, record.file),
      );
    }
    this.state.recordings = this.state.recordings.filter(
      (one) => one.id !== record.id,
    );
    this.state.captures = [
      ...this.state.captures.filter((one) => one.id !== record.id),
      record,
    ];
    await this.save();
    await this.removeParts(record.id);
    if (!record.noted) {
      await rm(path.join(this.dir, eventsName(record.id)), { force: true });
    }
  }

  /**
   * Keeps each part of a pending recording as a capture of its own, where
   * they couldn't be joined: `records` in the parts' order, each moved to
   * its own file. Parts not named go.
   */
  async keepPartsApart(
    id: string,
    records: readonly { record: CaptureRecord; part: number }[],
  ): Promise<void> {
    await this.load();
    const kept: CaptureRecord[] = [];
    for (const { record, part } of records) {
      try {
        await rename(this.partPath(id, part), path.join(this.dir, record.file));
        kept.push(record);
      } catch {
        // A part gone meanwhile is no capture.
      }
    }
    this.state.recordings = this.state.recordings.filter(
      (one) => one.id !== id,
    );
    this.state.captures = [...this.state.captures, ...kept];
    await this.save();
    await this.removeParts(id);
    // The events of a part that couldn't be kept go with it.
    for (const { record } of records) {
      if (!kept.includes(record) || !record.noted) {
        await rm(path.join(this.dir, eventsName(record.id)), { force: true });
      }
    }
  }

  /** Forgets a pending recording, deleting its parts and any file made of
   *  them: nothing was recorded. */
  async dropPending(id: string): Promise<void> {
    await this.load();
    await this.removeParts(id);
    if (!this.state.captures.some((one) => one.id === id)) {
      await rm(path.join(this.dir, `${id}.mov`), { force: true });
    }
    if (!this.state.recordings.some((one) => one.id === id)) return;
    this.state.recordings = this.state.recordings.filter(
      (one) => one.id !== id,
    );
    await this.save();
  }

  /** Deletes the parts of a recording and what was noted as it was made. */
  private async removeParts(id: string): Promise<void> {
    for (const { part } of await this.partsOf(id)) {
      await rm(this.partPath(id, part), { force: true });
    }
    await rm(path.join(this.dir, notesName(id)), { force: true });
  }

  /** Whether a file in the folder is a pending recording's: a part, the
   *  file its parts are being joined into, its notes, or the events being
   *  kept from them. */
  private isPendingFile(name: string): boolean {
    const id =
      partOf(name)?.id ??
      eventsFileOf(name)?.id ??
      /^(.{36})\.mov$/.exec(name)?.[1];
    return (
      id !== undefined && this.state.recordings.some((one) => one.id === id)
    );
  }

  /** Whether a file in the folder is a kept recording's events, or their
   *  copy while it is being written. */
  private isEventsOf(name: string, kept: (id: string) => boolean): boolean {
    const id = /^([0-9a-f-]{36})\.events\.json(?:\.[0-9a-f-]{36}\.tmp)?$/.exec(
      name,
    )?.[1];
    if (!id) return false;
    if (name !== eventsName(id)) return this.eventsWriting.has(id);
    return this.eventsWriting.has(id) || kept(id);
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
    if (this.held) return [];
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
      // A list that couldn't be read, set aside for someone to look at.
      if (isAsideOf(name, CAPTURE_LIST)) continue;
      if (name === CAPTURE_NAMED) continue;
      if (this.isPendingFile(name)) continue;
      const noted = (id: string) =>
        this.state.captures.some(
          (record) => record.id === id && record.noted && !gone.has(id),
        );
      if (this.isEventsOf(name, noted)) continue;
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
    if (this.held) return Promise.resolve();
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
