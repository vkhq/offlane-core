// SPDX-License-Identifier: GPL-3.0-or-later
import { defineOptions, plan, text } from '../../options';

export const options = defineOptions({
  // The marks made on the picture, as JSON (see readMarkUp in
  // shared/images/markup.ts): never summed up or remembered, as they
  // belong to the picture they were made on.
  marks: plan('Marks'),
  // Empty means the file's name with "-marked".
  name: text('Save As', ''),
});
