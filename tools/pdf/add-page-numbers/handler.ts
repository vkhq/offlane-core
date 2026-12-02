// SPDX-License-Identifier: GPL-3.0-or-later
import { defineHandler, pdf, pdfPasswords } from '../../backend';
import { STAMP_UNREADABLE, readStamp } from '../../../shared/pdf/stamp';
import { options } from './options';
import { SUFFIX } from './work';

/**
 * Saves a copy of a PDF with its pages numbered, where the page chose and
 * as it chose: "1", "Page 1", "1 of 12" or "Page 1 of 12", from any number,
 * the first page left out if asked. The file given is never changed; the
 * copy is named as typed, or after the file with "-numbered".
 */
export default defineHandler({
  options,
  async run(context) {
    const { values } = context;
    const stamp = readStamp(values.stamp);
    if (stamp?.kind !== 'numbers') throw new Error(STAMP_UNREADABLE);
    // A PDF screen names the passwords of its files by one ticket.
    const [password = ''] = values.password
      ? pdfPasswords(values.password, [context.input])
      : [];
    await pdf(
      context,
      { kind: 'stamp', input: context.input, stamp },
      {
        ...(password && { secrets: { open: [password] } }),
        suffix: SUFFIX,
        name: values.name.trim(),
      },
    );
  },
});
