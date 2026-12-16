// SPDX-License-Identifier: GPL-3.0-or-later
import { defineTool } from '../../manifest';

export default defineTool({
  id: 'convert-pdf',
  name: 'Convert PDF',
  description:
    'Make PDFs into Word, Excel, PowerPoint, OpenDocument, RTF, CSV, Markdown, HTML, EPUB or PDF/A files.',
  icon: 'FilePdf',
  accepts: ['pdf'],
  // The Office document converter makes most of its formats.
  requires: ['documents'],
  keywords: [
    'pdf to word',
    'pdf to docx',
    'pdf to doc',
    'pdf to excel',
    'pdf to xlsx',
    'pdf to powerpoint',
    'pdf to pptx',
    'pdf to csv',
    'pdf to markdown',
    'pdf to md',
    'pdf to html',
    'pdf to epub',
    'pdf to pdf/a',
    'pdf to pdfa',
    'pdf to odt',
    'pdf to ods',
    'pdf to odp',
    'pdf to rtf',
    'pdf/a',
    'pdfa',
    'archive pdf',
    'edit pdf in word',
    'pdf table to excel',
    'opendocument',
  ],
});
