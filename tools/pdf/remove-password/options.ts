import { defineOptions, password, text, toggle } from '../../options';

export const options = defineOptions({
  // The passwords that open the files run on: a ticket for all of them,
  // which the Desk gives once it has unlocked them.
  open: password('Password', 'Current'),
  // The password typed, as a ticket, tried as the owner password of files
  // that only limit what can be done with them.
  owner: password('Owner Password', 'If it has one'),
  // The person said the files are theirs to change, so their limits go
  // too, without the owner password.
  mine: toggle('Mine to Change', false),
  // Empty means the file's own name with "-unlocked".
  name: text('Save As', '', 'Name'),
});
