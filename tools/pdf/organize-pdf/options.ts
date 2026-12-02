import { defineOptions, password, plan, text } from '../../options';

export const options = defineOptions({
  // The pages to save, in order, as the Board shows them.
  plan: plan(),
  // Empty means the first file's name with "-organized".
  name: text('Save As', ''),
  // A ticket for the passwords of locked files, held in main; never the
  // password itself.
  password: password('Password', 'If it has one'),
});
