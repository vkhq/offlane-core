// SPDX-License-Identifier: GPL-3.0-or-later
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { checkHelperPath } from '../../../shared/helper/checks';
import type {
  HelperErrorCode,
  RecognizedLine,
} from '../../../shared/helper/protocol';
import { textPictureName } from '../../../shared/pdf/forText';
import {
  MAX_DOCUMENT_CHARS,
  capText,
  cutNote,
} from '../../../shared/text/detect';
import { type TextFormat, layoutText } from '../../../shared/text/layout';
import {
  type PageFacts,
  RECOGNIZE_BATCH,
  inBatches,
  joinPages,
  pagesToRecognize,
  pdfLines,
  readNote,
  readProgress,
} from '../../../shared/text/pdfText';
import {
  type HandlerContext,
  HelperError,
  defineHandler,
  pdfJobs,
  pdfPassword,
  pdfText,
  runEngine,
} from '../../backend';
import type { OptionValues } from '../../options';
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

/** As `recognitionProblem`, for the pages of the PDF `name`: they are
 *  pictures Offlane drew itself, so one that can't be read or is too large
 *  isn't the person's to fix. */
export function pdfRecognitionProblem(
  code: HelperErrorCode,
  name: string,
): string {
  return code === 'unreadable' || code === 'too-long'
    ? `The scanned pages of ${name} couldn’t be read. Try again.`
    : recognitionProblem(code, name);
}

/** Said when what drew a PDF's pages gives back something else. */
const CONFUSED = 'Something went wrong while reading this PDF.';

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

type Values = { engine: string; language: string };

/**
 * The lines recognition finds in each of `images`, in their order, on the
 * engine chosen. A failure is said in words for the person by `problem`,
 * never the helper's own.
 */
async function recognize(
  images: string[],
  values: Values,
  signal: AbortSignal,
  onProgress: (fraction: number | null) => void,
  problem: (code: HelperErrorCode) => string,
): Promise<RecognizedLine[][]> {
  try {
    const { pages } = await runEngine(
      'text',
      values.engine,
      {
        command: 'recognize-text',
        input: {
          images,
          languages: values.language ? [values.language] : 'auto',
        },
      },
      { signal, onProgress },
    );
    return pages.map((page) => page.lines);
  } catch (error) {
    if (error instanceof HelperError && !signal.aborted) {
      throw new Error(problem(error.code));
    }
    throw error;
  }
}

type Context = HandlerContext<OptionValues<typeof options>>;

/**
 * The text of the PDF the run is on: each page's own text where it has
 * some, and, for pages with none that aren't blank, the text recognized in
 * a picture of the page. Each page is laid out as it is read, so only its
 * text is kept, and reading stops once there is more than a file of text
 * holds. The pictures are drawn a few pages at a time into a folder of the
 * run's own and deleted once read. Empty if no page has any text; null if
 * the run was cancelled.
 */
async function readPdf(context: Context, name: string): Promise<string | null> {
  const { values, signal } = context;
  const input = path.resolve(context.input);
  const layout = {
    format: values.format as TextFormat,
    keepLineBreaks: values.keepLineBreaks,
  };
  // The ticket is taken once: the same password opens the file to read
  // its text and again to draw its pages.
  const password = values.password ? pdfPassword(values.password) : '';
  const texts: string[] = [];
  const facts: PageFacts[] = [];
  let length = 0;
  const count = await pdfText(
    input,
    password,
    signal,
    ({ width, height, text }, page, pages) => {
      const own = layoutText(pdfLines(text.words, width, height), layout);
      texts.push(own);
      facts.push({ words: text.words.length, blank: text.blank });
      length += own.length;
      context.progress(readProgress((page + 1) / pages, 1, 0));
      return length <= MAX_DOCUMENT_CHARS;
    },
  );
  if (signal.aborted) return null;

  const scanned = pagesToRecognize(facts);
  let notDrawn = 0;
  if (scanned.length > 0) {
    const folder = await mkdtemp(path.join(os.tmpdir(), 'offlane-text-'));
    try {
      let done = 0;
      for (const batch of inBatches(scanned, RECOGNIZE_BATCH)) {
        const along = (share: number) =>
          context.progress(readProgress(1, scanned.length, done, share));
        const { files } = await pdfJobs().run(
          { kind: 'render-for-text', input, pages: batch },
          {
            dir: folder,
            signal,
            onProgress: (percent) => along(percent / 200),
            ...(password && { secrets: { open: [password] } }),
          },
        );
        if (signal.aborted) return null;
        // Each picture is told by its name, which says its page: one with
        // any other name, or anywhere else, isn't one asked for. Whatever
        // is wrong, the folder and all in it go below.
        const byName = new Map(
          batch.map((page) => [textPictureName(page), page]),
        );
        const drawn = files.map((file) => {
          const page = byName.get(path.basename(file));
          if (page === undefined || path.dirname(file) !== folder) {
            throw new Error(CONFUSED);
          }
          byName.delete(path.basename(file));
          return { file, page };
        });
        notDrawn += batch.length - drawn.length;
        try {
          if (drawn.length > 0) {
            const found = await recognize(
              drawn.map((one) => one.file),
              values,
              signal,
              (fraction) => {
                if (fraction !== null) along(0.5 + fraction / 2);
              },
              (code) => pdfRecognitionProblem(code, name),
            );
            if (signal.aborted) return null;
            if (found.length !== drawn.length) throw new Error(CONFUSED);
            for (const [at, one] of drawn.entries()) {
              texts[one.page] = layoutText(found[at], layout);
            }
          }
        } finally {
          // Read, or not wanted: either way, gone before the next pages.
          await Promise.all(
            drawn.map((one) => rm(one.file, { force: true })),
          ).catch(() => {});
        }
        done += batch.length;
        along(0);
      }
    } finally {
      await rm(folder, { recursive: true, force: true }).catch(() => {});
    }
  }

  const own = facts.filter((page) => page.words > 0).length;
  const capped = capText(joinPages(texts), MAX_DOCUMENT_CHARS);
  const notes = [
    readNote(own, scanned.length - notDrawn, notDrawn),
    (capped.cut || texts.length < count) && cutNote(MAX_DOCUMENT_CHARS),
  ].filter((note): note is string => typeof note === 'string');
  if (notes.length > 0) context.note(notes.join(' '));
  return capped.text;
}

/**
 * Reads the text in a picture, on the engine chosen (macOS's Vision on its
 * own Mac), or in a PDF, from its own text and, for scanned pages,
 * recognition; and saves it as plain text or Markdown with its paragraphs
 * and columns in reading order. A file with no text in it is said plainly,
 * and nothing is saved for it.
 */
export default defineHandler({
  options,
  async run(context) {
    const { input, values } = context;
    const name = path.basename(input);
    let text: string | null;
    if (path.extname(input).toLowerCase() === '.pdf') {
      text = await readPdf(context, name);
    } else {
      // Until the first line is read, macOS may still be getting ready.
      context.progress(null);
      const picture = await pictureFor(input);
      try {
        const [lines] = await recognize(
          [picture.file],
          values,
          context.signal,
          (fraction) =>
            context.progress(fraction === null ? null : fraction * 95),
          (code) => recognitionProblem(code, name),
        );
        text = context.signal.aborted
          ? null
          : layoutText(lines ?? [], {
              format: values.format as TextFormat,
              keepLineBreaks: values.keepLineBreaks,
            });
      } finally {
        await picture.done();
      }
    }
    if (text === null || context.signal.aborted) return;
    if (!text) throw new Error(`No text was found in ${name}.`);
    const format = values.format as TextFormat;
    const out = context.outputPath('', format === 'Markdown' ? 'md' : 'txt');
    // A new file only: never one that is there.
    await writeFile(out, text, { flag: 'wx' });
  },
});
