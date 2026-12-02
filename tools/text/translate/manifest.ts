import { Languages, defineTool } from '../../manifest';
import banner from './banner.webp';

export default defineTool({
  id: 'translate',
  name: 'Translate',
  description: 'Translate documents and subtitles into another language.',
  icon: Languages,
  // Documents and subtitles have no kind of their own, so they are taken as
  // any file of no other kind is; PDFs are named. Videos, sounds and
  // pictures are turned away on the page, and the launcher doesn't offer
  // it for them.
  accepts: ['pdf'],
  // A run's text files lead on to it, as it reads them.
  readsText: true,
  banner,
  needs: ['translation'],
  keywords: [
    'language',
    'foreign',
    'english',
    'spanish',
    'french',
    'german',
    'localise',
    'localize',
    'translation',
    'translate subtitles',
  ],
});
