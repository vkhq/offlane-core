import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  SignatureGone,
  defineHandler,
  pdf,
  pdfPasswords,
  signaturePng,
  workFolderPrefix,
} from '../../backend';
import { readFilled } from '../../../shared/pdf/fill';
import type { Placed } from '../../../shared/pdf/jobs';
import { options } from './options';
import { SIGNATURE_GONE, SUFFIX, UNREADABLE, readWork } from './work';

/**
 * Saves a copy of a PDF with signatures, ticks and crosses put on its
 * pages where they were placed, and its form filled in. Each signature's picture is the one kept
 * in main, named by its id: the page never sends a picture or a path.
 * With Make Permanent, form fields and notes become part of the pages.
 * The file given is never changed; the copy is named as typed, or after
 * the file with "-signed".
 */
export default defineHandler({
  options,
  async run(context) {
    const { values } = context;
    const sent = readWork(values.things, readFilled(values.fields));
    if (!sent) throw new Error(UNREADABLE);

    // A PDF screen names the passwords of its files by one ticket.
    const [password = ''] = values.password
      ? pdfPasswords(values.password, [context.input])
      : [];

    // Each signature's picture goes in a file of its own, once however
    // often it is placed, beside the results, on the same disk, and is
    // deleted however the run ends.
    const probe = context.outputPath(SUFFIX, 'pdf');
    context.unusedPath?.(probe);
    const work = await mkdtemp(
      path.join(path.dirname(probe), workFolderPrefix),
    );
    try {
      const files = new Map<string, string>();
      const things: Placed[] = [];
      for (const thing of sent.things) {
        if (thing.kind !== 'picture') {
          things.push(thing);
          continue;
        }
        let file = files.get(thing.signature);
        if (!file) {
          // A signature deleted since it was placed is said so; anything
          // else, as the store words it.
          const png = await signaturePng(thing.signature).catch(
            (error: unknown) => {
              throw error instanceof SignatureGone
                ? new Error(SIGNATURE_GONE)
                : error;
            },
          );
          file = path.resolve(work, `signature-${files.size + 1}.png`);
          await writeFile(file, png, { flag: 'wx' });
          files.set(thing.signature, file);
        }
        things.push({
          kind: 'picture',
          page: thing.page,
          box: thing.box,
          file,
        });
        if (context.signal.aborted) break;
      }
      await pdf(
        context,
        {
          kind: 'place',
          input: context.input,
          things,
          fields: sent.fields,
          flatten: values.flatten,
        },
        {
          ...(password && { secrets: { open: [password] } }),
          suffix: SUFFIX,
          name: values.name.trim(),
        },
      );
    } finally {
      await rm(work, { recursive: true, force: true }).catch(() => {});
    }
  },
});
