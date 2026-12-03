// SPDX-License-Identifier: GPL-3.0-or-later
import { defineOptions, password, plan, text } from '../../options';

export const options = defineOptions({
  // The places marked, as JSON (see workOf in work.ts): never summed up or
  // remembered, as they belong to the file they were marked on.
  marks: plan('Marks'),
  // Empty means the file's name with "-redacted".
  name: text('Save As', ''),
  // A ticket for a locked file's password, held in main; never the
  // password itself.
  password: password('Password', 'If it has one'),
});
