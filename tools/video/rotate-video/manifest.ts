// SPDX-License-Identifier: GPL-3.0-or-later
import { defineTool } from '../../manifest';

export default defineTool({
  id: 'rotate-video',
  name: 'Rotate Video',
  description: 'Turn a sideways video upright, or flip it.',
  icon: 'RotateCw',
  accepts: ['video'],
  oneFile: true,
  requires: ['media'],
  keywords: [
    'turn',
    'flip',
    'mirror',
    'sideways',
    'upside down',
    'upright',
    'orientation',
  ],
});
