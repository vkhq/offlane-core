import { defineTool } from '../../manifest';

export default defineTool({
  id: 'summarize',
  name: 'Summarize',
  description: 'Get the key points of a long document.',
  icon: 'TextQuote',
  // PDFs and documents are named. Transcripts have no kind of their own,
  // so they are taken as any file of no other kind is. Videos, sounds and
  // pictures are turned away on the page, and the launcher doesn't offer
  // it for them.
  accepts: ['pdf', 'document'],
  // A run's text files lead on to it, as it reads them.
  readsText: true,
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
