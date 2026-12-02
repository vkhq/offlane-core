import { defineHandler, pdf, pdfPasswords, readPlan } from '../../backend';
import { options } from './options';
import { FOLDER, ONLY_TAKES, SUFFIX, onlyTakesOut } from './work';

/**
 * Saves the pages marked in a PDF as a new one, in the order the page
 * chose, or each as a PDF of its own; and, when asked, a second copy of
 * the PDF without them. Pages keep their links, bookmarks and form fields.
 * Several files go together in a folder named after the PDF, which is
 * never changed.
 */
export default defineHandler({
  options,
  async run(context) {
    const { values, input } = context;
    const plan = readPlan(values.plan, 1);
    // The page only ever takes pages as they are, each once; a plan that
    // turns, repeats or adds them is another tool's, and is refused rather
    // than done here.
    if (!onlyTakesOut(plan)) throw new Error(ONLY_TAKES);
    // The file's password, taken once from the ticket the page was given
    // for this run; '' when it needs none.
    const open = values.password ? pdfPasswords(values.password, [input]) : [];
    await pdf(
      context,
      {
        kind: 'pages',
        inputs: [input],
        plan,
        keep: { outline: true, perFile: false, fields: true },
      },
      {
        ...(open.some(Boolean) && { secrets: { open } }),
        suffix: SUFFIX,
        folder: FOLDER,
      },
    );
  },
});
