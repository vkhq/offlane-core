// SPDX-License-Identifier: GPL-3.0-or-later
import { constants } from 'node:fs';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  type HelperErrorCode,
  type RecognizedLine,
  SIZE_BYTES,
  pictureSize,
  pictureTooLarge,
  textPictureName,
  MAX_SEARCH_CHARS,
  type SearchPage,
  fitLines,
  searchableNote,
  MAX_DOCUMENT_CHARS,
  capText,
  cutNote,
  type TextFormat,
  layoutText,
  type PageFacts,
  RECOGNIZE_BATCH,
  inBatches,
  joinPages,
  pagesToRecognize,
  pdfLines,
  readNote,
  readProgress,
  type HandlerContext,
  HelperError,
  defineHandler,
  engineHasAnswered,
  helperPaths,
  imageKindOf,
  imageRunner,
  pdf,
  pdfJobs,
  pdfPassword,
  pdfText,
  recognizeText,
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
 * The size of the picture `input`, from what its header says; null if its
 * start can't be read, or doesn't say.
 */
async function sizeOf(input: string): Promise<ReturnType<typeof pictureSize>> {
  let start: Uint8Array;
  try {
    // Without waiting, so a pipe named like a picture is never waited on.
    const handle = await open(input, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) return null;
      const buffer = Buffer.alloc(SIZE_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, SIZE_BYTES, 0);
      start = buffer.subarray(0, bytesRead);
    } finally {
      await handle.close().catch(() => {});
    }
  } catch {
    return null;
  }
  return pictureSize(start);
}

/**
 * Refuses, in words, a picture too large to read, from the size its header
 * gives, before the engine is asked to load it. A file whose start can't
 * be read, or whose size it doesn't say, is left for the engine to judge.
 */
async function checkPictureSize(input: string, name: string): Promise<void> {
  const problem = pictureTooLarge(name, await sizeOf(input));
  if (problem) throw new Error(problem);
}

/**
 * The picture `input` as the recognition engines take it, and what to do
 * once it is read: a camera RAW file, which neither engine should open
 * itself, is first made into a PNG by the image worker, upright, in a
 * folder of the run's own that `done` deletes, with the worker's note on
 * how it was made, if any; any other picture is checked for size, and one
 * with transparent parts is put on white (see onWhite); the rest are given
 * as they are.
 */
async function readablePicture(
  input: string,
  name: string,
  signal: AbortSignal,
): Promise<{ file: string; done: () => Promise<void>; note?: string }> {
  const { format } = await imageKindOf(input);
  if (format !== 'raw') {
    await checkPictureSize(input, name);
    // A JPEG holds no transparency, and what isn't known as a picture is
    // left for the engine to judge.
    if (format === null || format === 'jpeg') {
      return { file: input, done: async () => {} };
    }
    return onWhite(input, signal);
  }
  const folder = await mkdtemp(path.join(os.tmpdir(), 'offlane-text-'));
  const done = () =>
    rm(folder, { recursive: true, force: true }).catch(() => {});
  try {
    const made = await imageRunner().run(
      {
        input: path.resolve(input),
        dir: folder,
        op: { kind: 'convert', format: 'png' },
      },
      { signal },
    );
    if (!made.file) throw new Error(`${name} can’t be read as a picture.`);
    return { file: made.file, done, ...(made.note && { note: made.note }) };
  } catch (error) {
    await done();
    throw error;
  }
}

/**
 * The picture `input` with white put behind its transparent parts, by the
 * image worker, in a folder of the run's own that `done` deletes: black
 * text on a transparent background is otherwise read as black on black,
 * and nothing is found. A picture with no transparency is given as it is,
 * and so is one the worker can't open, for the engine to judge as before.
 */
async function onWhite(
  input: string,
  signal: AbortSignal,
): Promise<{ file: string; done: () => Promise<void> }> {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'offlane-text-'));
  const done = () =>
    rm(folder, { recursive: true, force: true }).catch(() => {});
  try {
    const made = await imageRunner().run(
      { input: path.resolve(input), dir: folder, op: { kind: 'flatten' } },
      { signal },
    );
    if (made.file) return { file: made.file, done };
  } catch (error) {
    if (signal.aborted) {
      await done();
      throw error;
    }
    // Only told: the picture is still read, as it is.
    console.warn(
      '[extract-text] A picture couldn’t be put on white:',
      error instanceof Error ? error.message : String(error),
    );
  }
  await done();
  return { file: input, done: async () => {} };
}

type Values = { engine: string; language: string };

/** How many pictures' sizes a failure's log line gives, at most. */
const SIZES_LOGGED = 8;

/**
 * Logs why recognition of `images` failed: the engine's own words, which
 * the person is never shown, what it wrote as it failed, and the size of
 * each picture, so a failure that comes from what was given can be told
 * from one that comes from the Mac. `again` says that it is tried once more.
 */
async function logFailure(
  error: HelperError,
  images: readonly string[],
  engine: string,
  again = false,
): Promise<void> {
  const sizes = await Promise.all(images.slice(0, SIZES_LOGGED).map(sizeOf));
  const said = sizes
    .map((size) => (size ? `${size.width}×${size.height}` : 'unknown'))
    .join(', ');
  const more = images.length > SIZES_LOGGED ? ', …' : '';
  const stderr = error.stderr.trim().split('\n').slice(-5).join(' | ');
  console.warn(
    `[extract-text] Recognition on ${engine || 'the default engine'} failed (${error.code}): ${error.message}`,
    `Pictures: ${said}${more}.`,
    stderr ? `It said: ${stderr}` : 'It said nothing more.',
    ...(again ? ['It is tried once more.'] : []),
  );
}

/**
 * The lines recognition finds in each of `images`, in their order, on the
 * engine chosen. A recognizer that wasn't ready is tried once more, with
 * the card saying meanwhile that it is getting ready, and without
 * `onProgress` hearing of less than it already has. A failure is said in
 * words for the person by `problem`, never the helper's own, which are
 * logged.
 */
async function recognize(
  images: string[],
  values: Values,
  signal: AbortSignal,
  ready: ReadyWords,
  onProgress: (fraction: number | null) => void,
  problem: (code: HelperErrorCode) => string,
): Promise<RecognizedLine[][]> {
  let again = false;
  let furthest = 0;
  try {
    const { pages } = await recognizeText(
      values.engine,
      {
        images,
        languages: values.language ? [values.language] : 'auto',
      },
      {
        signal,
        onProgress: (fraction) => {
          // The helper tells 0 before it reads its first picture, and only
          // then gets ready: progress has moved once past it.
          if (fraction !== null && fraction > 0) ready.stop();
          // The second try starts over: what the first already told, or
          // not knowing, would take the bar back.
          if (again && (fraction === null || fraction <= furthest)) return;
          furthest = Math.max(furthest, fraction ?? 0);
          onProgress(fraction);
        },
      },
      async (error) => {
        again = true;
        ready.say();
        await logFailure(error, images, values.engine, true).catch(() => {});
      },
    );
    return pages.map((page) => page.lines);
  } catch (error) {
    if (error instanceof HelperError && !signal.aborted) {
      if (error.code !== 'cancelled') {
        // The log is only told: a log that can't be written never hides
        // why the run failed.
        await logFailure(error, images, values.engine).catch(() => {});
      }
      throw new Error(problem(error.code));
    }
    throw error;
  }
}

type Context = HandlerContext<OptionValues<typeof options>>;

/** What a run's card says while text recognition gets ready, as macOS does
 *  the first time it is used after a while: a minute or more with nothing
 *  to count, which would otherwise look stuck. */
export const GETTING_READY = 'Getting text recognition ready…';

/** As GETTING_READY, until the engine chosen has recognized text once
 *  since the core started: that wait is the long one, and saying it is
 *  only the first tells the person the bar hasn't stuck and won't sit
 *  there each time. No time is named, as how long it takes differs from
 *  Mac to Mac. */
export const GETTING_READY_FIRST = `${GETTING_READY} This takes longer the first time.`;

/** How long recognition may go without word of its progress before the
 *  card says it is getting ready, until the engine chosen has recognized
 *  text once since the core started: the wait is then likely a long one. */
export const GETTING_READY_MS = 1000;

/** As GETTING_READY_MS, once the engine has recognized text: a silence is
 *  then most often only a page that takes a few seconds to read, and the
 *  words would flash past, the card growing and shrinking with them. */
export const GETTING_READY_AGAIN_MS = 5000;

type ReadyWords = {
  /** Says the words now: recognition has said it wasn't ready. */
  say: () => void;
  /** Takes the words away again: once progress moves, or recognition has
   *  ended either way. */
  stop: () => void;
};

/**
 * Says on the run's card that recognition is getting ready, if its
 * progress hasn't moved past 0 within GETTING_READY_MS, and that it takes
 * longer the first time while the engine chosen hasn't recognized text
 * yet. Once it has, the words wait for GETTING_READY_AGAIN_MS.
 */
function readyWords(context: Context): ReadyWords {
  let said = false;
  // Asked each time it matters: another run may have got the engine ready
  // since this one began.
  const answered = () =>
    engineHasAnswered('text', context.values.engine, 'recognize-text');
  const say = () => {
    clearTimeout(timer);
    said = true;
    context.step?.(answered() ? GETTING_READY : GETTING_READY_FIRST);
  };
  let timer = setTimeout(() => {
    if (!answered()) {
      say();
      return;
    }
    timer = setTimeout(say, GETTING_READY_AGAIN_MS - GETTING_READY_MS);
    timer.unref?.();
  }, GETTING_READY_MS);
  timer.unref?.();
  return {
    say,
    stop: () => {
      clearTimeout(timer);
      if (!said) return;
      said = false;
      context.step?.(null);
    },
  };
}

/**
 * Draws the `scanned` pages of the PDF `input` a few at a time into a
 * folder of the run's own, recognizes the text in each, and hands each
 * page's lines to `found`, in page order, until it answers false. Each
 * picture is deleted once it is read, and the folder when all are.
 * `along` is told how far it has got, from 0 to 1. Gives how many pages couldn't be drawn and how many
 * were left unread once `found` said to stop, or null if the run was
 * cancelled.
 */
async function recognizePages(
  context: Context,
  name: string,
  input: string,
  password: string,
  scanned: readonly number[],
  found: (page: number, lines: RecognizedLine[]) => boolean,
  along: (share: number) => void,
): Promise<{ notDrawn: number; left: number } | null> {
  const { values, signal } = context;
  let notDrawn = 0;
  let handed = 0;
  let stopped = false;
  if (scanned.length === 0) return { notDrawn, left: 0 };
  // Recognizing pages is what makes a run long: its card says so.
  context.slow?.();
  const folder = await mkdtemp(path.join(os.tmpdir(), 'offlane-text-'));
  try {
    let done = 0;
    for (const batch of inBatches([...scanned], RECOGNIZE_BATCH)) {
      const step = (share: number) =>
        along((done + share * batch.length) / scanned.length);
      const { files } = await pdfJobs().run(
        { kind: 'render-for-text', input, pages: batch },
        {
          dir: folder,
          signal,
          onProgress: (percent) => step(percent / 200),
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
      // Recognition may sit with nothing to count while macOS gets ready:
      // the card says so meanwhile.
      const ready = readyWords(context);
      try {
        if (drawn.length > 0) {
          const lines = await recognize(
            drawn.map((one) => one.file),
            values,
            signal,
            ready,
            (fraction) => {
              if (fraction !== null) step(0.5 + fraction / 2);
            },
            (code) => pdfRecognitionProblem(code, name),
          );
          if (signal.aborted) return null;
          if (lines.length !== drawn.length) throw new Error(CONFUSED);
          for (const [at, one] of drawn.entries()) {
            handed += 1;
            if (!found(one.page, lines[at])) {
              stopped = true;
              break;
            }
          }
        }
      } finally {
        ready.stop();
        // Read, or not wanted: either way, gone before the next pages.
        await Promise.all(
          drawn.map((one) => rm(one.file, { force: true })),
        ).catch(() => {});
      }
      done += batch.length;
      along(done / scanned.length);
      // Enough has been read: the pages after it would only be left out,
      // and a long scan's would take hours.
      if (stopped) break;
    }
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
  return { notDrawn, left: scanned.length - handed - notDrawn };
}

/**
 * The text of the PDF the run is on: each page's own text where it has
 * some, and, for pages with none that aren't blank, the text recognized in
 * a picture of the page. Each page is laid out as it is read, so only its
 * text is kept, and reading stops once there is more than a file of text
 * holds. Empty if no page has any text; null if the run was cancelled.
 */
async function readPdf(
  context: Context,
  name: string,
  layout: { format: TextFormat; keepLineBreaks: boolean },
): Promise<string | null> {
  const { values, signal } = context;
  const input = path.resolve(context.input);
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
      facts.push({
        words: text.words.length,
        blank: text.blank,
        scanned: text.scanned,
      });
      length += own.length;
      context.progress(readProgress((page + 1) / pages, 1, 0));
      return length <= MAX_DOCUMENT_CHARS;
    },
  );
  if (signal.aborted) return null;

  const scanned = pagesToRecognize(facts);
  const recognized = await recognizePages(
    context,
    name,
    input,
    password,
    scanned,
    (page, lines) => {
      texts[page] = layoutText(lines, layout);
      // Pages come in order: once those up to this one are more than is
      // kept, every page after it would be cut.
      let before = 0;
      for (let at = 0; at <= page; at++) before += texts[at].length + 2;
      return before <= MAX_DOCUMENT_CHARS;
    },
    (share) =>
      context.progress(readProgress(1, scanned.length, share * scanned.length)),
  );
  if (recognized === null) return null;
  const { notDrawn, left } = recognized;

  const own = facts.filter((page) => page.words > 0).length;
  const capped = capText(joinPages(texts), MAX_DOCUMENT_CHARS);
  const notes = [
    readNote(own, scanned.length - notDrawn - left, notDrawn),
    (capped.cut || texts.length < count || left > 0) &&
      cutNote(MAX_DOCUMENT_CHARS),
  ].filter((note): note is string => typeof note === 'string');
  if (notes.length > 0) context.note(notes.join(' '));
  return capped.text;
}

/** What a searchable copy is called: "Scan-searchable.pdf". */
export const SEARCHABLE_SUFFIX = '-searchable';

/** The Format choice that saves a searchable copy of a PDF. */
export const SEARCHABLE = 'Searchable PDF';

/** How much of a searchable copy's run is reading and recognizing; the
 *  rest is writing the copy. */
const READING_SHARE = 0.85;

/**
 * Saves a searchable copy of the PDF the run is on: its scanned pages,
 * those with no text of their own that aren't blank, are drawn and
 * recognized, and what is read is written into them, unseen, where it was
 * read. Pages with text of their own are left as they are. A PDF that has
 * no scanned pages, or none with any text found, is said plainly, and
 * nothing is saved for it.
 */
async function searchablePdf(context: Context, name: string): Promise<void> {
  const { values, signal } = context;
  const input = path.resolve(context.input);
  const reading = (percent: number) =>
    context.progress(percent * READING_SHARE);
  // The ticket is taken once: the same password opens the file to read
  // it, to draw its pages and to write the copy.
  const password = values.password ? pdfPassword(values.password) : '';
  const facts: PageFacts[] = [];
  await pdfText(input, password, signal, ({ text }, page, pages) => {
    facts.push({
      words: text.words.length,
      blank: text.blank,
      scanned: text.scanned,
    });
    reading(readProgress((page + 1) / pages, 1, 0));
    return true;
  });
  if (signal.aborted) return;

  const scanned = pagesToRecognize(facts);
  if (scanned.length === 0) {
    throw new Error(
      facts.some((page) => page.words > 0)
        ? `${name} can already be searched: every page has text of its own.`
        : `No text was found in ${name}.`,
    );
  }
  const pages: SearchPage[] = [];
  let empty = 0;
  let tooMuch = 0;
  let chars = 0;
  const recognized = await recognizePages(
    context,
    name,
    input,
    password,
    scanned,
    (page, lines) => {
      const kept = fitLines(lines);
      if (kept.length === 0) {
        empty++;
        return true;
      }
      // Pages come in order, so once one is past what a copy can hold,
      // so is every one after it, and they aren't read.
      const more = kept.reduce((sum, line) => sum + line.text.length, 0);
      if (chars + more > MAX_SEARCH_CHARS) {
        tooMuch++;
        return false;
      }
      chars += more;
      pages.push({ page, lines: kept });
      return true;
    },
    (share) => reading(readProgress(1, scanned.length, share * scanned.length)),
  );
  if (recognized === null || signal.aborted) return;
  const { notDrawn, left } = recognized;
  if (pages.length === 0) throw new Error(`No text was found in ${name}.`);

  context.note(searchableNote(pages.length, empty, notDrawn, tooMuch + left));
  await pdf(
    {
      ...context,
      progress: (percent) =>
        context.progress(
          percent === null
            ? null
            : READING_SHARE * 100 + percent * (1 - READING_SHARE),
        ),
    },
    { kind: 'searchable', input: context.input, pages },
    {
      ...(password && { secrets: { open: [password] } }),
      suffix: SEARCHABLE_SUFFIX,
    },
  );
}

/**
 * What a run saves, by the Format chosen and whether its file is a PDF: a
 * searchable copy only of a PDF; for a picture with Searchable PDF chosen,
 * its text as plain text, which is said, so a run of pictures and PDFs
 * together does what it can for each.
 */
export function saveAs(
  format: string,
  isPdf: boolean,
  name: string,
): { searchable: boolean; text: TextFormat; note: string | null } {
  if (format !== SEARCHABLE) {
    return {
      searchable: false,
      text: format === 'Markdown' ? 'Markdown' : 'Plain Text',
      note: null,
    };
  }
  return isPdf
    ? { searchable: true, text: 'Plain Text', note: null }
    : {
        searchable: false,
        text: 'Plain Text',
        note: `A searchable copy is made only of a PDF, so the text of ${name} was saved as plain text.`,
      };
}

/**
 * Reads the text in a picture, on the engine chosen (macOS's Vision on its
 * own Mac), or in a PDF, from its own text and, for scanned pages,
 * recognition; and saves it as plain text or Markdown with its paragraphs
 * and columns in reading order, or, for a PDF, as a searchable copy. A file
 * with no text in it is said plainly, and nothing is saved for it.
 */
export default defineHandler({
  options,
  async run(context) {
    const { input, values } = context;
    const name = path.basename(input);
    const isPdf = path.extname(input).toLowerCase() === '.pdf';
    const save = saveAs(values.format, isPdf, name);
    if (save.searchable) {
      await searchablePdf(context, name);
      return;
    }
    const layout = {
      format: save.text,
      keepLineBreaks: values.keepLineBreaks,
    };
    let text: string | null;
    let made: string | undefined;
    if (isPdf) {
      text = await readPdf(context, name, layout);
    } else {
      // Until the first line is read, macOS may still be getting ready.
      context.progress(null);
      const readable = await readablePicture(input, name, context.signal);
      made = readable.note;
      const picture = await helperPaths([readable.file]).catch(
        async (error: unknown) => {
          await readable.done();
          throw error;
        },
      );
      const ready = readyWords(context);
      try {
        const [lines] = await recognize(
          picture.paths,
          values,
          context.signal,
          ready,
          (fraction) =>
            context.progress(fraction === null ? null : fraction * 95),
          (code) => recognitionProblem(code, name),
        );
        text = context.signal.aborted ? null : layoutText(lines ?? [], layout);
      } finally {
        ready.stop();
        await picture.done();
        await readable.done();
      }
    }
    if (text === null || context.signal.aborted) return;
    if (!text) throw new Error(`No text was found in ${name}.`);
    // Only the job's last note is kept: how the picture was made, then
    // what the format says.
    const notes = [made, save.note].filter(Boolean);
    if (notes.length > 0) context.note(notes.join(' '));
    const out = context.outputPath('', save.text === 'Markdown' ? 'md' : 'txt');
    // A new file only: never one that is there.
    await writeFile(out, text, { flag: 'wx' });
  },
});
