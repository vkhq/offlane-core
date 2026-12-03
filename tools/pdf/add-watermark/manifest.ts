// SPDX-License-Identifier: GPL-3.0-or-later
import { TextSquare, defineTool } from '../../manifest';

export default defineTool({
  id: 'add-watermark',
  name: 'Add Watermark',
  description: 'Put words or a picture faintly across the pages of a PDF.',
  icon: TextSquare,
  accepts: ['pdf'],
  keywords: [
    'watermark',
    'stamp',
    'draft',
    'confidential',
    'copy',
    'logo',
    'overlay',
  ],
});
