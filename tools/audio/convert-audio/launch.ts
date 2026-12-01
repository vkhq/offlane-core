// SPDX-License-Identifier: GPL-3.0-or-later
import { already, choiceId, choicesFrom, defineLaunch } from '../../launch';
import { options } from './options';

/** The file names each format is saved with, so one isn't offered for a
 *  file already in it. ALAC is an .m4a too, but so is M4A's AAC, so the
 *  name alone doesn't say. */
const extensions: Record<string, string[]> = {
  MP3: ['mp3'],
  M4A: ['m4a'],
  WAV: ['wav', 'wave'],
  FLAC: ['flac'],
  OGG: ['ogg', 'oga'],
  Opus: ['opus'],
  AIFF: ['aiff', 'aif'],
};

// One row a format, as its options list them: MP3, M4A and WAV first; the
// rest once something is typed.
export default defineLaunch({
  kind: 'choice',
  action: 'Convert',
  words: { doing: 'Converting', done: 'Converted' },
  remember: ['bitrate'],
  choices: choicesFrom(options.format.options, {}, (format) => ({
    id: choiceId(format),
    title: `Convert to ${format}`,
    values: { format },
    pointless: already(format, extensions[format] ?? []),
  })),
});
