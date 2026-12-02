import { defineOptions, password, plan, text, toggle } from '../../options';

export const options = defineOptions({
  // What is placed on the pages, as JSON (see sentOf in work.ts): never
  // summed up or remembered, as it belongs to the file it was placed on.
  things: plan('Placed'),
  // What is filled in on the form, as JSON (see fillWork in
  // shared/pdf/fill.ts), by field name: never remembered either.
  fields: plan('Fields'),
  // Empty means the file's name with "-signed".
  name: text('Save As', ''),
  // Form fields and notes become part of the page, so the signed copy
  // can't be changed by filling it in again.
  flatten: toggle('Make Permanent', true),
  // A ticket for a locked file's password, held in main; never the
  // password itself.
  password: password('Password', 'If it has one'),
});
