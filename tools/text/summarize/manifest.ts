import { TextQuote, defineTool } from '../../manifest';
import banner from './banner.webp';

export default defineTool({
  id: 'summarize',
  name: 'Summarize',
  description: 'Get the key points of a long document.',
  icon: TextQuote,
  // Documents and transcripts have no kind of their own, so they are taken
  // as any file of no other kind is; PDFs are named. Videos, sounds and
  // pictures are turned away on the page, and the launcher doesn't offer
  // it for them.
  accepts: ['pdf'],
  // A run's text files lead on to it, as it reads them.
  readsText: true,
  banner,
  needs: ['model'],
  keywords: [
    'summary',
    'summarise',
    'key points',
    'tldr',
    'digest',
    'overview',
    'shorten',
  ],
});
