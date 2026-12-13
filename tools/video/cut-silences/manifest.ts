// SPDX-License-Identifier: GPL-3.0-or-later
import { defineTool } from '../../manifest';

export default defineTool({
  id: 'cut-silences',
  name: 'Cut Silences',
  description: 'Shorten the pauses in a recording, and cut “um” and “uh”.',
  icon: 'Scissors',
  // Sound too: a talk or a podcast is cut alike.
  accepts: ['video', 'audio'],
  oneFile: true,
  requires: ['media'],
  keywords: [
    'silence',
    'gaps',
    'dead air',
    'um',
    'uh',
    'filler',
    'jump cut',
    'tighten',
    'podcast',
    'talk',
  ],
});
