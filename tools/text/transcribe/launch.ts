// SPDX-License-Identifier: GPL-3.0-or-later
import { TRANSCRIPT_FORMATS } from '../../../shared/text/subtitles';
import {
  choiceId,
  choicesFrom,
  defineLaunch,
  type HeldFacts,
} from '../../launch';

/** Says there is nothing to hear in a file with no sound track. */
const silent = ({ audioTracks, kind }: HeldFacts) =>
  audioTracks === 0
    ? kind === 'video'
      ? 'This video has no sound'
      : 'This file has no sound'
    : null;

// One row a format: Plain Text and SRT first, VTT once something is typed.
// The language is the one used last, or the person's own, of those this
// Mac can transcribe, chosen by main; one still to download from Apple
// dims the rows, and ↵ opens the page, which offers it.
export default defineLaunch({
  kind: 'choice',
  action: 'Transcribe',
  words: { doing: 'Transcribing', done: 'Transcribed' },
  remember: ['language', 'timestamps'],
  refuses: silent,
  choices: choicesFrom([...TRANSCRIPT_FORMATS], {}, (format) => ({
    id: choiceId(format),
    title: `Transcribe as ${format}`,
    values: { format },
    words: format === 'Plain Text' ? ['text', 'txt'] : ['subtitles'],
  })),
});
