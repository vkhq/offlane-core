import { defineTool } from '../../manifest';

export default defineTool({
  id: 'remove-password',
  name: 'Remove Password',
  description: 'Unlock a PDF you know the password for, or lift its limits.',
  icon: 'LockOpen',
  accepts: ['pdf'],
  keywords: [
    'unlock',
    'decrypt',
    'unprotect',
    'no password',
    'unlock pdf',
    'remove protection',
    'print limits',
  ],
});
