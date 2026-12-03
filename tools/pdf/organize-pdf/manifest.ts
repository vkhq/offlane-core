import { defineTool } from '../../manifest';

export default defineTool({
  id: 'organize-pdf',
  name: 'Organize PDF',
  description: 'Reorder, turn, copy and remove pages, in one PDF or several.',
  icon: 'LayoutGrid',
  accepts: ['pdf'],
  keywords: [
    'reorder',
    'rearrange',
    'sort',
    'order',
    'arrange',
    'move pages',
    'rotate pages',
    'rotate pdf',
    'duplicate page',
    'insert page',
    'add blank page',
  ],
});
