import { defineOptions, password, text, toggle } from '../../options';

export const options = defineOptions({
  // The new password, as a ticket main holds it by; checked as the same
  // twice on the page, where it is typed.
  password: password('Password', 'Required'),
  // The passwords that open the files run on, if any are locked: a ticket
  // for all of them, which the Desk gives.
  open: password('Current Password', 'If it has one'),
  // What anyone who opens it may do; all allowed unless limited.
  print: toggle('Printing', true),
  copy: toggle('Copying', true),
  edit: toggle('Editing', true),
  // Empty means the file's own name with "-locked".
  name: text('Save As', '', 'Name'),
});
