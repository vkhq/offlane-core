import path from 'node:path';

import { UNLOCKED_SUFFIX, notDone } from '../../../shared/pdf/unlock';
import { defineHandler, pdf, pdfPassword, pdfPasswords } from '../../backend';
import { options } from './options';

/**
 * Saves a copy of each PDF that opens without a password, and without
 * limits when the owner password was given or the person said the PDF is
 * theirs to change. Each copy is opened again and checked before it is
 * kept.
 *
 * Its files are taken together, so one password typed serves all of them.
 * Each file is opened with its own password, from the ticket the screen
 * gives once it has unlocked them; one that needed none is tried with the
 * password typed, as its owner password. Those it can do are done, and
 * the rest are named, with why.
 */
export default defineHandler({
  options,
  combines: true,
  async run(context) {
    const { values, inputs } = context;
    // Each ticket is taken once, before any work, so none is left waiting.
    const opens = values.open
      ? pdfPasswords(values.open, inputs)
      : inputs.map(() => '');
    const owner = values.owner ? pdfPassword(values.owner) : '';
    const notes: string[] = [];
    const failed: { name: string; words: string }[] = [];
    let first: unknown;
    for (const [index, input] of inputs.entries()) {
      const password = opens[index] || owner;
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
          { kind: 'unlock', input, mine: values.mine },
          {
            ...(password && { secrets: { open: [password] } }),
            suffix: UNLOCKED_SUFFIX,
            // A name typed is for one file; several keep their own names.
            name: inputs.length === 1 ? values.name : '',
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
    if (failed.length > 0) said.push(notDone(failed));
    if (said.length > 0) context.note(said.join(' '));
  },
});
