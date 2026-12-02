import { defineOptions, engine, info, select } from '../../options';

export const options = defineOptions({
  // macOS's own, or one downloaded; first in the bar.
  engine: engine('subject'),
  background: select('Background', ['Transparent', 'White', 'Black']),
  format: info('Format', 'PNG'),
});
