import { defineOptions, password, text, toggle } from '../../options';

// Each kind of metadata is a toggle, on to remove it, as the screen ticks
// them; earlier versions kept in a file always go, so they have none.
export const options = defineOptions({
  author: toggle('Author', true),
  title: toggle('Title and Subject', true),
  software: toggle('Software', true),
  dates: toggle('Dates', true),
  other: toggle('Other Details', true),
  attachments: toggle('Attachments', true),
  comments: toggle('Comments', true),
  // Empty means the file's own name with "-clean".
  name: text('Save As', '', 'Name'),
  // A ticket for the passwords of locked files, held in main; never a
  // password itself.
  password: password('Password', 'If it has one'),
});
