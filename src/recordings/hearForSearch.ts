// SPDX-License-Identifier: GPL-3.0-or-later
// Hears a recording of the Recordings Library for Search Recordings, only
// while the person has asked for recordings with no transcript to be
// transcribed for it: its sound is made into what speech engines read (16
// kHz mono WAV) in a folder of the core's own, and the engine Speak to Type
// uses writes each word with its times, in the Mac's language, as a
// meeting's are. The WAV is deleted however it ends. Nothing is written
// beside the recording: its words are kept only in the search's index.
//
// No Electron import: FFmpeg, the engines and the folder are passed in.
import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';

import type { EngineOffer } from '../../shared/engines';
import type { HelperRequests, HelperWord } from '../../shared/helper/protocol';
import { speakEngine, speakLanguage } from '../../shared/launcher/speakText';
import { MAX_SPEECH_SECONDS } from '../../shared/text/speechProblems';
import {
  tidyWords,
  type WordTimes,
  wrongScript,
} from '../../shared/text/words';
import { run } from '../engine/runner';
import type { HelperRunOptions } from '../helper/run';

export interface HearDeps {
  /** The app's FFmpeg, or null until it is installed. */
  ffmpeg: () => string | null;
  engines: {
    offers(): EngineOffer[];
    transcribe(
      id: string,
      request: HelperRequests['transcribe'],
      options: HelperRunOptions,
    ): Promise<unknown>;
  } | null;
  /** The engine picked for Speak to Type, and the person's vocabulary. */
  settings: () => { engine: string | null; vocabulary: string[] };
  /** The Mac's language, which a recording is taken to be in. */
  locale: () => string;
  /** The core's own folder for the sound being heard. */
  dir: string;
  /** Has FFmpeg run; the core's runner unless a test gives another. */
  run?: typeof run;
}

/** FFmpeg's arguments to make the sound engines read from `input`: no
 *  longer than one go of an engine. */
export function hearArgs(input: string, output: string): string[] {
  return [
    '-hide_banner',
    '-nostdin',
    '-v',
    'error',
    '-i',
    `file:${input}`,
    '-vn',
    '-t',
    String(MAX_SPEECH_SECONDS),
    '-ac',
    '1',
    '-ar',
    '16000',
    '-c:a',
    'pcm_s16le',
    '-y',
    `file:${output}`,
  ];
}

/** What hears a recording for the search: its words with their times, or
 *  null where no engine or FFmpeg can, or nothing was heard. */
export function hearForSearch(
  deps: HearDeps,
): (file: string, signal: AbortSignal) => Promise<WordTimes | null> {
  return async (file, signal) => {
    const engines = deps.engines;
    const ffmpeg = deps.ffmpeg();
    if (!engines || !ffmpeg) return null;
    const settings = deps.settings();
    const engine = speakEngine(engines.offers(), settings.engine);
    if (!engine) return null;
    const language = speakLanguage(deps.locale(), engine.languages);
    await mkdir(deps.dir, { recursive: true, mode: 0o700 });
    const sound = path.join(deps.dir, `${randomUUID()}.wav`);
    try {
      const made = await (deps.run ?? run)(ffmpeg, hearArgs(file, sound), {
        signal,
      });
      if (signal.aborted || made.killed || made.code !== 0) return null;
      const heard: HelperWord[] = [];
      await engines.transcribe(
        engine.id,
        {
          audio: sound,
          language,
          ...(settings.vocabulary.length > 0 && {
            vocabulary: settings.vocabulary,
          }),
          words: true,
        },
        { signal, onWords: (words) => heard.push(...words) },
      );
      const words = tidyWords(heard);
      if (words.length === 0 || wrongScript(language, words)) return null;
      return { words, language, engine: engine.id };
    } finally {
      await rm(sound, { force: true });
    }
  };
}

/** Deletes sound left in the folder by a core that was stopped while it
 *  heard a recording, as the core starts: the folder is the core's own. */
export async function sweepHeard(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}
