import { LOCKED_SUFFIX, NO_NEW_PASSWORD } from '../../../shared/pdf/lock';
import { defineHandler, pdf, pdfPassword, pdfPasswords } from '../../backend';
import { options } from './options';

/**
 * Saves a copy of each PDF that asks for a password to open, encrypted
 * with AES-256, and allowing only the printing, copying and editing
 * chosen. The copy is opened again and checked before it is kept: it must
 * ask for the password, refuse a wrong one and open with the right one.
 *
 * Its files are taken together, so the one new password, which a run's
 * ticket gives only once, locks every one of them. A locked file is opened
 * with its own password first, from the ticket the screen gives for them.
 */
export default defineHandler({
  options,
  combines: true,
  async run(context) {
    const { values, inputs } = context;
    // Each ticket is taken once, before any work, so none is left waiting.
    const password = values.password ? pdfPassword(values.password) : '';
    const opens = values.open
      ? pdfPasswords(values.open, inputs)
      : inputs.map(() => '');
    if (password === '') throw new Error(NO_NEW_PASSWORD);
    const limits = {
      print: values.print,
      copy: values.copy,
      edit: values.edit,
    };
    for (const [index, input] of inputs.entries()) {
      await pdf(
        {
          ...context,
          input,
          progress: (percent) =>
            context.progress(
              percent === null
                ? null
                : ((index + percent / 100) / inputs.length) * 100,
            ),
        },
        { kind: 'lock', input, limits },
        {
          secrets: {
            set: password,
            ...(opens[index] && { open: [opens[index]] }),
          },
          suffix: LOCKED_SUFFIX,
          // A name typed is for one file; several keep their own names.
          name: inputs.length === 1 ? values.name : '',
        },
      );
    }
  },
});
