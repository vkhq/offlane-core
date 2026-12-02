// SPDX-License-Identifier: GPL-3.0-or-later
import { Crop, defineTool } from '../../manifest';

export default defineTool({
  id: 'crop-pdf',
  name: 'Crop Pages',
  description: 'Trim the margins from the pages of a PDF.',
  icon: Crop,
  accepts: ['pdf'],
  keywords: ['crop', 'trim', 'margins', 'white space', 'page size'],
});
