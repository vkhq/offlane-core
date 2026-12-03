// SPDX-License-Identifier: GPL-3.0-or-later
import { Hash, defineTool } from '../../manifest';

export default defineTool({
  id: 'add-page-numbers',
  name: 'Add Page Numbers',
  description: 'Number the pages of a PDF, where you choose on them.',
  icon: Hash,
  accepts: ['pdf'],
  keywords: [
    'page numbers',
    'number pages',
    'paginate',
    'pagination',
    'footer',
    'header',
    'page 1 of',
  ],
});
