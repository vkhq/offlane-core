// SPDX-License-Identifier: GPL-3.0-or-later
// Reads the text in one picture for the queue (./queue.ts): with macOS's
// own text recognition first, and with Tesseract when that can't be used
// here or fails. Which engine read it is answered with the text. When
// neither does, whose fault it was is answered instead (the picture's, or
// that no engine could be used), as the queue treats the two differently.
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
    const blames: ReadBlame[] = [];
    for (const engine of TEXT_ENGINES) {
      if (signal.aborted) break;
      try {
        const { pages } = await recognize(engine, file, signal);
        const lines = pages.flatMap((page) => page.lines);
        return { ok: true, text: textOfLines(lines), engine };
      } catch (error) {
        // An engine that isn't downloaded, or isn't ready, rejects with
        // something other than its own failure codes.
        blames.push(
          error instanceof HelperError ? readBlame(error.code) : 'engine',
        );
      }
    }
    return { ok: false, blame: overallBlame(blames) };
  };
}
