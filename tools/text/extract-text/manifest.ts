import { ScanText, defineTool } from '../../manifest';
import banner from './banner.webp';

export default defineTool({
  id: 'extract-text',
  name: 'Extract Text',
  description: 'Read the text out of images and scanned PDFs.',
  icon: ScanText,
  accepts: ['image', 'pdf'],
  banner,
  needs: ['text'],
  keywords: [
    'ocr',
    'scan',
    'copy text',
    'read text',
    'text from image',
    'recognise',
    'recognize',
    'screenshot',
    'pdf to text',
    'text from pdf',
    'text recognition',
  ],
});
