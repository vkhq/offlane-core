import { defineTool } from '../../manifest';

export default defineTool({
  id: 'add-password',
  name: 'Add Password',
  description: 'Protect a PDF so it needs a password to open.',
  icon: 'Lock',
  accepts: ['pdf'],
  keywords: [
    'lock',
    'encrypt',
    'protect',
    'secure',
    'private',
    'secret',
    'password protect',
    'lock pdf',
  ],
});
