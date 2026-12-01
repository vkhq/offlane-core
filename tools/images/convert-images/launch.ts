// SPDX-License-Identifier: GPL-3.0-or-later
import { already, choiceId, choicesFrom, defineLaunch } from '../../launch';
import { options } from './options';

/** The file names each format is saved with, so one isn't offered for a
 *  picture already in it. */
const extensions: Record<string, string[]> = {
  JPEG: ['jpg', 'jpeg', 'jpe'],
  PNG: ['png'],
  WebP: ['webp'],
  HEIC: ['heic', 'heif'],
  AVIF: ['avif'],
  TIFF: ['tif', 'tiff'],
};

// One row a format, as its options list them: JPEG, PNG and WebP first;
// HEIC, AVIF and TIFF once something is typed.
export default defineLaunch({
  kind: 'choice',
  action: 'Convert',
  words: { doing: 'Converting', done: 'Converted' },
  choices: choicesFrom(options.format.options, {}, (format) => ({
    id: choiceId(format),
    title: `Convert to ${format}`,
    values: { format },
    pointless: already(format, extensions[format] ?? []),
  })),
});
