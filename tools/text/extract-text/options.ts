import {
  defineOptions,
  engine,
  macChoice,
  password,
  select,
  toggle,
} from '../../options';

export const options = defineOptions({
  // macOS's own, or one downloaded; first in the bar.
  engine: engine('text'),
  // The languages this Mac can read, or left to it to tell.
  language: macChoice('Language', 'text-languages', 'Automatic'),
  format: select('Format', ['Plain Text', 'Markdown']),
  // Each line as the picture has it, or a paragraph's lines joined, as the
  // text would be typed.
  keepLineBreaks: toggle('Keep Line Breaks', true),
  // A locked PDF's password: kept in main, and named by a ticket in a run.
  password: password('Password', 'If a PDF has one'),
});
