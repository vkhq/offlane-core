// SPDX-License-Identifier: GPL-3.0-or-later
import { defineTool } from '../../manifest';

export default defineTool({
  id: 'cut-by-words',
  name: 'Cut by Words',
  description: 'Cut a recording by striking out words in its transcript.',
  icon: 'Scissors',
  // Sound too: a talk or a podcast is cut alike.
  accepts: ['video', 'audio'],
  oneFile: true,
  requires: ['media'],
  keywords: [
    'transcript',
    'edit by text',
    'text edit',
    'words',
    'delete words',
    'strike out',
    'talk',
    'podcast',
    'interview',
  ],
});
