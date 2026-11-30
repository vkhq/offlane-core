import { LockOpen, defineTool } from '../../manifest';
import banner from './banner.webp';

export default defineTool({
  id: 'remove-password',
  name: 'Remove Password',
  description: 'Unlock a PDF you know the password for.',
  icon: LockOpen,
  accepts: ['pdf'],
  banner,
  keywords: ['unlock', 'decrypt', 'unprotect', 'no password'],
});
