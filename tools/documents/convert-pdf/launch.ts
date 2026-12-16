// SPDX-License-Identifier: GPL-3.0-or-later
import {
  choiceId,
  choicesFrom,
  defineLaunch,
  needsPassword,
} from '../../launch';
import { type PdfFormat, options } from './options';

/** What each format's row is found by: the common conversion that ends in
 *  it ("PDF to Word"), then its own names. */
const words: Record<PdfFormat, readonly string[]> = {
  Word: ['pdf to word', 'pdf to docx', 'pdf to doc', 'word', 'docx'],
  Excel: ['pdf to excel', 'pdf to xlsx', 'excel', 'xlsx', 'table'],
  PowerPoint: [
    'pdf to powerpoint',
    'pdf to pptx',
    'pdf to ppt',
    'pdf to slides',
    'powerpoint',
    'pptx',
  ],
  'PDF/A': ['pdf to pdf/a', 'pdf to pdfa', 'pdf/a', 'pdfa', 'archive'],
  CSV: ['pdf to csv', 'csv', 'table to csv'],
  Markdown: ['pdf to markdown', 'pdf to md', 'markdown', 'md'],
  HTML: ['pdf to html', 'pdf to web page', 'html'],
  EPUB: ['pdf to epub', 'pdf to ebook', 'epub', 'ebook'],
  RTF: ['pdf to rtf', 'rich text', 'rtf'],
  'OpenDocument Text': ['pdf to odt', 'odt', 'opendocument'],
  'OpenDocument Spreadsheet': ['pdf to ods', 'ods'],
  'OpenDocument Presentation': ['pdf to odp', 'odp'],
};

// One row a format, as its options list them: Word, Excel and PowerPoint
// first. Word, the format most asked for, is offered whatever format was
// used last. A locked PDF's password is given on the tool's page, which
// its rows open instead.
export default defineLaunch({
  kind: 'choice',
  action: 'Convert',
  words: { doing: 'Converting', done: 'Converted' },
  needsPage: needsPassword,
  lead: choiceId('Word'),
  choices: choicesFrom(options.format.options, {}, (format) => ({
    id: choiceId(format),
    title: `Convert PDF to ${format}`,
    values: { format },
    words: words[format as PdfFormat] ?? [],
  })),
});
