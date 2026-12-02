import { randomUUID } from 'node:crypto';
import path from 'node:path';

import {
  addAnswer,
  nothingKnown,
  renameFiles,
} from '../../../shared/rename/info';
import { orderFiles } from '../../../shared/rename/order';
import { planRenames } from '../../../shared/rename/problems';
import { heldToShown, inputsProblem } from '../../../shared/rename/run';
import { defineHandler, renameAll, renameInfo, stampOf } from '../../backend';
import { options, renameOrder, renameSettings } from './options';

/** A locale the page gave, if it is one; else this process's own. */
function localeOf(given: string): string | undefined {
  try {
    return Intl.getCanonicalLocales(given)[0];
  } catch {
    return undefined;
  }
}

/**
 * Renames the files and folders it was given, in place, as the rename list
 * showed: every new name is worked out again here from the options, with
 * what is in each folder now, and held to what the list showed, so nothing
 * the person didn't see is done. Each file must still be the one the list
 * was told of. All are renamed or none (see journal.ts), and what was done
 * is kept so Undo can rename it back.
 */
export default defineHandler({
  options,
  combines: true,
  folders: true,
  inPlace: true,
  async run(context) {
    const { inputs, values, shown } = context;
    // Only from its own page, where every new name is shown first: never
    // from anywhere that hasn't shown them.
    if (!shown || shown.files.length !== inputs.length || !context.journal) {
      throw new Error(
        'Batch Rename runs from its own page, where every new name is shown first.',
      );
    }
    const locale = localeOf(shown.locale);

    // The list's own reckoning, done again here with what main finds now.
    const ids = inputs.map((_, index) => String(index));
    const known = addAnswer(nothingKnown, ids, await renameInfo(inputs));
    const seen = new Map(ids.map((id, at) => [id, shown.files[at].stamp]));
    const files = renameFiles(
      inputs.map((input, at) => ({ id: ids[at], name: path.basename(input) })),
      known,
      seen,
    );
    const rows = planRenames(
      orderFiles(files, renameOrder(values), locale),
      renameSettings(values),
      known.folders,
      { locale },
    );
    const held = heldToShown(rows, shown.files);
    if ('problem' in held) throw new Error(held.problem);
    const problem = inputsProblem(
      inputs,
      held.renames.map(({ index }) => index),
    );
    if (problem) throw new Error(problem);

    const journal = await renameAll(
      held.renames.map(({ index, to }) => ({
        path: inputs[index],
        to,
        stamp: shown.files[index].stamp,
      })),
      {
        signal: context.signal,
        tag: randomUUID().slice(0, 4),
        stampOf,
        progress: context.progress,
      },
    );
    context.journal(journal);
    const left = inputs.length - journal.length;
    if (left > 0) {
      context.note(`${left} left as ${left === 1 ? 'it was' : 'they were'}`);
    }
  },
});
