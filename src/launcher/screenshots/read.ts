// SPDX-License-Identifier: GPL-3.0-or-later
// Reads the text in one picture for the queue (./queue.ts): with macOS's
// own text recognition first, and with Tesseract when that can't be used
// here or fails. When neither does and macOS's only wasn't ready, it is
// tried once more: last, as whoever asked may not wait long, and the other
// engine can start at once. Which engine read it is answered with the
// text. When neither does, whose fault it was is answered instead (the
// picture's, or that no engine could be used), as the queue treats the two
// differently.
// No Electron import: tests pass in what runs an engine.
import type { HelperResults } from '../../../shared/helper/protocol';
import {
  type ReadBlame,
  TEXT_ENGINES,
  type TextEngine,
  overallBlame,
  readBlame,
  textOfLines,
} from '../../../shared/launcher/screenshots';
import { runEngine } from '../../engines';
import {
  recognizerNotReady,
  waitToRecognizeAgain,
} from '../../engines/recognizeText';
import { HelperError } from '../../helper/run';

import type { ReadPicture } from './queue';

/** Has `engine` recognize the text in the picture at `file`. Rejects with
 *  a HelperError where the engine says why, and with anything else where
 *  the engine can't be used at all. */
export type RecognizeWith = (
  engine: TextEngine,
  file: string,
  signal: AbortSignal,
) => Promise<HelperResults['recognize-text']>;

/** The app's engines, in whatever languages each finds by itself. */
const appRecognize: RecognizeWith = (engine, file, signal) =>
  runEngine(
    'text',
    engine,
    {
      command: 'recognize-text',
      input: { images: [file], languages: 'auto' },
    },
    { signal },
  );

/** What reads a picture's text on the first engine that can. */
export function pictureReader(
  recognize: RecognizeWith = appRecognize,
): ReadPicture {
  return async (file, signal) => {
    const read = async (engine: TextEngine) => {
      const { pages } = await recognize(engine, file, signal);
      const lines = pages.flatMap((page) => page.lines);
      return { ok: true, text: textOfLines(lines), engine } as const;
    };
    const blames: ReadBlame[] = [];
    // The first engine that failed only because it wasn't ready.
    let again: { engine: TextEngine; error: HelperError } | null = null;
    for (const engine of TEXT_ENGINES) {
      if (signal.aborted) break;
      try {
        return await read(engine);
      } catch (error) {
        // An engine that isn't downloaded, or isn't ready, rejects with
        // something other than its own failure codes.
        blames.push(
          error instanceof HelperError ? readBlame(error.code) : 'engine',
        );
        if (recognizerNotReady(error)) again ??= { engine, error };
      }
    }
    if (again && !signal.aborted) {
      const { engine, error } = again;
      console.warn(
        `[screenshots] Text recognition on ${engine} wasn’t ready (${error.code}): ${error.message} It is tried once more.`,
      );
      try {
        await waitToRecognizeAgain(signal);
        return await read(engine);
      } catch {
        // Whose fault it was is as the first tries said.
      }
    }
    return { ok: false, blame: overallBlame(blames) };
  };
}
