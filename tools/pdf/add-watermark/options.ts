// SPDX-License-Identifier: GPL-3.0-or-later
import { defineOptions, file, password, plan, text } from '../../options';

export const options = defineOptions({
  // The words or picture, how they are turned and how strong, and the
  // pages, as JSON (see shared/pdf/stamp.ts): a few settings, laid out on
  // each page by the job, however many pages there are.
  stamp: plan('Watermark'),
  // A watermark's picture, sent as a file beside the run: the page never
  // has its path.
  picture: file('Picture', 'image/*'),
  // Empty means the file's name with "-watermarked".
  name: text('Save As', ''),
  // A ticket for a locked file's password, held in main; never the
  // password itself.
  password: password('Password', 'If it has one'),
});
