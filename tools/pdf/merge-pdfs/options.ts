import { defineOptions, password, plan, text, toggle } from '../../options';

export const options = defineOptions({
  // The pages to save, in order: each file's, as its range names them.
  plan: plan(),
  // Empty means the first file's name with "-merged".
  name: text('Save As', ''),
  // Each file's pages under a bookmark named after it, its own bookmarks
  // under that.
  perFile: toggle('Bookmark for Each File', true),
  // A ticket for the passwords of locked files, held in main; never the
  // password itself.
  password: password('Password', 'If it has one'),
});
