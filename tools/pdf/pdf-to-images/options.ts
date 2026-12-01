import { defineOptions, password, select, text } from '../../options';

export const options = defineOptions({
  format: select('Format', ['PNG', 'JPEG', 'WebP']),
  resolution: select('Resolution', ['72 dpi', '150 dpi', '300 dpi'], '150 dpi'),
  // Empty means every page.
  pages: text('Pages', '', 'All'),
  password: password('Password', 'If it has one'),
});
