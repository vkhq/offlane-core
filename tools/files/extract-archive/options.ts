// SPDX-License-Identifier: GPL-3.0-or-later
import { defineOptions, password } from '../../options';

export const options = defineOptions({
  // The password that opens it, as a ticket main holds it by. The page
  // asks for it once a run says the archive needs one.
  password: password('Password', 'If it has one'),
});
