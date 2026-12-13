// SPDX-License-Identifier: GPL-3.0-or-later
// The words of a file being cut by its words, with their times: those kept
// beside a recording of the Recordings Library, as a meeting's are, or else
// heard, but only once the person has asked for that on Cut by Words' page.
// Words heard are kept in memory only, for the last few files, so the
// tool's run cuts by the very words the page showed; nothing is written
// beside the person's file, nor anywhere else. They go when the core
// stops.
//
// One owner: the page's method reads through this, and so does the tool,
// by `knownWordsOf`, which never starts hearing a file.
//
// No Electron import: the library's folder and the hearing are passed in.
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import {
  MAX_WORDS_FILE,
  readWordTimes,
  wordsFileFor,
  type WordTimes,
} from '../../shared/text/words';
import { speakEngine } from '../../shared/launcher/speakText';
import { decodeText } from '../../shared/textResult';
import { LoudnessReads } from '../methods/silences';
import { type HearDeps, hearForSearch } from '../recordings/hearForSearch';

/** Where a file's words came from: kept beside it, or heard just now. */
export type WordsSource = 'kept' | 'heard';

/** Said where a file can't be heard as FFmpeg isn't there. */
export const NO_FFMPEG = 'FFmpeg isn’t installed yet.';

/** Said where no speech engine is ready to hear a file. */
export const NO_SPEECH_ENGINE = 'No speech engine is ready to hear it yet.';

/** What hears a file: the engine and vocabulary Speak to Type uses, in
 *  the Mac's language, as Search Recordings hears a recording. */
export type FileWordsDeps = HearDeps & {
  /** The Recordings Library's folder, if one is chosen. */
  libraryFolder: () => string | null;
  /** Hears a file's words with their times; null where none were heard.
   *  As Search Recordings does unless a test gives another. */
  hear?: (file: string, signal: AbortSignal) => Promise<WordTimes | null>;
};

/** A plain file's size and time, or null. */
async function plainFile(
  file: string,
): Promise<{ size: number; modified: number } | null> {
  try {
    const stats = await lstat(file);
    return stats.isFile()
      ? { size: stats.size, modified: Math.floor(stats.mtimeMs) }
      : null;
  } catch {
    return null;
  }
}

export class FileWords {
  /** Words heard, shared by the callers that ask for the same file, kept
   *  for the last two; see LoudnessReads. */
  readonly #heard = new LoudnessReads<WordTimes | null>();

  readonly #hear: (
    file: string,
    signal: AbortSignal,
  ) => Promise<WordTimes | null>;

  constructor(private readonly deps: FileWordsDeps) {
    this.#hear = deps.hear ?? hearForSearch(deps);
  }

  /** Why no file can be heard now, in words, or null where one can. */
  hearProblem(): string | null {
    if (!this.deps.ffmpeg()) return NO_FFMPEG;
    const engines = this.deps.engines;
    if (
      !engines ||
      !speakEngine(engines.offers(), this.deps.settings().engine)
    ) {
      return NO_SPEECH_ENGINE;
    }
    return null;
  }

  /** What a file's hearing is kept by: its path, size and time, so a file
   *  changed in place is heard again. Null where it isn't a plain file. */
  async #key(file: string): Promise<string | null> {
    const found = await plainFile(file);
    return found ? JSON.stringify([file, found.size, found.modified]) : null;
  }

  /**
   * The words kept beside `file`, read as untrusted: only for a recording
   * in the Recordings Library's folder, whose words Offlane wrote there
   * itself ("Talk.m4a" has its words in "Talk.words.json"), from a plain
   * file of a sane size. Null where there are none.
   */
  async kept(file: string): Promise<WordTimes | null> {
    const folder = this.deps.libraryFolder();
    if (!folder) return null;
    try {
      const [real, library] = await Promise.all([
        realpath(path.dirname(file)),
        realpath(folder),
      ]);
      if (real !== library) return null;
    } catch {
      return null;
    }
    const beside = path.join(
      path.dirname(file),
      wordsFileFor(path.basename(file)),
    );
    const found = await plainFile(beside);
    if (!found || found.size > MAX_WORDS_FILE) return null;
    try {
      const text = decodeText(await readFile(beside));
      const times = text === null ? null : readWordTimes(text);
      return times && times.words.length > 0 ? times : null;
    } catch {
      return null;
    }
  }

  /**
   * A file's words and where they came from: kept beside it, else heard
   * already, else heard now where `hear` says the person asked for that.
   * Null where it has none kept and wasn't to be heard. Throws, in words,
   * where it can't be heard or nothing was.
   */
  async words(
    file: string,
    { hear, signal }: { hear: boolean; signal: AbortSignal },
  ): Promise<{ times: WordTimes; source: WordsSource } | null> {
    const kept = await this.kept(file);
    if (kept) return { times: kept, source: 'kept' };
    const key = await this.#key(file);
    if (!key) throw new Error('That file is no longer available.');
    const done = await this.#heard.done(key);
    if (done) return { times: done, source: 'heard' };
    if (!hear) return null;
    const problem = this.hearProblem();
    if (problem) throw new Error(problem);
    const times = await this.#heard.get(
      key,
      (stop) => this.#hear(file, stop),
      signal,
    );
    if (!times) throw new Error('No words could be heard in this file.');
    return { times, source: 'heard' };
  }

  /** A file's words where they are kept beside it or were heard already;
   *  never hears it. What the tool cuts by. */
  async known(file: string): Promise<WordTimes | null> {
    const kept = await this.kept(file);
    if (kept) return kept;
    const key = await this.#key(file);
    return key ? ((await this.#heard.done(key)) ?? null) : null;
  }

  /** Stops every hearing and forgets every word heard: the core is
   *  stopping. */
  stopAll(): void {
    this.#heard.stopAll();
  }
}

let current: FileWords | null = null;

/** Sets the core's file words, once it has made them (tests: a fake). */
export function setFileWords(next: FileWords | null): void {
  current = next;
}

/** A file's words, kept beside it or heard for Cut by Words' page, for
 *  the tool's run; null where there are none at hand. */
export function knownWordsOf(file: string): Promise<WordTimes | null> {
  return current ? current.known(file) : Promise.resolve(null);
}
