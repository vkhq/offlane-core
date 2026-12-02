// SPDX-License-Identifier: GPL-3.0-or-later
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { checkHelperPath } from '../../../shared/helper/checks';
import type { HelperErrorCode } from '../../../shared/helper/protocol';
import { type TextFormat, layoutText } from '../../../shared/text/layout';
import { HelperError, defineHandler, runEngine } from '../../backend';
import { options } from './options';

/** What the person is told when recognition fails, by why: the helper's
 *  own message is for logs, and never shown. */
export function recognitionProblem(
  code: HelperErrorCode,
  name: string,
): string {
  switch (code) {
    case 'unreadable':
      return `${name} can’t be read as a picture.`;
    case 'language-missing':
    case 'language-unsupported':
      return 'This Mac can’t read text in that language. Choose another under Language.';
    case 'too-long':
      return `${name} is too large to read. Make it smaller and try again.`;
    case 'unsupported-os':
      return 'This Mac can’t recognize text.';
    default:
      return `The text in ${name} couldn’t be read. Try again.`;
  }
}

/**
 * The picture as the helper is given it: the person's own file where its
 * path can be sent as it is, or else a copy with a plain name in a folder
 * of this run's own (a name with a line break in it can't be). `done`
 * deletes the copy.
 */
async function pictureFor(input: string) {
  if (checkHelperPath(input)) return { file: input, done: async () => {} };
  const folder = await mkdtemp(path.join(os.tmpdir(), 'offlane-text-'));
  const ext = /^\.[a-z0-9]{1,8}$/i.exec(path.extname(input))?.[0] ?? '';
  const file = path.join(folder, `picture${ext}`);
  const done = () => rm(folder, { recursive: true, force: true });
  try {
    await copyFile(input, file);
  } catch (error) {
    await done();
    throw error;
  }
  return { file, done };
}

/**
 * Reads the text in a picture, on the engine chosen (macOS's Vision on its
 * own Mac), and saves it as plain text or Markdown with its paragraphs and
 * columns in reading order. A picture with no text in it is said plainly,
 * and nothing is saved for it.
 */
export default defineHandler({
  options,
  async run(context) {
    const { input, values } = context;
    const name = path.basename(input);
    if (path.extname(input).toLowerCase() === '.pdf') {
      throw new Error('Extract Text can’t read PDFs yet: only pictures.');
    }
    // Until the first line is read, macOS may still be getting ready.
    context.progress(null);
    const picture = await pictureFor(input);
    let pages;
    try {
      ({ pages } = await runEngine(
        'text',
        values.engine,
        {
          command: 'recognize-text',
          input: {
            images: [picture.file],
            languages: values.language ? [values.language] : 'auto',
          },
        },
        {
          signal: context.signal,
          onProgress: (fraction) =>
            context.progress(fraction === null ? null : fraction * 95),
        },
      ));
    } catch (error) {
      if (error instanceof HelperError && !context.signal.aborted) {
        throw new Error(recognitionProblem(error.code, name));
      }
      throw error;
    } finally {
      await picture.done();
    }
    if (context.signal.aborted) return;

    const format = values.format as TextFormat;
    const text = layoutText(pages[0]?.lines ?? [], {
      format,
      keepLineBreaks: values.keepLineBreaks,
    });
    if (!text) throw new Error(`No text was found in ${name}.`);
    const out = context.outputPath('', format === 'Markdown' ? 'md' : 'txt');
    // A new file only: never one that is there.
    await writeFile(out, text, { flag: 'wx' });
  },
});
