import { defineOptions, engine, select } from '../../options';

export const options = defineOptions({
  // macOS's own, or one downloaded; first in the bar.
  engine: engine('model'),
  length: select('Length', ['Short', 'Medium', 'Detailed'], 'Medium'),
  style: select('Style', ['Paragraph', 'Bullet Points']),
});
