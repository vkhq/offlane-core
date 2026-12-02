import { FileMinus, defineTool } from '../../manifest';
import banner from './banner.webp';

export default defineTool({
  id: 'delete-pages',
  name: 'Delete Pages',
  description: "Mark the pages you don't need and save a PDF without them.",
  icon: FileMinus,
  accepts: ['pdf'],
  banner,
  keywords: [
    'remove pages',
    'take out',
    'blank page',
    'drop pages',
    'pages',
    'delete pdf pages',
  ],
});
