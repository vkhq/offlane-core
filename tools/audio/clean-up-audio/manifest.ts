import { defineTool } from '../../manifest';

export default defineTool({
  id: 'clean-up-audio',
  name: 'Clean Up Audio',
  description: 'Reduce noise, even out volume and remove silences.',
  icon: 'WandSparkles',
  accepts: ['audio'],
  requires: ['media'],
  keywords: [
    'noise',
    'hiss',
    'hum',
    'denoise',
    'silence',
    'loud',
    'quiet',
    'volume',
    'normalise',
    'normalize',
    'podcast',
  ],
});
