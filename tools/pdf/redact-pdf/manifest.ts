// SPDX-License-Identifier: GPL-3.0-or-later
import { EyeOff, defineTool } from '../../manifest';

export default defineTool({
  id: 'redact-pdf',
  name: 'Redact PDF',
  description:
    'Black out words and pictures in a PDF, and take them out for good.',
  icon: EyeOff,
  accepts: ['pdf'],
  keywords: [
    'redact',
    'black out',
    'censor',
    'hide text',
    'remove text',
    'privacy',
    'personal details',
    'email addresses',
    'phone numbers',
    'card numbers',
  ],
});
