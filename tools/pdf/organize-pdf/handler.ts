import { defineHandler, pdf, pdfPasswords, readPlan } from '../../backend';
import { options } from './options';
import { ONE_FILE, SUFFIX } from './work';

/**
 * Saves the pages of one or more PDFs as a new PDF, in the order, turns
 * and number the page chose: pages moved, turned, duplicated, removed and
 * blank ones put in. Pages from several files are joined into the one
 * file, keeping their links, bookmarks and form fields. The files given
 * are never changed; the result is named as typed, or after the first file
 * with "-organized".
 */
export default defineHandler({
  options,
  combines: true,
  async run(context) {
    const { values, inputs } = context;
    const plan = readPlan(values.plan, inputs.length);
    if (plan.parts.length !== 1) throw new Error(ONE_FILE);
    plan.parts[0].name = values.name.trim();
    // Each locked file's password, taken once from the ticket the page was
    // given for this run; '' for a file that needs none.
    const open = values.password ? pdfPasswords(values.password, inputs) : [];
    await pdf(
      context,
      {
        kind: 'pages',
        inputs,
        plan,
        keep: { outline: true, perFile: false, fields: true },
      },
      {
        ...(open.some(Boolean) && { secrets: { open } }),
        suffix: SUFFIX,
      },
    );
  },
});
