// SPDX-License-Identifier: GPL-3.0-or-later
import { defineOptions, password, plan, text } from '../../options';

export const options = defineOptions({
  // The box and the pages it crops, as JSON (see workOf in work.ts): never
  // summed up or remembered, as it belongs to the file it was drawn on.
  crop: plan('Crop'),
  // Empty means the file's name with "-cropped".
  name: text('Save As', ''),
  // A ticket for a locked file's password, held in main; never the
  // password itself.
  password: password('Password', 'If it has one'),
});
