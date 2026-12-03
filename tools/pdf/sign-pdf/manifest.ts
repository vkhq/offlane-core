import { defineTool } from '../../manifest';

export default defineTool({
  id: 'sign-pdf',
  name: 'Sign PDF',
  description: 'Sign a PDF, add text, dates and ticks, and fill in its form.',
  icon: 'PenLine',
  accepts: ['pdf'],
  keywords: [
    'signature',
    'sign',
    'initials',
    'autograph',
    'contract',
    'fill in',
    'fill in forms',
    'form fields',
    'e-sign',
    'tick boxes',
  ],
});
