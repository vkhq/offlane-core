// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch, needsPassword } from '../../launch';

// A picture or a PDF is enough: its text is read in the language the Mac
// finds and saved in the format last chosen. A locked PDF opens the tool,
// for its password to be typed there. A searchable copy is what a scan
// needs before it is converted, so Convert PDF to Word is offered first
// for it; and for a scan, Extract Text itself is offered first.
export default defineLaunch({
  kind: 'instant',
  action: 'Extract Text',
  words: { doing: 'Extracting text from', done: 'Extracted text from' },
  remember: ['format', 'keepLineBreaks'],
  detail: (values) => String(values.format),
  needsPage: needsPassword,
  firstFor: ({ scanned }) => scanned === true,
  next: (values) =>
    values.format === 'Searchable PDF'
      ? [{ toolId: 'convert-pdf', choice: 'word' }]
      : [],
});
