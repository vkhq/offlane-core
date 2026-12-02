import { defineOptions, engine, macChoice, select } from '../../options';

export const options = defineOptions({
  // macOS's own, or one downloaded; first in the bar.
  engine: engine('text'),
  // The languages this Mac can read, or left to it to tell.
  language: macChoice('Language', 'text-languages', 'Automatic'),
  format: select('Format', ['Plain Text', 'Markdown']),
});
