// SPDX-License-Identifier: GPL-3.0-or-later
import { defineOptions, password, plan, text } from '../../options';

export const options = defineOptions({
  // Where the numbers go and how they are written, as JSON (see
  // shared/pdf/stamp.ts): a few settings, laid out on each page by the
  // job, however many pages there are.
  stamp: plan('Numbers'),
  // Empty means the file's name with "-numbered".
  name: text('Save As', ''),
  // A ticket for a locked file's password, held in main; never the
  // password itself.
  password: password('Password', 'If it has one'),
});
