// SPDX-License-Identifier: GPL-3.0-or-later
import { defineTool } from '../../manifest';

export default defineTool({
  id: 'add-backdrop',
  name: 'Add Backdrop',
  description:
    'Put pictures on a colour or gradient, with room round them, rounded corners and a shadow.',
  icon: 'Frame',
  accepts: ['image'],
  keywords: [
    'background',
    'backdrop',
    'frame',
    'padding',
    'border',
    'shadow',
    'rounded corners',
    'gradient',
    'screenshot',
    'beautify',
    'square',
    '16:9',
  ],
});
