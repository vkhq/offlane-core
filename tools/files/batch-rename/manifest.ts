import { defineTool } from '../../manifest';

export default defineTool({
  id: 'batch-rename',
  name: 'Batch Rename',
  description: 'Rename many files at once with a pattern.',
  icon: 'FilePenLine',
  accepts: ['file'],
  keywords: [
    'rename',
    'number',
    'sequence',
    'bulk',
    'many files',
    'prefix',
    'suffix',
    'find and replace',
    'file names',
    'rename photos',
    'rename files',
    'bulk rename',
    'renumber',
  ],
});
