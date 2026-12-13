import { defineTool } from '../../manifest';

export default defineTool({
  id: 'easier-to-follow',
  name: 'Make Easier to Follow',
  description:
    'Show the clicks and shortcuts in a screen recording, with a larger pointer and zooms on clicks.',
  icon: 'MousePointerClick',
  accepts: ['video'],
  oneFile: true,
  requires: ['media'],
  keywords: [
    'screen recording',
    'clicks',
    'highlight clicks',
    'shortcuts',
    'keystrokes',
    'zoom',
    'cursor',
    'pointer',
    'tutorial',
    'demo',
  ],
});
