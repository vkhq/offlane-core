import { defineOptions, macChoice, select } from '../../options';

export const options = defineOptions({
  // The languages this Mac can read, or left to it to tell.
  language: macChoice('Language', 'text-languages', 'Automatic'),
  format: select('Format', ['Plain Text', 'Markdown']),
});
