import path from 'node:path';

import {
  CLEAN_SUFFIX,
  type MetadataChoice,
  notCleaned,
} from '../../../shared/pdf/metadata';
import { defineHandler, pdf, pdfPasswords } from '../../backend';
import { options } from './options';

/**
 * Saves a copy of each PDF without the metadata chosen: its author, title,
 * software, dates, other details, attached files and comments, and always
 * without the earlier versions the file keeps. Each copy is opened again
 * and checked before it is kept: what was chosen must be gone from it, and
 * what was kept must still be there.
 *
 * Its files are taken together, so a run on several is one entry in
 * History. Each is opened with its own password, from the ticket the
 * screen gives for them. Those it can do are done, and the rest are
 * named, with why.
 */
export default defineHandler({
  options,
  combines: true,
  async run(context) {
    const { values, inputs } = context;
    // The ticket is taken once, before any work, so none is left waiting.
    const opens = values.password
      ? pdfPasswords(values.password, inputs)
      : inputs.map(() => '');
    const choice: MetadataChoice = {
      author: values.author,
      title: values.title,
      software: values.software,
      dates: values.dates,
      other: values.other,
      attachments: values.attachments,
      comments: values.comments,
    };
    const notes: string[] = [];
    const failed: { name: string; words: string }[] = [];
    let first: unknown;
    for (const [index, input] of inputs.entries()) {
      try {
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
            note: (text) => notes.push(text),
          },
          { kind: 'remove-metadata', input, choice },
          {
            ...(opens[index] && { secrets: { open: [opens[index]] } }),
            suffix: CLEAN_SUFFIX,
            // A name typed is for one file; several keep their own names.
            name: inputs.length === 1 ? values.name.trim() : '',
          },
        );
      } catch (error) {
        // Stopped, or the only file: the run fails as it is.
        if (context.signal.aborted || inputs.length === 1) throw error;
        first ??= error;
        failed.push({
          name: path.basename(input),
          words: error instanceof Error ? error.message : '',
        });
      }
    }
    // Nothing was done: the run fails, in the first file's words.
    if (failed.length > 0 && failed.length === inputs.length) throw first;
    const said = [...new Set(notes)];
    if (failed.length > 0) said.push(notCleaned(failed));
    if (said.length > 0) context.note(said.join(' '));
  },
});
