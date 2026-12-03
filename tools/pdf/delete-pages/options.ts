import { defineOptions, password, plan, text } from '../../options';

export const options = defineOptions({
  // The pages kept, in order: every page but those marked to delete.
  plan: plan(),
  // Empty means the file's name with "-pages-deleted".
  name: text('Save As', ''),
  // A ticket for a locked file's password, held in main; never the
  // password itself.
  password: password('Password', 'If it has one'),
});
