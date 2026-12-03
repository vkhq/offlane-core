import { defineHandler, pdf, pdfPasswords, readPlan } from '../../backend';
import { options } from './options';
import { ONLY_DELETES, SUFFIX, onlyLeavesOut } from './work';

/**
 * Saves a PDF without the pages marked to delete: the pages kept stay in
 * their order, as they were, with their links, bookmarks and form fields.
 * The file given is never changed; the result is named as typed, or after
 * it with "-pages-deleted".
 */
export default defineHandler({
  options,
  async run(context) {
    const { values, input } = context;
    const plan = readPlan(values.plan, 1);
    // The page only ever leaves pages out; a plan that moves, turns or adds
    // them is another tool's, and is refused rather than done here.
    if (!onlyLeavesOut(plan)) throw new Error(ONLY_DELETES);
    plan.parts[0].name = values.name.trim();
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
      },
    );
  },
});
