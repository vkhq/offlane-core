import { stat } from 'node:fs/promises';

import { defineHandler, pdf, pdfPasswords, readPlan } from '../../backend';
import { sizeWords } from '../../../shared/pdf/compress';
import { options } from './options';
import { FOLDER, overNote } from './work';

/**
 * Saves a PDF as several, one for each part of the plan the page made:
 * cut where the person cut it, or as a way of splitting chose (every few
 * pages, at bookmarks, under a size, odd and even pages, at blank pages).
 * Each part keeps its pages' links, bookmarks and form fields. The parts
 * go together in a folder named after the PDF, which is never changed.
 * Split by size, any part that came out over the size is said.
 */
export default defineHandler({
  options,
  async run(context) {
    const { values, inputs } = context;
    const plan = readPlan(values.plan, inputs.length);
    // The password of a locked file, taken once from the ticket the page
    // was given for this run; '' for a file that needs none.
    const open = values.password ? pdfPasswords(values.password, inputs) : [];
    // What the job has to say (a thing it couldn't keep, say) is said with
    // what is found here after, not in place of it.
    const notes: string[] = [];
    const made = await pdf(
      { ...context, note: (text) => notes.push(text) },
      {
        kind: 'pages',
        inputs,
        plan,
        keep: { outline: true, perFile: false, fields: true },
      },
      {
        ...(open.some(Boolean) && { secrets: { open } }),
        folder: FOLDER,
      },
    );
    const limit = Number(values.size);
    if (Number.isFinite(limit) && limit > 0) {
      const over: { pages: number; bytes: number }[] = [];
      for (const [index, file] of made.entries()) {
        const { size } = await stat(file);
        if (size > limit) {
          const pages = plan.parts[index]?.pages.length ?? 0;
          over.push({ pages, bytes: size });
        }
      }
      notes.push(overNote(over, limit, sizeWords));
    }
    const note = notes.filter(Boolean).join(' ');
    if (note) context.note(note);
  },
});
