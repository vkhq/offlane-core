import { defineTool } from '../../manifest';

export default defineTool({
  id: 'convert-video',
  name: 'Convert Video',
  description: 'Change videos to MP4, MOV, WebM and other formats.',
  icon: 'RefreshCw',
  accepts: ['video'],
  requires: ['media'],
  keywords: ['mp4', 'mov', 'webm', 'mkv', 'avi', 'm4v', 'change format'],
});
