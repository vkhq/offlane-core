import { Gauge, defineTool } from '../../manifest';
import banner from './banner.webp';

export default defineTool({
  id: 'change-speed',
  name: 'Change Speed',
  description: 'Speed up or slow down a video without changing pitch.',
  icon: Gauge,
  accepts: ['video'],
  oneFile: true,
  banner,
  requires: ['media'],
  keywords: [
    'faster',
    'slower',
    'speed up',
    'slow down',
    'slow motion',
    'timelapse',
    'fast forward',
    '2x',
  ],
});
