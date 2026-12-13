// SPDX-License-Identifier: GPL-3.0-or-later
// The Recordings Library: the M4A files in a folder the person chose, newest
// first, a page at a time. A recording can be renamed, trimmed, have a range
// cut out, or be split in two; a take made on the recorder is kept here as
// an M4A. The folder is the person's own, so the library is only a view of
// it: nothing about a recording is stored anywhere else, a file put there by
// hand is listed like any other, and an edit never changes or removes the
// recording it was made from, but makes new ones beside it.
//
// A face names a recording by an id that lasts while the core runs, never by
// its path. The only things kept are which folder was chosen and which
// microphone was recorded from last, in one small file this class alone
// writes.
//
// No Electron import: what converts a take and where FFmpeg is are passed
// in, so tests run under plain Node.
import { randomUUID } from 'node:crypto';
import {
  link,
  lstat,
  open,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import { mp4Seconds } from '../../shared/media/mp4Duration';
import {
  type WordTimes,
  wordTimesJson,
  wordsFileFor,
} from '../../shared/text/words';
import { WAV_HEADER_BYTES, wavFormatOf } from '../../shared/media/wav';
import {
  type EditPiece,
  type EditPlan,
  type LibraryPage,
  type LibraryRecording,
  type Microphone,
  MAX_MICROPHONE_TEXT,
  RECORDING_EXTENSION,
  cutOutPlan,
  editKbps,
  freeName,
  isRecordingName,
  nameForTitle,
  pageOf,
  readCursor,
  splitPlan,
  titleOf,
  trimPlan,
} from '../../shared/recordings/library';
import { run } from '../engine/runner';
import { pickAacEncoder } from '../ffmpeg/encoders';
import { waveform } from '../media';
import { JsonFile } from '../storage/json-file';

/** What the library remembers between runs. */
export type LibraryState = {
  /** The folder chosen, or null until one is. */
  folder: string | null;
  /** The microphone recorded from last, or null for the Mac's own choice. */
  microphone: Microphone | null;
};

export type LibraryDeps = {
  /** The file the folder and microphone are kept in. */
  file: string;
  /** The app's FFmpeg, or null until it is installed. */
  ffmpeg: () => string | null;
  /** Makes the M4A `output` from a finished take, a WAV. */
  convert: (
    input: string,
    output: string,
    signal: AbortSignal,
  ) => Promise<void>;
  /** The AAC encoder an FFmpeg has; looked up in it unless given. */
  encoder?: (ffmpeg: string) => Promise<string>;
  /** How a waveform is read; with FFmpeg unless given. */
  waveform?: typeof waveform;
  now?: () => number;
};

/** The bitrate a take is kept at, in kbps for stereo (a mono take gets
 *  half): near enough what was recorded, to the ear, for speech and music. */
export const LIBRARY_KBPS = 192;

/** How many channels a take has, from its WAV header; two for one whose
 *  header can't be read. */
export async function takeChannels(file: string): Promise<number> {
  try {
    const handle = await open(file, 'r');
    try {
      const header = new Uint8Array(WAV_HEADER_BYTES);
      await handle.read(header, 0, WAV_HEADER_BYTES, 0);
      return wavFormatOf(header)?.channels ?? 2;
    } finally {
      await handle.close();
    }
  } catch {
    return 2;
  }
}

/** A recording's file, as the folder has it. */
type Entry = { name: string; modified: number; size: number };

const NO_FOLDER = 'Choose a folder for your recordings.';
const FOLDER_GONE =
  'Offlane can’t open the recordings folder. Choose it again.';
const GONE = 'That recording is no longer there.';
const NAME_TAKEN = 'Another recording already has that name.';

/** A file being made, hidden until it is whole: never listed, and removed
 *  when found left over from a run that was cut short. */
const PARTIAL = /^\.offlane-[0-9a-f-]{36}\.m4a$/;

const partialName = () => `.offlane-${randomUUID()}${RECORDING_EXTENSION}`;

/** How long a half-made file is left before it is taken for a leftover:
 *  far longer than any edit takes. */
const LEFTOVER_MS = 60 * 60 * 1000;

const seconds = (value: number) => value.toFixed(6);

/**
 * FFmpeg's arguments to make `output` from the stretches `keep` of
 * `input`, in order, joined into one: cut on the exact sample, and encoded
 * again as AAC, since sound can't be joined mid-way through what it was
 * encoded as. Its tags are kept.
 */
export function editArgs(
  input: string,
  output: string,
  keep: EditPiece['keep'],
  encoder: string,
  kbps: number,
): string[] {
  const cut = (from: string, index: number) =>
    `${from}atrim=start=${seconds(keep[index].from)}:end=${seconds(keep[index].to)},asetpts=PTS-STARTPTS`;
  const graph =
    keep.length === 1
      ? `${cut('[0:a:0]', 0)}[out]`
      : [
          `[0:a:0]asplit=${keep.length}${keep.map((_, index) => `[s${index}]`).join('')}`,
          ...keep.map((_, index) => `${cut(`[s${index}]`, index)}[p${index}]`),
          `${keep.map((_, index) => `[p${index}]`).join('')}concat=n=${keep.length}:v=0:a=1[out]`,
        ].join(';');
  return [
    '-hide_banner',
    '-nostdin',
    '-v',
    'error',
    '-i',
    `file:${input}`,
    '-filter_complex',
    graph,
    '-map',
    '[out]',
    '-c:a',
    encoder,
    '-b:a',
    `${kbps}k`,
    '-map_metadata',
    '0',
    '-movflags',
    '+faststart',
    `file:${output}`,
  ];
}

/** A microphone from the kept file or a caller: untrusted either way. */
export function checkMicrophone(raw: unknown): Microphone | null {
  if (raw === null || raw === undefined) return null;
  const { id, label } = raw as Record<string, unknown>;
  if (
    typeof id !== 'string' ||
    typeof label !== 'string' ||
    !id ||
    id.length > MAX_MICROPHONE_TEXT ||
    label.length > MAX_MICROPHONE_TEXT
  ) {
    throw new Error('Invalid microphone');
  }
  return { id, label };
}

export class RecordingsLibrary {
  private readonly file: JsonFile<Partial<LibraryState>>;
  private current: LibraryState;
  /** Each recording's id by its file's name, and the name by the id. */
  private readonly ids = new Map<string, string>();
  private readonly names = new Map<string, string>();
  /** Lengths read already, by name, for the file as it was then. */
  private readonly lengths = new Map<
    string,
    { size: number; modified: number; duration: number | null }
  >();
  /** Waveforms read already: each reads the whole of a recording. */
  private readonly waveforms = new Map<string, Promise<number[] | null>>();

  constructor(private readonly deps: LibraryDeps) {
    this.file = new JsonFile(deps.file, 200);
    const kept = this.file.read({});
    let microphone: Microphone | null = null;
    try {
      microphone = checkMicrophone(kept.microphone);
    } catch {
      // A file changed by hand: the Mac's own choice.
    }
    this.current = {
      folder:
        typeof kept.folder === 'string' && path.isAbsolute(kept.folder)
          ? kept.folder
          : null,
      microphone,
    };
  }

  state(): LibraryState {
    return { ...this.current };
  }

  /** Chooses the folder; whoever calls has checked it is the person's. */
  setFolder(folder: string): LibraryState {
    if (folder !== this.current.folder) this.forgetFiles();
    return this.save({ ...this.current, folder });
  }

  setMicrophone(microphone: Microphone | null): LibraryState {
    return this.save({ ...this.current, microphone });
  }

  /** Forgets the folder and the microphone, as settings put back to their
   *  defaults; the recordings are the person's files, and stay. */
  forget(): void {
    this.forgetFiles();
    this.save({ folder: null, microphone: null });
    this.file.flush();
  }

  flush(): void {
    this.file.flush();
  }

  private save(next: LibraryState): LibraryState {
    this.current = next;
    this.file.write(next);
    return this.state();
  }

  private forgetFiles(): void {
    this.ids.clear();
    this.names.clear();
    this.lengths.clear();
    this.waveforms.clear();
  }

  /** The chosen folder; throws, in words, where there is none. */
  private folder(): string {
    if (!this.current.folder) throw new Error(NO_FOLDER);
    return this.current.folder;
  }

  /**
   * The folder's recordings: plain files only, so a link put there is
   * never followed out of the folder. Null where the folder can't be read.
   */
  private async scan(folder: string): Promise<Entry[] | null> {
    let found;
    try {
      found = await readdir(folder, { withFileTypes: true });
    } catch {
      return null;
    }
    const entries: Entry[] = [];
    await Promise.all(
      found
        .filter((one) => one.isFile() && isRecordingName(one.name))
        .map(async ({ name }) => {
          const entry = await this.entry(folder, name);
          if (entry) entries.push(entry);
        }),
    );
    return entries;
  }

  /** One file of the folder's, if it is there and a plain file. */
  private async entry(folder: string, name: string): Promise<Entry | null> {
    try {
      const stats = await lstat(path.join(folder, name));
      return stats.isFile()
        ? { name, modified: Math.floor(stats.mtimeMs), size: stats.size }
        : null;
    } catch {
      return null;
    }
  }

  private idOf(name: string): string {
    let id = this.ids.get(name);
    if (!id) {
      id = randomUUID();
      this.ids.set(name, id);
      this.names.set(id, name);
    }
    return id;
  }

  /** A recording's length, read from its file once for each state of it. */
  private async duration(folder: string, entry: Entry): Promise<number | null> {
    const known = this.lengths.get(entry.name);
    if (known?.size === entry.size && known.modified === entry.modified) {
      return known.duration;
    }
    let duration: number | null = null;
    try {
      const handle = await open(path.join(folder, entry.name), 'r');
      try {
        duration = await mp4Seconds(async (at, length) => {
          const bytes = new Uint8Array(length);
          const { bytesRead } = await handle.read(bytes, 0, length, at);
          return bytes.subarray(0, bytesRead);
        }, entry.size);
      } finally {
        await handle.close();
      }
    } catch {
      // Not to be read: listed without a length.
    }
    this.lengths.set(entry.name, { ...entry, duration });
    return duration;
  }

  private async recording(
    folder: string,
    entry: Entry,
  ): Promise<LibraryRecording> {
    return {
      id: this.idOf(entry.name),
      title: titleOf(entry.name),
      modified: entry.modified,
      size: entry.size,
      duration: await this.duration(folder, entry),
    };
  }

  /**
   * One page of the library, newest first: the first, or the one after
   * `cursor`, which an earlier page gave. A caller's cursor is untrusted.
   */
  async list(cursor: string | null, limit: number): Promise<LibraryPage> {
    const empty = { recordings: [], total: 0, next: null };
    const folder = this.current.folder;
    if (!folder) return { ready: false, problem: NO_FOLDER, ...empty };
    const after = cursor === null ? null : readCursor(cursor);
    if (cursor !== null && !after) throw new Error('Invalid request');
    const entries = await this.scan(folder);
    if (!entries) return { ready: false, problem: FOLDER_GONE, ...empty };
    this.prune(entries);
    const { items, next } = pageOf(entries, after, limit);
    return {
      ready: true,
      problem: null,
      recordings: await Promise.all(
        items.map((entry) => this.recording(folder, entry)),
      ),
      total: entries.length,
      next,
    };
  }

  /** Lets go of what was known of files that are no longer there. */
  private prune(entries: readonly Entry[]): void {
    const there = new Set(entries.map(({ name }) => name));
    for (const [name, id] of this.ids) {
      if (there.has(name)) continue;
      this.ids.delete(name);
      this.names.delete(id);
      this.lengths.delete(name);
    }
  }

  /** A recording by its id, as it is on disk now; throws if it is gone. */
  private async find(id: string) {
    const folder = this.folder();
    const name = this.names.get(id);
    const entry = name ? await this.entry(folder, name) : null;
    if (!name || !entry) throw new Error(GONE);
    return { folder, entry, file: path.join(folder, name) };
  }

  /** The id a recording is named by, from its file's name, if it is one
   *  in the folder now: for a search that found its words. */
  async idOfName(name: string): Promise<string | null> {
    const folder = this.current.folder;
    if (!folder || !isRecordingName(name) || name.includes('/')) return null;
    return (await this.entry(folder, name)) ? this.idOf(name) : null;
  }

  /** Where a recording is, and what to show it as, for whoever plays it or
   *  runs a tool on it; never sent to a page. */
  async fileOf(
    id: string,
  ): Promise<{ path: string; name: string; size: number }> {
    const { entry, file } = await this.find(id);
    return { path: file, name: entry.name, size: entry.size };
  }

  /**
   * Renames a recording to the title a person typed. It keeps its id. A
   * name another file has is refused, never written over.
   */
  async rename(id: string, typed: string): Promise<LibraryRecording> {
    const { folder, entry, file } = await this.find(id);
    const wanted = nameForTitle(typed);
    if ('problem' in wanted) throw new Error(wanted.problem);
    if (wanted.name === entry.name) return this.recording(folder, entry);
    const target = path.join(folder, wanted.name);
    if (wanted.name.toLowerCase() === entry.name.toLowerCase()) {
      // Only its capitals change: the same file, on a disk that takes no
      // notice of them, so there is nothing to write over.
      await rename(file, target).catch(() => {
        throw new Error('Offlane couldn’t rename the recording.');
      });
    } else {
      // Compared as the Mac's disk compares names, whatever disk this is,
      // so two recordings never differ only in their capitals.
      const others = await readdir(folder).catch(() => [] as string[]);
      const taken = others.some(
        (name) => name.toLowerCase() === wanted.name.toLowerCase(),
      );
      if (taken || !(await moveNew(file, target))) {
        throw new Error(NAME_TAKEN);
      }
    }
    this.ids.delete(entry.name);
    this.ids.set(wanted.name, id);
    this.names.set(id, wanted.name);
    this.lengths.delete(entry.name);
    const renamed = await this.entry(folder, wanted.name);
    if (!renamed) throw new Error(GONE);
    return this.recording(folder, renamed);
  }

  /** Keeps the part of a recording from `start` to `end`, as a new one. */
  async trim(id: string, start: number, end: number, signal: AbortSignal) {
    return this.edit(id, (duration) => trimPlan(duration, start, end), signal);
  }

  /** Makes a new recording without `start` to `end`. */
  async cutOut(id: string, start: number, end: number, signal: AbortSignal) {
    return this.edit(
      id,
      (duration) => cutOutPlan(duration, start, end),
      signal,
    );
  }

  /** Makes two new recordings: up to `at`, and from it. */
  async split(id: string, at: number, signal: AbortSignal) {
    return this.edit(id, (duration) => splitPlan(duration, at), signal);
  }

  /**
   * Makes the recordings a plan asks for, beside the one they are made
   * from. Each is made under a hidden name and shown only once every one
   * is whole, so an edit that fails or is stopped leaves nothing behind.
   */
  private async edit(
    id: string,
    plan: (duration: number | null) => EditPlan,
    signal: AbortSignal,
  ): Promise<LibraryRecording[]> {
    const { folder, entry, file } = await this.find(id);
    const duration = await this.duration(folder, entry);
    const planned = plan(duration);
    if ('problem' in planned) throw new Error(planned.problem);
    const ffmpeg = this.deps.ffmpeg();
    if (!ffmpeg) throw new Error('FFmpeg isn’t installed yet.');
    const encoder = await (this.deps.encoder ?? pickAacEncoder)(ffmpeg);
    const kbps = editKbps(entry.size, duration);

    const made: string[] = [];
    try {
      for (const piece of planned.pieces) {
        const partial = path.join(folder, partialName());
        made.push(partial);
        let result;
        try {
          result = await run(
            ffmpeg,
            editArgs(file, partial, piece.keep, encoder, kbps),
            { signal },
          );
        } catch {
          throw new Error('Offlane couldn’t edit the recording.');
        }
        if (signal.aborted || result.killed) throw new Error('Cancelled');
        if (result.code !== 0) {
          throw new Error('Offlane couldn’t edit the recording.');
        }
      }
      const placed: LibraryRecording[] = [];
      for (const [index, piece] of planned.pieces.entries()) {
        const wanted = `${titleOf(entry.name)}${piece.suffix}${RECORDING_EXTENSION}`;
        placed.push(await this.place(folder, made[index], wanted));
      }
      return placed;
    } finally {
      // Those put in place are no longer under these names.
      await Promise.all(made.map((partial) => rm(partial, { force: true })));
    }
  }

  /**
   * Shows a whole file made under a hidden name as `wanted`, or as "name
   * 2" and so on where a file has that name: nothing is ever written over.
   */
  private async place(
    folder: string,
    partial: string,
    wanted: string,
  ): Promise<LibraryRecording> {
    for (let tries = 0; tries < 100; tries++) {
      let taken: string[];
      try {
        taken = await readdir(folder);
      } catch {
        throw new Error(FOLDER_GONE);
      }
      const name = freeName(wanted, taken);
      if (await moveNew(partial, path.join(folder, name))) {
        const entry = await this.entry(folder, name);
        if (!entry) throw new Error(GONE);
        return this.recording(folder, entry);
      }
      // Something took the name in between: the next one.
    }
    throw new Error('Offlane couldn’t save the recording.');
  }

  /**
   * Keeps a finished take, a WAV named as recordings are ("Recording
   * 2026-11-20 at 10.15.32.wav"), in the library as an M4A.
   */
  async keep(
    take: { path: string; name: string },
    signal: AbortSignal,
  ): Promise<LibraryRecording> {
    const folder = this.folder();
    const title = path.basename(take.name, path.extname(take.name));
    const wanted = nameForTitle(title);
    if ('problem' in wanted) throw new Error(wanted.problem);
    const partial = path.join(folder, partialName());
    try {
      await this.deps.convert(take.path, partial, signal);
      if (signal.aborted) throw new Error('Cancelled');
      return await this.place(folder, partial, wanted.name);
    } finally {
      await rm(partial, { force: true });
    }
  }

  /**
   * Keeps `text` beside the recording titled `title`, as a text file of the
   * same name ("Meeting 2026-12-09 at 10.15.32.txt"), as a meeting's
   * transcript is kept; with `words`, its words and their times beside it
   * too ("… 10.15.32.words.json"), so it can be cut by its words without
   * being heard again. Never written over a file already there: the name
   * is followed by a number instead, and one whose words file is already
   * there isn't used, so words never sit beside a transcript not theirs.
   * Not recordings, so never listed. Words that couldn't be written are
   * left out, as the transcript was kept.
   */
  async keepText(
    title: string,
    text: string,
    words?: WordTimes,
  ): Promise<void> {
    const folder = this.folder();
    const wanted = nameForTitle(title);
    if ('problem' in wanted) throw new Error(wanted.problem);
    const base = titleOf(wanted.name);
    for (let count = 1; count <= 100; count++) {
      const name = count === 1 ? `${base}.txt` : `${base} ${count}.txt`;
      const wordsFile = path.join(folder, wordsFileFor(name));
      if (words && (await lstat(wordsFile).catch(() => null))) continue;
      try {
        await writeFile(path.join(folder, name), text, {
          encoding: 'utf8',
          flag: 'wx',
        });
        if (words) {
          await writeFile(wordsFile, wordTimesJson(words), {
            encoding: 'utf8',
            flag: 'wx',
          }).catch(() => {});
        }
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        // Said without Node's own words, which name the path.
        throw new Error('Offlane couldn’t save the transcript.');
      }
    }
    throw new Error('Offlane couldn’t save the transcript.');
  }

  /**
   * How loud a recording is along its length, as `count` peaks from 0 to 1
   * (see media.ts); read once for each state of the file.
   */
  async waveform(id: string, count: number): Promise<number[] | null> {
    const { entry, file } = await this.find(id);
    const ffmpeg = this.deps.ffmpeg();
    if (!ffmpeg) throw new Error('FFmpeg isn’t installed yet.');
    const key = `${entry.name}/${entry.size}/${entry.modified}/${count}`;
    let found = this.waveforms.get(key);
    if (!found) {
      found = (this.deps.waveform ?? waveform)(ffmpeg, file, count);
      // A failure isn't kept, so it can be asked for again.
      found.catch(() => this.waveforms.delete(key));
      this.waveforms.set(key, found);
    }
    return found;
  }

  /**
   * Removes files half made by a run that was cut short, as the core
   * starts: only those with the hidden names this class gives, and only
   * old ones, so nothing being made now is touched.
   */
  async sweep(): Promise<void> {
    const folder = this.current.folder;
    if (!folder) return;
    const now = (this.deps.now ?? Date.now)();
    let found: string[];
    try {
      found = await readdir(folder);
    } catch {
      return;
    }
    await Promise.all(
      found
        .filter((name) => PARTIAL.test(name))
        .map(async (name) => {
          const file = path.join(folder, name);
          try {
            const stats = await lstat(file);
            if (stats.isFile() && now - stats.mtimeMs > LEFTOVER_MS) {
              await rm(file, { force: true });
            }
          } catch {
            // Gone already.
          }
        }),
    );
  }
}

/**
 * Moves `from` to `to` only if nothing is at `to`; whether it did. A hard
 * link is made first, which fails where a file is, and then the old name is
 * taken away. A disk that has no hard links falls back to looking first.
 */
async function moveNew(from: string, to: string): Promise<boolean> {
  try {
    await link(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    const there = await lstat(to).then(
      () => true,
      () => false,
    );
    if (there) return false;
    try {
      await rename(from, to);
    } catch {
      // Said without Node's own words, which name the path.
      throw new Error('Offlane couldn’t save the recording.');
    }
    return true;
  }
  await rm(from, { force: true });
  return true;
}
