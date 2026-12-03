import { WandSparkles, defineTool } from '../../manifest';
import banner from './banner.webp';

export default defineTool({
  id: 'clean-up-audio',
  name: 'Clean Up Audio',
  description: 'Reduce noise, even out volume and remove silences.',
  icon: WandSparkles,
  accepts: ['audio'],
  banner,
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
