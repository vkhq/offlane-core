import { defineTool } from '../../manifest';

export default defineTool({
  id: 'trim-audio',
  name: 'Trim Audio',
  description: 'Cut an audio file down to just the part you need.',
  icon: 'AudioLines',
  accepts: ['audio'],
  oneFile: true,
  requires: ['media'],
  keywords: ['cut', 'clip', 'shorten', 'start', 'end', 'snip', 'ringtone'],
});
