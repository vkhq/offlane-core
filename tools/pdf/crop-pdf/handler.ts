// SPDX-License-Identifier: GPL-3.0-or-later
import { defineHandler, pdf, pdfPasswords } from '../../backend';
import { options } from './options';
import { SUFFIX, UNREADABLE, readWork } from './work';

/**
 * Saves a copy of a PDF whose chosen pages show only the part inside the
 * box drawn over them. What is outside is hidden, not removed. The file
 * given is never changed; the copy is named as typed, or after the file
 * with "-cropped".
 */
export default defineHandler({
  options,
  async run(context) {
    const { values } = context;
    const work = readWork(values.crop);
    if (!work) throw new Error(UNREADABLE);
    // A PDF screen names the passwords of its files by one ticket.
    const [password = ''] = values.password
      ? pdfPasswords(values.password, [context.input])
      : [];
    await pdf(
      context,
      { kind: 'crop', input: context.input, pages: work.pages, box: work.box },
      {
        ...(password && { secrets: { open: [password] } }),
        suffix: SUFFIX,
        name: values.name.trim(),
      },
    );
  },
});
