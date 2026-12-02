import { defineOptions, password, plan, text } from '../../options';

export const options = defineOptions({
  // The files to save, each the pages it holds, in order, and its name:
  // the pages marked, in one PDF or one each, and perhaps a copy without
  // them.
  plan: plan(),
  // As typed; empty means the names made from the file's.
  name: text('Save As', ''),
  // A ticket for a locked file's password, held in main; never the
  // password itself.
  password: password('Password', 'If it has one'),
});
