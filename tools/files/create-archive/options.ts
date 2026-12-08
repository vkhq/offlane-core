// SPDX-License-Identifier: GPL-3.0-or-later
import {
  CREATE_LABELS,
  defineOptions,
  LOCKING_LABELS,
  password,
  select,
  shownWhen,
  text,
} from '../../options';

export const options = defineOptions({
  format: select('Format', CREATE_LABELS),
  // A password to open it with, as a ticket main holds it by; offered only
  // for a format that can be locked.
  password: shownWhen(
    password('Password', 'Optional'),
    'format',
    LOCKING_LABELS,
  ),
  // Empty means the name of the one thing in it, or "Archive" for several.
  name: text('Save As', '', 'Name'),
});
