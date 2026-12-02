// SPDX-License-Identifier: GPL-3.0-or-later
import { defineHandler, pdf, pdfPasswords } from '../../backend';
import { options } from './options';
import { SUFFIX, UNREADABLE, readWork } from './work';

/**
 * Saves a copy of a PDF with everything under each place marked taken out
 * for good: its words, whole, the pixels of pictures and the lines under
 * it, and those words from everywhere else the file keeps text. The copy
 * is opened again and read through before it is kept, and nothing is kept
 * if anything marked can still be found. The file given is never changed;
 * the copy is named as typed, or after the file with "-redacted".
 */
export default defineHandler({
  options,
  async run(context) {
    const { values } = context;
    const work = readWork(values.marks);
    if (!work) throw new Error(UNREADABLE);
    // A PDF screen names the passwords of its files by one ticket.
    const [password = ''] = values.password
      ? pdfPasswords(values.password, [context.input])
      : [];
    await pdf(
      context,
      { kind: 'redact', input: context.input, marks: work.marks },
      {
        ...(password && { secrets: { open: [password] } }),
        suffix: SUFFIX,
        name: values.name.trim(),
      },
    );
  },
});
