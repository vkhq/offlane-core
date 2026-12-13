// SPDX-License-Identifier: GPL-3.0-or-later
import { defineTool } from '../../manifest';

export default defineTool({
  id: 'mark-up-image',
  name: 'Mark Up Image',
  description:
    'Draw arrows, boxes, text and numbered steps on a picture, blur or cover parts of it, and crop it.',
  icon: 'PenTool',
  accepts: ['image'],
  oneFile: true,
  keywords: [
    'annotate',
    'markup',
    'mark up',
    'draw',
    'arrow',
    'highlight',
    'callout',
    'numbered steps',
    'blur',
    'pixelate',
    'hide',
    'screenshot',
    'crop',
  ],
});
