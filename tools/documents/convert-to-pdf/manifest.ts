// SPDX-License-Identifier: GPL-3.0-or-later
import { defineTool } from '../../manifest';

/** The files the Office document converter makes into PDFs, which need the
 *  Documents toolkit: Word, Excel, PowerPoint, OpenDocument, RTF, plain
 *  text and CSV. */
const office = [
  'docx',
  'dotx',
  'doc',
  'rtf',
  'odt',
  'txt',
  'csv',
  'pptx',
  'ppt',
  'odp',
  'xlsx',
  'xls',
  'ods',
];

export default defineTool({
  id: 'convert-to-pdf',
  name: 'Convert to PDF',
  description:
    'Make PDFs of Word, Excel, PowerPoint, Markdown, HTML, EPUB and other documents.',
  icon: 'FileOutput',
  // Of documents, only those below. Markdown, HTML, books and comics are
  // made into PDFs with nothing to download; Office files need the
  // Documents toolkit, which is asked for only when one is chosen.
  accepts: ['document'],
  extensions: [
    ...office,
    'md',
    'markdown',
    'html',
    'htm',
    'epub',
    'mobi',
    'fb2',
    'cbz',
    'cbt',
  ],
  requiresFor: { documents: office },
  keywords: [
    'pdf',
    // The kinds of file it takes, on their own, so a search for any of them
    // finds it as well as the tool that converts them to something else.
    'word',
    'excel',
    'powerpoint',
    'spreadsheet',
    'docx',
    'xlsx',
    'pptx',
    'make pdf',
    'save as pdf',
    'print to pdf',
    'word to pdf',
    'docx to pdf',
    'doc to pdf',
    'excel to pdf',
    'xlsx to pdf',
    'spreadsheet to pdf',
    'powerpoint to pdf',
    'pptx to pdf',
    'slides to pdf',
    'odt to pdf',
    'opendocument',
    'rtf to pdf',
    'text to pdf',
    'txt to pdf',
    'csv to pdf',
    'markdown to pdf',
    'md to pdf',
    'html to pdf',
    'web page to pdf',
    'epub to pdf',
    'ebook to pdf',
    'mobi to pdf',
    'fb2 to pdf',
    'comic to pdf',
    'cbz to pdf',
  ],
});
