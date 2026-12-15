// SPDX-License-Identifier: GPL-3.0-or-later
import { defineOptions, password, select } from '../../options';

/** Each format a PDF can be made into, by the name its Format option
 *  shows, with the extension its file is saved with: the common ones
 *  first, then OpenDocument's and RTF. */
export const FORMATS = {
  Word: 'docx',
  Excel: 'xlsx',
  PowerPoint: 'pptx',
  'PDF/A': 'pdf',
  CSV: 'csv',
  Markdown: 'md',
  HTML: 'html',
  EPUB: 'epub',
  RTF: 'rtf',
  'OpenDocument Text': 'odt',
  'OpenDocument Spreadsheet': 'ods',
  'OpenDocument Presentation': 'odp',
} as const;

export type PdfFormat = keyof typeof FORMATS;

/** The format names in the order the Format option lists them. */
export const FORMAT_NAMES = Object.keys(FORMATS) as PdfFormat[];

export const isPdfFormat = (value: unknown): value is PdfFormat =>
  typeof value === 'string' && Object.hasOwn(FORMATS, value);

/** The formats made of the PDF's own text alone, with nothing to
 *  download: the Office document converter makes none of them. */
export const TEXT_FORMATS: readonly PdfFormat[] = ['Markdown', 'HTML', 'EPUB'];

export const options = defineOptions({
  format: select('Format', [...FORMAT_NAMES]),
  // A locked PDF's password: kept in main, and named by a ticket in a run.
  password: password('Password', 'If it has one'),
});
