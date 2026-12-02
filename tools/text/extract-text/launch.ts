// SPDX-License-Identifier: GPL-3.0-or-later
import { defineLaunch, needsPassword } from '../../launch';

// A picture is enough: its text is read in the language the Mac finds and
// saved in the format last chosen. PDFs aren't read yet; a locked one says
// first that it needs its password, as it will once they are.
export default defineLaunch({
  kind: 'instant',
  action: 'Extract Text',
  words: { doing: 'Extracting text from', done: 'Extracted text from' },
  remember: ['format', 'keepLineBreaks'],
  detail: (values) => String(values.format),
  refuses: (facts) =>
    facts.kind === 'pdf' && !facts.locked ? 'PDFs can’t be read yet' : null,
  needsPage: needsPassword,
});
