// The video a subtitle file's times are from, so Burn In Subtitles can be
// offered with both: a transcript's own video, or the video under a
// translation of one. Found from the runs that made each file, never from
// anything a page says.
//
// No Electron, Node or React imports, so the unit tests load it.
import { fileKindOf } from '../fileKinds';
import { isTimed, textKindOf } from '../textResult';

/** What is known of the finished runs, from the tool queue's records. */
export interface SubtitleRuns {
  /** The finished run that made `file`; undefined for a file none made. */
  madeBy(file: string): { id: string; toolId: string } | undefined;
  /** The file a finished run's times are from (ToolQueue.sourceOf). */
  sourceOf(id: string): string | undefined;
  /** What a finished run's output `file` was made from. */
  inputOf(file: string): string | undefined;
}

/** Tools whose subtitles keep the times of the subtitles they were given:
 *  a translation's cues are the original's. */
const KEEPS_TIMES: ReadonlySet<string> = new Set(['translate']);

/** No chain of runs is longer than this; a loop in the records ends here. */
const MOST_RUNS = 10;

/**
 * The video whose times subtitle file `file` has: the file its transcript
 * was made from, through any translations of it. Null for a file that isn't
 * subtitles, one made by a run `may` refuses, one heard from a sound
 * rather than a video, or one whose times came from somewhere else.
 */
export function videoUnderSubtitles(
  file: string,
  runs: SubtitleRuns,
  may: (id: string) => boolean,
): string | null {
  let current = file;
  for (let step = 0; step < MOST_RUNS; step += 1) {
    const kind = textKindOf(current);
    if (!kind || !isTimed(kind)) return null;
    const run = runs.madeBy(current);
    if (!run || !may(run.id)) return null;
    const source = runs.sourceOf(run.id);
    if (source) return fileKindOf(source) === 'video' ? source : null;
    if (!KEEPS_TIMES.has(run.toolId)) return null;
    const input = runs.inputOf(current);
    if (!input) return null;
    current = input;
  }
  return null;
}
