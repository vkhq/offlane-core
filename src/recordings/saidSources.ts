// SPDX-License-Identifier: GPL-3.0-or-later
// Where Search Recordings finds words (see ./saidIndex.ts): the recordings
// in the Recordings Library with a transcript beside them, as a meeting's
// is, preferring its words with their times; and the files transcribed in
// History, while their run and their transcript are there. Nothing is
// transcribed only to be searched, unless the person turns that on: then a
// recording of the library with no transcript is heard, one at a time, and
// its words are kept only in the index, never beside it.
//
// Each is named by a key the index hashes before it names anything on
// disk: a library recording by its file's name, a run by its id. A file is
// read only if it is a plain file of a sane size, and read as untrusted.
//
// No Electron import: the library, the runs and the engines are passed in.
import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

import { isRecordingName, titleOf } from '../../shared/recordings/library';
import {
  type Passage,
  passagesFromCues,
  passagesFromText,
  passagesFromWords,
  type SaidMoment,
} from '../../shared/recordings/said';
import {
  MAX_WORDS_FILE,
  type WordTimes,
  readWordTimes,
  WORDS_EXTENSION,
} from '../../shared/text/words';
import {
  decodeText,
  isTimed,
  MAX_TEXT_BYTES,
  parseCues,
  textKindOf,
} from '../../shared/textResult';
import type { ToolJob } from '../../shared/tools';
import { TRANSCRIBE_TOOL } from '../methods/recordingsLibrary';
import type { RecordingsLibrary } from './library';
import type { SaidCandidate, SaidLook, SaidSources } from './saidIndex';

/** The longest meeting transcript read: far more than eight hours of
 *  speech is. */
export const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;

const LIBRARY = 'library\0';
const HISTORY = 'history\0';

export interface SaidSourcesDeps {
  library: Pick<RecordingsLibrary, 'state' | 'idOfName'>;
  /** The runs in History. */
  runs: {
    list(): ToolJob[];
    outputsOf(id: string): string[];
  };
  /** Hears a recording's words, with their times; null where none were
   *  heard or no engine can. Only while the person has asked for it. */
  transcribe?: (file: string, signal: AbortSignal) => Promise<WordTimes | null>;
}

/** A file's size and time, if it is a plain file. */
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

/** A text file read whole, if it is no larger than `most`; null for one
 *  that isn't text. */
async function readText(file: string, most: number): Promise<string | null> {
  const found = await plainFile(file);
  if (!found || found.size > most) return null;
  return decodeText(await readFile(file));
}

export class RecordingSources implements SaidSources {
  constructor(private readonly deps: SaidSourcesDeps) {}

  async look(transcribe: boolean): Promise<SaidLook> {
    const unread: SaidLook['unread'] = [];
    const library = await this.library(transcribe);
    if (library === null) unread.push('library');
    return {
      candidates: [...(library ?? []), ...(await this.history())],
      unread,
    };
  }

  /**
   * The library's recordings with words: null where its folder can't be
   * read now, so what was kept of it stays; none where no folder is chosen,
   * so what was kept of another folder goes.
   */
  private async library(transcribe: boolean): Promise<SaidCandidate[] | null> {
    const folder = this.deps.library.state().folder;
    if (!folder) return [];
    let names: string[];
    try {
      names = await readdir(folder);
    } catch {
      return null;
    }
    const there = new Set(names);
    const candidates: SaidCandidate[] = [];
    for (const name of names) {
      if (!isRecordingName(name)) continue;
      const recording = await plainFile(path.join(folder, name));
      if (!recording) continue;
      const title = titleOf(name);
      const wordsName = `${title}${WORDS_EXTENSION}`;
      const textName = `${title}.txt`;
      const words = there.has(wordsName)
        ? await plainFile(path.join(folder, wordsName))
        : null;
      const text = there.has(textName)
        ? await plainFile(path.join(folder, textName))
        : null;
      const base = {
        key: `${LIBRARY}${name}`,
        source: 'library' as const,
        title,
        modified: recording.modified,
      };
      if (words || text) {
        candidates.push({
          ...base,
          print: [recording, words, text]
            .map((one) => (one ? `${one.size}:${one.modified}` : '-'))
            .join('/'),
          read: () =>
            this.libraryWords(
              words && path.join(folder, wordsName),
              text && path.join(folder, textName),
            ),
        });
      } else if (transcribe && this.deps.transcribe) {
        const hear = this.deps.transcribe;
        const file = path.join(folder, name);
        candidates.push({
          ...base,
          print: `heard/${recording.size}:${recording.modified}`,
          transcribed: true,
          read: async (signal) => {
            const heard = await hear(file, signal);
            return heard ? passagesFromWords(heard) : [];
          },
        });
      }
    }
    return candidates;
  }

  /** A library recording's passages: from its words where they can be
   *  read, as they have each word's time, else from its transcript. */
  private async libraryWords(
    words: string | null,
    text: string | null,
  ): Promise<Passage[] | null> {
    if (words) {
      const read = await readText(words, MAX_WORDS_FILE).catch(() => null);
      const times = read === null ? null : readWordTimes(read);
      if (times && times.words.length > 0) return passagesFromWords(times);
    }
    if (text) {
      const read = await readText(text, MAX_TRANSCRIPT_BYTES).catch(() => null);
      if (read !== null) return passagesFromText(read);
    }
    return null;
  }

  /** The files transcribed in History, while the run and its one
   *  transcript are there. */
  private async history(): Promise<SaidCandidate[]> {
    const candidates: SaidCandidate[] = [];
    for (const job of this.deps.runs.list()) {
      if (job.toolId !== TRANSCRIBE_TOOL || job.status !== 'done') continue;
      const outputs = this.deps.runs.outputsOf(job.id);
      const [output] = outputs;
      const kind = outputs.length === 1 ? textKindOf(output) : null;
      if (!kind) continue;
      const found = await plainFile(output);
      if (!found || found.size > MAX_TEXT_BYTES) continue;
      candidates.push({
        key: `${HISTORY}${job.id}`,
        source: 'history',
        title: path.basename(job.input) || 'Transcript',
        print: `${found.size}:${found.modified}`,
        modified: job.createdAt,
        read: async () => {
          const text = await readText(output, MAX_TEXT_BYTES).catch(() => null);
          if (text === null) return null;
          return isTimed(kind)
            ? passagesFromCues(parseCues(text))
            : passagesFromText(text);
        },
      });
    }
    return candidates;
  }

  /**
   * Where a passage found is to be opened: the library recording, by the
   * id the library names it by now, or the run in History; null where it
   * is gone.
   */
  async momentOf(key: string, at: number | null): Promise<SaidMoment | null> {
    const when = at ?? 0;
    if (key.startsWith(LIBRARY)) {
      const id = await this.deps.library.idOfName(key.slice(LIBRARY.length));
      return id ? { recording: id, at: when } : null;
    }
    if (key.startsWith(HISTORY)) {
      const id = key.slice(HISTORY.length);
      const job = this.deps.runs
        .list()
        .find((one) => one.id === id && one.status === 'done');
      return job ? { job: id, at: when } : null;
    }
    return null;
  }

  /** The Recordings Library's folder, if one is chosen. */
  folder(): string | null {
    return this.deps.library.state().folder;
  }

  /** The key a library recording's words are kept by. */
  static libraryKey(name: string): string {
    return `${LIBRARY}${name}`;
  }

  /** The key a run's words are kept by. */
  static historyKey(id: string): string {
    return `${HISTORY}${id}`;
  }
}
