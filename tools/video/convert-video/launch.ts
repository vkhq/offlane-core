// SPDX-License-Identifier: GPL-3.0-or-later
import {
  already,
  choiceId,
  choicesFrom,
  defineLaunch,
  reencodes,
} from '../../launch';
import { options } from './options';
import { copiesVideo, type VideoFormat } from './plan';

/** The file names each format is saved with, so one isn't offered for a
 *  video already in it. */
const extensions: Record<string, string[]> = {
  MP4: ['mp4', 'm4v'],
  MOV: ['mov'],
  WebM: ['webm'],
  MKV: ['mkv'],
  AVI: ['avi'],
};

// One row a format: MP4, MOV and WebM before anything is typed.
export default defineLaunch({
  kind: 'choice',
  action: 'Convert',
  words: { doing: 'Converting', done: 'Converted' },
  choices: choicesFrom(options.format.options, {}, (format) => ({
    id: choiceId(format),
    title: `Convert to ${format}`,
    values: { format },
    pointless: already(format, extensions[format] ?? []),
    // What can't be decoded can still be copied, into a format that holds
    // it as it is.
    refuses: (facts) =>
      facts.videoCodec && !copiesVideo(format as VideoFormat, facts.videoCodec)
        ? reencodes(facts)
        : null,
  })),
});
