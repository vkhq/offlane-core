import {
  defineOptions,
  engine,
  macChoice,
  password,
  select,
  shownWhen,
  toggle,
} from '../../options';

export const options = defineOptions({
  // macOS's own, or one downloaded; first in the bar.
  engine: engine('text'),
  // The languages this Mac can read, or left to it to tell.
  language: macChoice('Language', 'text-languages', 'Automatic'),
  // A searchable copy is made of a PDF only; a picture's text is then
  // saved as plain text, and the run says so.
  format: select('Format', ['Plain Text', 'Markdown', 'Searchable PDF']),
  // Each line as the picture has it, or a paragraph's lines joined, as the
  // text would be typed. A searchable copy keeps every line where it is.
  keepLineBreaks: shownWhen(toggle('Keep Line Breaks', true), 'format', [
    'Plain Text',
    'Markdown',
  ]),
  // A locked PDF's password: kept in main, and named by a ticket in a run.
  password: password('Password', 'If a PDF has one'),
});
