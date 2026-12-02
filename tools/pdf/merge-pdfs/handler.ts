import { defineHandler, pdf, pdfPasswords, readPlan } from '../../backend';
import { options } from './options';
import { ONE_FILE, SUFFIX } from './work';

/**
 * Merges several PDFs into one new PDF: the pages each file gives, in the
 * order the files were put in, keeping their links, bookmarks and form
 * fields. Each file's bookmarks go under one named after it, unless that
 * is turned off. What couldn't be kept, such as a signature, is said in
 * the job's note. The files given are never changed; the result is named
 * as typed, or after the first file with "-merged".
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
        keep: { outline: true, perFile: values.perFile, fields: true },
      },
      {
        ...(open.some(Boolean) && { secrets: { open } }),
        suffix: SUFFIX,
      },
    );
  },
});
