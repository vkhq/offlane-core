// SPDX-License-Identifier: GPL-3.0-or-later
import { defineOptions, engine, select } from '../../options';

/** Each format a document can be made into, by the name its Format option
 *  shows, with the extension its file is saved with: the common ones
 *  first. */
export const FORMATS = {
  Word: 'docx',
  Markdown: 'md',
  HTML: 'html',
  EPUB: 'epub',
  'Plain Text': 'txt',
  OpenDocument: 'odt',
  RTF: 'rtf',
} as const;

export type DocumentFormat = keyof typeof FORMATS;

/** The format names in the order the Format option lists them. */
export const FORMAT_NAMES = Object.keys(FORMATS) as DocumentFormat[];

export const isDocumentFormat = (value: unknown): value is DocumentFormat =>
  typeof value === 'string' && Object.hasOwn(FORMATS, value);

/** The extensions of files already in each format, which making into it
 *  would change nothing worth having. */
export const SAME_FORMAT: Record<DocumentFormat, readonly string[]> = {
  Word: ['docx'],
  Markdown: ['md', 'markdown'],
  HTML: ['html', 'htm'],
  EPUB: ['epub'],
  'Plain Text': ['txt'],
  OpenDocument: ['odt'],
  RTF: ['rtf'],
};

export const options = defineOptions({
  // The document converter, downloaded; first in the bar, as it must be
  // there before anything runs.
  engine: engine('document'),
  format: select('Format', [...FORMAT_NAMES]),
});
