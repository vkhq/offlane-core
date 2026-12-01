// SPDX-License-Identifier: GPL-3.0-or-later
import { choiceId, choicesFrom, defineLaunch } from '../../launch';
import { options } from './options';

// Its tracks are picked in its editor. A video with one has nothing to
// pick, so it runs on that one; with several, or until it is known how
// many, the tool opens to pick them.
export default defineLaunch({
  kind: 'choice',
  action: 'Extract',
  words: { doing: 'Extracting audio from', done: 'Extracted audio from' },
  remember: ['bitrate'],
  defaultsFor: ({ audioTracks }) =>
    audioTracks === 1 ? { tracks: '0' } : null,
  refuses: ({ audioTracks }) =>
    audioTracks === 0 ? 'This video has no sound' : null,
  choices: choicesFrom(options.format.options, {}, (format) => ({
    id: choiceId(format),
    title:
      format === 'Original'
        ? 'Extract Original Audio'
        : `Extract Audio as ${format}`,
    values: { format },
  })),
});
