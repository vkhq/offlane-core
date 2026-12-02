// Recordings made in the page (Record Audio). A recording is written to
// disk as it is made, a piece every second, so a crash or a closed window
// loses at most the last moment of it; it is kept here until a tool has run
// on it. Each is in a folder of its own, under a name a person reads
// ("Recording 2026-11-20 at 10.15.32.webm"), as a tool names its output
// after it.
//
// While a recording is being made, its folder holds a marker file. One
// still marked when the app starts again was never finished: it is offered
// to the page once ("A recording from 10:42 wasn't saved. Keep it?"), and
// its marker goes as it is offered, so it is never offered a second time.
// Finished recordings older than a day are swept away when the app starts;
// unfinished ones are kept a week, so one cut short on a Friday can still
// be kept on Monday.
//
// No Electron import, so it can be driven by plain Node in tests.
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

/** The kinds of recording the page makes, and their extensions. */
const extensions: Record<string, string> = {
  'audio/webm': 'webm',
  'audio/mp4': 'm4a',
  'audio/ogg': 'ogg',
};

/** The most one recording may be: about 9 hours of 256 kbps audio. */
export const maxRecordingBytes = 1024 * 1024 * 1024;

/** The most one piece of a recording may be; the page sends one a second. */
export const maxPieceBytes = 16 * 1024 * 1024;

/** The file in a recording's folder while it is being made. It holds the
 *  time the recording started, in milliseconds. */
const unfinishedMarker = '.unfinished';

const day = 24 * 60 * 60 * 1000;

/** Words for a file error, without the path Node puts in its own: the page
 *  is never told where a recording is. */
function plainError(error: unknown): Error {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return new Error(
    code === 'ENOSPC'
      ? 'There isn’t enough free space to keep recording.'
      : 'Offlane couldn’t write the recording to disk.',
  );
}

const pad = (value: number) => String(value).padStart(2, '0');

/** "Recording 2026-11-20 at 10.15.32", in local time. */
export function recordingName(when = new Date()) {
  const date = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`;
  const time = `${pad(when.getHours())}.${pad(when.getMinutes())}.${pad(when.getSeconds())}`;
  return `Recording ${date} at ${time}`;
}

/** A finished recording: its path, and the name and type to show. */
export type SavedRecording = {
  path: string;
  name: string;
  type: string;
  size: number;
};

/** A recording not finished when the app last ran, as the page is told of
 *  it: an id to keep or delete it by, and when it was started. */
export type LeftoverRecording = { id: string; when: number };

type Take = {
  /** The page it belongs to (its web contents' id): no other may touch it. */
  owner: number;
  folder: string;
  file: string;
  name: string;
  type: string;
  bytes: number;
  /** Still being made, so it takes more pieces. One left from before, being
   *  offered, takes none. */
  open: boolean;
};

export class Recordings {
  private takes = new Map<string, Take>();
  /** Recordings left unfinished when the app last ran, newest first, not
   *  yet offered: folder names in `dir`. */
  private leftovers: string[] = [];

  constructor(private dir: string) {}

  /**
   * Starts a recording for the page `owner`; returns the id it sends each
   * piece with. `type` is the MediaRecorder's MIME type, parameters and all
   * ("audio/webm;codecs=opus").
   */
  begin(owner: number, type: string, when = new Date()): string {
    const mime = type.split(';')[0].trim().toLowerCase();
    const ext = extensions[mime];
    if (!ext) throw new Error("Offlane can't save that kind of recording.");
    const id = randomUUID();
    const folder = path.join(this.dir, id);
    const name = `${recordingName(when)}.${ext}`;
    const file = path.join(folder, name);
    try {
      mkdirSync(folder, { recursive: true });
      // Marked before anything is written: a crash at any point after this
      // leaves a recording that is offered, or an empty one that is removed.
      writeFileSync(
        path.join(folder, unfinishedMarker),
        String(when.getTime()),
        'utf8',
      );
      // Made here, never one that was there before.
      writeFileSync(file, new Uint8Array(), { flag: 'wx' });
    } catch (error) {
      rmSync(folder, { recursive: true, force: true });
      throw plainError(error);
    }
    this.takes.set(id, {
      owner,
      folder,
      file,
      name,
      type: mime,
      bytes: 0,
      open: true,
    });
    return id;
  }

  /** Adds the next piece to a recording the page `owner` is making. */
  append(owner: number, id: string, data: Uint8Array) {
    const take = this.own(owner, id);
    if (!take.open) throw new Error('That recording is already finished.');
    if (data.byteLength > maxPieceBytes) throw new Error('Invalid recording');
    if (take.bytes + data.byteLength > maxRecordingBytes) {
      throw new Error('The recording is too long to save.');
    }
    try {
      appendFileSync(take.file, data);
    } catch (error) {
      throw plainError(error);
    }
    take.bytes += data.byteLength;
  }

  /**
   * Finishes a recording, or keeps one left from before that was offered:
   * from now on it is an ordinary file a tool can run on.
   */
  finish(owner: number, id: string): SavedRecording {
    const take = this.own(owner, id);
    this.takes.delete(id);
    let size: number;
    try {
      size = statSync(take.file).size;
    } catch {
      rmSync(take.folder, { recursive: true, force: true });
      throw new Error('The recording isn’t there any more.');
    }
    if (size === 0) {
      rmSync(take.folder, { recursive: true, force: true });
      throw new Error('The recording is empty.');
    }
    rmSync(path.join(take.folder, unfinishedMarker), { force: true });
    return { path: take.file, name: take.name, type: take.type, size };
  }

  /** Throws a recording away: one being made, or one offered from before. */
  discard(owner: number, id: string) {
    const take = this.own(owner, id);
    this.takes.delete(id);
    rmSync(take.folder, { recursive: true, force: true });
  }

  /**
   * Finds the recordings left unfinished when the app last ran. Called once
   * as the app starts, before any page records; empty ones are removed.
   */
  recover() {
    const found: { folder: string; when: number }[] = [];
    for (const folder of this.folders()) {
      if (this.takes.has(folder)) continue;
      const full = path.join(this.dir, folder);
      try {
        // Only a folder of ours, not a link put in its place.
        if (!lstatSync(full).isDirectory()) continue;
        const when = Number(
          readFileSync(path.join(full, unfinishedMarker), 'utf8'),
        );
        if (!Number.isFinite(when)) continue;
        if (this.audioIn(full) === null) {
          rmSync(full, { recursive: true, force: true });
          continue;
        }
        found.push({ folder, when });
      } catch {
        // Finished, or not ours: not a leftover.
      }
    }
    this.leftovers = found
      .sort((a, b) => b.when - a.when)
      .map(({ folder }) => folder);
  }

  /**
   * The next recording left unfinished when the app last ran, offered to
   * the page `owner`, or null if there is none. Each is offered once: it is
   * no longer marked unfinished, so it isn't offered again after a restart
   * either, and goes with the day's sweep if it is never answered.
   */
  leftover(owner: number): LeftoverRecording | null {
    for (;;) {
      const id = this.leftovers.shift();
      if (id === undefined) return null;
      const folder = path.join(this.dir, id);
      const marker = path.join(folder, unfinishedMarker);
      try {
        const when = Number(readFileSync(marker, 'utf8'));
        const found = this.audioIn(folder);
        if (!Number.isFinite(when) || found === null) continue;
        rmSync(marker, { force: true });
        this.takes.set(id, {
          owner,
          folder,
          file: path.join(folder, found.name),
          name: found.name,
          type: found.type,
          bytes: 0,
          open: false,
        });
        return { id, when };
      } catch {
        // Gone since the app started: the next one.
      }
    }
  }

  /**
   * Removes finished recordings made more than `maxAgeMs` ago, and
   * unfinished ones after `unfinishedMs`.
   */
  sweep(maxAgeMs = day, now = Date.now(), unfinishedMs = 7 * day) {
    for (const folder of this.folders()) {
      if (this.takes.has(folder)) continue;
      const full = path.join(this.dir, folder);
      try {
        let unfinished = true;
        try {
          statSync(path.join(full, unfinishedMarker));
        } catch {
          unfinished = false;
        }
        const age = now - statSync(full).mtimeMs;
        if (age > (unfinished ? unfinishedMs : maxAgeMs)) {
          rmSync(full, { recursive: true, force: true });
        }
      } catch {
        // Gone already, or not ours to remove.
      }
    }
  }

  /** A recording of this page's, by its id; anything else is refused. */
  private own(owner: number, id: string): Take {
    const take = this.takes.get(id);
    if (!take || take.owner !== owner) throw new Error('Invalid recording');
    return take;
  }

  private folders(): string[] {
    try {
      return readdirSync(this.dir);
    } catch {
      return []; // None made yet.
    }
  }

  /** The one recording in a folder, if it is a plain file with something
   *  in it, and of a kind the page makes. */
  private audioIn(folder: string): { name: string; type: string } | null {
    const names = readdirSync(folder).filter(
      (name) => name !== unfinishedMarker,
    );
    if (names.length !== 1) return null;
    const [name] = names;
    const ext = path.extname(name).slice(1).toLowerCase();
    const type = Object.keys(extensions).find(
      (mime) => extensions[mime] === ext,
    );
    if (!type || !name.startsWith('Recording ')) return null;
    // Not followed: a link put in its place isn't read through.
    const stats = lstatSync(path.join(folder, name), {
      throwIfNoEntry: false,
    });
    if (!stats?.isFile() || stats.size === 0) return null;
    return { name, type };
  }
}
