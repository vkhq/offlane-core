// SPDX-License-Identifier: GPL-3.0-or-later
//
// The document converter, downloaded from Settings › Engines: pandoc, as
// WebAssembly (one build for every Mac), run in a worker process of its own
// (pandocWorkerMain.ts). It turns documents into each other: Word,
// OpenDocument, RTF, HTML, Markdown, EPUB, plain text, notebooks,
// reStructuredText, Org and LaTeX in, the first seven out (see
// DOCUMENT_CONVERT_FROM and DOCUMENT_CONVERT_TO). Tools call the functions
// at the end of this file, which go to the converter compose.ts sets.
//
// Each conversion gets a folder of its own in the job's folder, beside the
// file it is to make, and that folder is all the worker lets pandoc see.
// The input is copied in under a plain name (text is first made UTF-8, and
// plain text pandoc's own document format, so none of it is read as
// markup); the output is made there, with its pictures, for HTML and
// Markdown, in a folder named after it. Only a whole output, checked, is
// put where it was asked for, its pictures beside it, and the folder goes,
// whatever happened.
//
// One conversion runs at a time in the whole core, in the same line as
// the Office document converter's (documents.ts): each can take gigabytes.
// The worker is started for the first, kept while conversions come
// (compiling the program takes a moment), and stopped once idle a while,
// when a conversion is cancelled or takes too long, and when the core
// stops. Its memory has a ceiling (see pandocWorker.ts).
//
// What pandoc says is its own and never reaches a person: the worker
// tells only the kind of failure, said here in plain words.
//
// No Electron import: the app passes in how the worker is started, and
// tests give a fake one.
import { constants } from 'node:fs';
import {
  copyFile,
  link,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import {
  type DocumentConvertFrom,
  type DocumentConvertTo,
  PICTURES_BESIDE,
  isDocumentConvertFrom,
  isDocumentConvertTo,
} from '../../shared/documentFormats';
import { decodeDocument } from '../../shared/text/detect';
import { inside } from '../toolkits/installer';
import { Turns, sharedTurns } from './documents';
import { EngineError } from './index';
import {
  type ConvertAnswer,
  type ConvertRequest,
  type FileRef,
  inputName,
  outputName,
} from './pandocWorker';

/** The document converter's part, and its program inside it. */
export const DOCUMENT_CONVERTER_PART = 'pandoc';
const PROGRAM = 'pandoc.wasm';

/** The version of pandoc's own document format its build reads: plain
 *  text is handed over in it. */
export const DOCUMENT_FORMAT_VERSION = [1, 23, 1, 2];

/** The largest document taken, in bytes; and of the kinds read as text,
 *  which are read whole to be made UTF-8. */
export const MAX_INPUT_BYTES = 100 * 1024 * 1024;
export const MAX_TEXT_BYTES = 32 * 1024 * 1024;

/** The memory the program may have, in MiB (see pandocWorker.ts). */
const MEMORY_MIB = 2048;

/** How long the worker is kept with nothing to do, in ms. */
const IDLE_MS = 60_000;

/** Starting and a short document take seconds; a long one about a
 *  minute a megabyte on an older Mac. Never more than 20 minutes. */
const timeoutFor = (bytes: number) =>
  Math.min(20 * 60_000, 120_000 + (bytes / (1024 * 1024)) * 60_000);

/** Kinds that are text, made UTF-8 before pandoc reads them. */
const TEXT_KINDS: readonly DocumentConvertFrom[] = [
  'md',
  'html',
  'txt',
  'ipynb',
  'rst',
  'org',
  'tex',
];

/** Kinds made that may be empty: an empty document's text. */
const MAY_BE_EMPTY: readonly DocumentConvertTo[] = ['txt', 'md'];

/** Why a conversion failed, by kind, for a tool that words it its own way. */
export type ConvertDocumentErrorCode =
  | 'not-downloaded'
  | 'unsupported'
  | 'unreadable'
  | 'empty'
  | 'too-big'
  | 'too-long'
  | 'cancelled'
  | 'failed';

/** A conversion failed; its message is the person's words. */
export class ConvertDocumentError extends EngineError {
  constructor(
    readonly code: ConvertDocumentErrorCode,
    message: string,
    /** What kind of failure it was, for debug info; never pandoc's own
     *  words. */
    detail = '',
  ) {
    super(message, detail);
    this.name = 'ConvertDocumentError';
  }
}

const WORDS = {
  notDownloaded:
    'The document converter isn’t downloaded. Download it in Settings › Engines.',
  cantRead: 'The document converter can’t read this kind of file.',
  cantMake: 'The document converter can’t make this kind of file.',
  path: 'Can’t read that file.',
  unreadable:
    'This document couldn’t be read. It may be damaged, or not the kind of file its name says.',
  empty: (name: string) => `${name} is empty, so there’s nothing to convert.`,
  tooBig: 'This document is too big to convert on this Mac.',
  tooLong: 'The document converter took too long, so it was stopped.',
  crashed: 'The document converter stopped unexpectedly.',
  damaged:
    'The document converter isn’t as it was downloaded. Remove it in Settings › Engines, then download it again.',
  failed: 'The document converter couldn’t convert this document.',
  noOutput: 'The document converter made no usable file.',
  notSaved: 'The converted document couldn’t be saved in this folder.',
  exists: 'A file of that name is there already.',
  notReady: 'The document converter isn’t ready yet.',
  cancelled: 'Cancelled.',
};

const cancelled = () => new ConvertDocumentError('cancelled', WORDS.cancelled);

/** A started worker, as Electron's UtilityProcess is. */
export type PandocWorkerHandle = {
  postMessage: (message: unknown) => void;
  kill: () => boolean | void;
  on: ((event: 'message', listener: (message: unknown) => void) => unknown) &
    ((event: 'exit', listener: (code: number) => void) => unknown);
};

/** A part as installed: where its files are, and their hashes. */
type InstalledFiles = { dir: string; files: Record<string, string> };

export type PandocConverterDeps = {
  /** Part `id` as installed, or null. Looked up for each conversion, so a
   *  download or removal applies at once. */
  installed: (id: string) => InstalledFiles | null;
  /** Starts a worker. */
  start: () => PandocWorkerHandle;
  /** How long the worker is kept with nothing to do, in ms. */
  idleMs?: number;
  /** How long converting a document of `bytes` may take, in ms. */
  timeoutMs?: (bytes: number) => number;
  /** The memory the program may have, in MiB. */
  memoryMiB?: number;
  /** Whose turn it is; the core's one line unless tests give their own. */
  turns?: Turns;
  /** The most plain text may take in pandoc's own format, in bytes. */
  plainDocumentBytes?: number;
};

export type ConvertDocumentOptions = {
  /** Aborting stops the conversion, or its wait for its turn. */
  signal?: AbortSignal;
};

/** What a conversion made besides its file. */
export type ConvertDocumentResult = {
  /** The folder its pictures were put in, beside it; null if none was. */
  pictures: string | null;
};

/** The conversion with the worker. */
type Pending = {
  request: ConvertRequest;
  resolve: () => void;
  reject: (error: Error) => void;
  deadline: NodeJS.Timeout;
  signal?: AbortSignal;
  onAbort?: () => void;
};

/** A path a conversion may be given: absolute and plain. */
function checkPath(file: unknown): asserts file is string {
  if (
    typeof file !== 'string' ||
    !path.isAbsolute(file) ||
    path.normalize(file) !== file ||
    file.includes('\0')
  ) {
    throw new ConvertDocumentError('failed', WORDS.path);
  }
}

/** A file's kind, by its extension. */
const kindOf = (file: string) => path.extname(file).slice(1).toLowerCase();

/** The most plain text may take once in pandoc's own document format, in
 *  bytes: a text of many short words takes several times its own size. */
export const MAX_PLAIN_DOCUMENT_BYTES = 256 * 1024 * 1024;

/**
 * Plain text as pandoc's own document format: a paragraph for each run of
 * lines between blank ones, its lines kept apart, its words as words. No
 * character in it can be read as markup. Given as pieces of JSON, a word
 * at a time, so a long text is never held as one object or string: one of
 * millions of short words would take gigabytes of this process's memory,
 * and more than a string can hold.
 */
export function* plainTextPieces(text: string): Generator<string> {
  yield `{"pandoc-api-version":${JSON.stringify(DOCUMENT_FORMAT_VERSION)},"meta":{},"blocks":[`;
  let paragraphs = 0;
  let inParagraph = false;
  for (let at = 0; at <= text.length;) {
    const newline = text.indexOf('\n', at);
    const end = newline === -1 ? text.length : newline;
    const line = text.slice(at, end).trim();
    at = end + 1;
    if (line === '') {
      if (inParagraph) yield ']}';
      inParagraph = false;
      continue;
    }
    if (inParagraph) {
      yield ',{"t":"LineBreak"}';
    } else {
      yield `${paragraphs > 0 ? ',' : ''}{"t":"Para","c":[`;
      paragraphs += 1;
    }
    let words = 0;
    for (const [word] of line.matchAll(/[^ \t]+/g)) {
      const str = `{"t":"Str","c":${JSON.stringify(word)}}`;
      yield words > 0 ? `,{"t":"Space"},${str}` : inParagraph ? `,${str}` : str;
      words += 1;
    }
    inParagraph = true;
  }
  if (inParagraph) yield ']}';
  yield ']}';
}

/** Plain text as pandoc's own document format, whole (see
 *  plainTextPieces). */
export const plainTextDocument = (text: string): string =>
  Array.from(plainTextPieces(text)).join('');

/** Writes plain text as pandoc's own document format into the new file
 *  `file`, a little at a time; one that would take more than `most` bytes
 *  is too big. */
async function writePlainTextDocument(
  file: string,
  text: string,
  most: number,
): Promise<void> {
  const out = await open(file, 'wx');
  try {
    let pending = '';
    let written = 0;
    const flush = async () => {
      const bytes = Buffer.from(pending, 'utf8');
      pending = '';
      written += bytes.length;
      if (written > most) {
        throw new ConvertDocumentError('too-big', WORDS.tooBig);
      }
      await out.write(bytes);
    };
    for (const piece of plainTextPieces(text)) {
      pending += piece;
      if (pending.length >= 1024 * 1024) await flush();
    }
    await flush();
  } finally {
    await out.close().catch(() => {});
  }
}

/** The first bytes each kind made with a fixed start begins with: a zip's
 *  for Word, OpenDocument and EPUB, and RTF's own. */
function looksLike(start: Buffer, to: DocumentConvertTo): boolean {
  if (to === 'docx' || to === 'odt' || to === 'epub') {
    return start.toString('latin1').startsWith('PK\x03\x04');
  }
  if (to === 'rtf') return start.toString('latin1').startsWith('{\\rtf');
  return true;
}

/**
 * The name of the folder an output's pictures go in: "Report_files", as
 * browsers name a page's, or with a number after it if that is taken. The
 * output's links name it, so it is chosen before converting. pandoc puts
 * the name in those links as it is, so a character a link reads as more
 * than a name (# starts a fragment, ? a query, % an escape, : a scheme,
 * \ a slash) becomes "_", or the pictures wouldn't show.
 */
async function freePicturesName(out: string): Promise<string> {
  const stem = Array.from(path.parse(out).name.replace(/[#?%:\\]/g, '_'))
    .slice(0, 200)
    .join('');
  const base = `${stem || 'Document'}_files`;
  for (let count = 1; count <= 100; count += 1) {
    const name = count === 1 ? base : `${base} ${count}`;
    const taken = await lstat(path.join(path.dirname(out), name)).then(
      () => true,
      () => false,
    );
    if (!taken) return name;
  }
  throw new ConvertDocumentError('failed', WORDS.exists);
}

/**
 * Puts the folder `from` at `to`, which must not be there yet: each
 * folder made again and each file linked (or copied, on a drive without
 * links). Anything else (a link) is left out.
 */
async function placeFolder(from: string, to: string): Promise<void> {
  await mkdir(to);
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    const target = path.join(to, entry.name);
    if (entry.isDirectory()) {
      await placeFolder(source, target);
    } else if (entry.isFile()) {
      await link(source, target).catch(() =>
        copyFile(source, target, constants.COPYFILE_EXCL),
      );
    }
  }
}

/** The input, opened without waiting (a pipe named like a document is
 *  never waited on), if it is a plain file; null if it isn't, or can't be
 *  opened. */
async function openInput(file: string) {
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NONBLOCK,
  ).catch(() => null);
  if (!handle) return null;
  const info = await handle.stat().catch(() => null);
  if (!info?.isFile()) {
    await handle.close().catch(() => {});
    return null;
  }
  return { handle, size: info.size };
}

/** The document converter, run in its worker. */
export class PandocConverter {
  private worker: PandocWorkerHandle | null = null;
  private current: Pending | null = null;
  private idle: NodeJS.Timeout | null = null;
  private nextId = 1;
  private readonly turns: Turns;

  constructor(private readonly deps: PandocConverterDeps) {
    this.turns = deps.turns ?? sharedTurns;
  }

  /** The program as installed, with its hash; null if it isn't. */
  private program(): FileRef | null {
    const part = this.deps.installed(DOCUMENT_CONVERTER_PART);
    const sha256 = part?.files[PROGRAM];
    if (!part || !sha256) return null;
    try {
      return { path: inside(part.dir, PROGRAM), sha256 };
    } catch {
      return null;
    }
  }

  /** Whether documents can be converted now: the converter is
   *  downloaded. */
  available(): boolean {
    return this.program() !== null;
  }

  /**
   * Makes `input`, a document of a kind its extension names (one of
   * DOCUMENT_CONVERT_FROM), into `out`, of the kind its extension names
   * (one of DOCUMENT_CONVERT_TO). Both paths are absolute; `out` is a new
   * file in the job's folder. Throws a ConvertDocumentError in words.
   */
  async convert(
    input: string,
    out: string,
    options: ConvertDocumentOptions = {},
  ): Promise<ConvertDocumentResult> {
    const { signal } = options;
    checkPath(input);
    checkPath(out);
    const from = kindOf(input);
    const to = kindOf(out);
    if (!isDocumentConvertFrom(from)) {
      throw new ConvertDocumentError('unsupported', WORDS.cantRead);
    }
    if (!isDocumentConvertTo(to)) {
      throw new ConvertDocumentError('unsupported', WORDS.cantMake);
    }
    const wasm = this.program();
    if (!wasm) {
      throw new ConvertDocumentError('not-downloaded', WORDS.notDownloaded);
    }
    if (signal?.aborted) throw cancelled();
    const opened = await openInput(input);
    if (!opened) throw new ConvertDocumentError('unreadable', WORDS.unreadable);
    const { handle, size } = opened;
    if (size === 0) {
      await handle.close().catch(() => {});
      // Its name, never its path: a path can carry a person's name.
      throw new ConvertDocumentError(
        'empty',
        WORDS.empty(path.basename(input)),
      );
    }
    if (size > (TEXT_KINDS.includes(from) ? MAX_TEXT_BYTES : MAX_INPUT_BYTES)) {
      await handle.close().catch(() => {});
      throw new ConvertDocumentError('too-big', WORDS.tooBig);
    }
    // The line is shared with the Office document converter, whose own
    // error says a wait was cancelled: this converter's says it here.
    const done = await this.turns.take(signal).catch(async () => {
      await handle.close().catch(() => {});
      throw cancelled();
    });
    let work: string | null = null;
    /** What was put beside `out`, taken away again if a later step fails. */
    const placed: string[] = [];
    try {
      work = await mkdtemp(path.join(path.dirname(out), '.convert-document-'));
      const given = path.join(work, inputName(from));
      if (TEXT_KINDS.includes(from)) {
        const decoded = decodeDocument(await handle.readFile());
        if (!decoded) {
          throw new ConvertDocumentError('unreadable', WORDS.unreadable);
        }
        if (from === 'txt') {
          await writePlainTextDocument(
            given,
            decoded.text,
            this.deps.plainDocumentBytes ?? MAX_PLAIN_DOCUMENT_BYTES,
          );
        } else {
          await writeFile(given, decoded.text, { flag: 'wx' });
        }
      } else {
        await copyFile(input, given, constants.COPYFILE_EXCL);
      }
      await handle.close().catch(() => {});

      const pictures = PICTURES_BESIDE.includes(to)
        ? await freePicturesName(out)
        : null;
      const title =
        to === 'html'
          ? Array.from(path.parse(out).name).slice(0, 200).join('')
          : null;
      await this.send(
        {
          type: 'convert',
          id: this.nextId++,
          wasm,
          folder: work,
          from,
          to,
          pictures,
          title: title || null,
          memoryMiB: this.deps.memoryMiB ?? MEMORY_MIB,
        },
        size,
        signal,
      );
      if (signal?.aborted) throw cancelled();

      const made = path.join(work, outputName(to));
      const info = await lstat(made).catch(() => null);
      if (!info?.isFile() || (info.size === 0 && !MAY_BE_EMPTY.includes(to))) {
        throw new ConvertDocumentError('failed', WORDS.noOutput);
      }
      const start = Buffer.alloc(16);
      const madeHandle = await open(
        made,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        await madeHandle.read(start, 0, start.length, 0);
      } finally {
        await madeHandle.close().catch(() => {});
      }
      if (!looksLike(start, to)) {
        throw new ConvertDocumentError('failed', WORDS.noOutput);
      }

      let picturesPlaced: string | null = null;
      if (pictures) {
        const extracted = path.join(work, pictures);
        const found = await lstat(extracted).catch(() => null);
        if (found?.isDirectory()) {
          const target = path.join(path.dirname(out), pictures);
          await placeFolder(extracted, target).catch(
            (error: NodeJS.ErrnoException) => {
              // Made by this run only if it got as far as making it.
              if (error.code !== 'EEXIST') placed.push(target);
              throw new ConvertDocumentError(
                'failed',
                error.code === 'EEXIST' ? WORDS.exists : WORDS.notSaved,
              );
            },
          );
          placed.push(target);
          picturesPlaced = target;
        }
      }
      // A link, not a move, so it never replaces a file that is there; a
      // copy, as carefully, on a drive without links.
      const failed = await link(made, out).then(
        () => null,
        (error: NodeJS.ErrnoException) =>
          error.code === 'EEXIST'
            ? error
            : copyFile(made, out, constants.COPYFILE_EXCL).then(
                () => null,
                (copyError: NodeJS.ErrnoException) => copyError,
              ),
      );
      if (failed) {
        throw new ConvertDocumentError(
          'failed',
          failed.code === 'EEXIST' ? WORDS.exists : WORDS.notSaved,
        );
      }
      return { pictures: picturesPlaced };
    } catch (error) {
      for (const one of placed) {
        await rm(one, { recursive: true, force: true }).catch(() => {});
      }
      // Anything else (a folder it can't write in, a disk that's full) is
      // said plainly too: a file system's own words name paths.
      if (error instanceof ConvertDocumentError) throw error;
      throw new ConvertDocumentError('failed', WORDS.notSaved);
    } finally {
      await handle.close().catch(() => {});
      if (work)
        await rm(work, { recursive: true, force: true }).catch(() => {});
      done();
    }
  }

  /** Has the worker do `request`; settles once it has answered, or has
   *  been stopped. */
  private send(
    request: ConvertRequest,
    bytes: number,
    signal?: AbortSignal,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(cancelled());
        return;
      }
      if (this.idle) {
        clearTimeout(this.idle);
        this.idle = null;
      }
      const pending: Pending = {
        request,
        resolve,
        reject,
        signal,
        deadline: setTimeout(
          () => {
            this.stopWorker();
            this.settle(
              pending,
              new ConvertDocumentError('too-long', WORDS.tooLong, 'time limit'),
            );
          },
          (this.deps.timeoutMs ?? timeoutFor)(bytes),
        ),
      };
      if (signal) {
        // The program can't be stopped half way: its worker is.
        pending.onAbort = () => {
          this.stopWorker();
          this.settle(pending, cancelled());
        };
        signal.addEventListener('abort', pending.onAbort, { once: true });
      }
      this.current = pending;
      try {
        this.ensureWorker().postMessage(request);
      } catch {
        this.stopWorker();
        this.settle(
          pending,
          new ConvertDocumentError('failed', WORDS.crashed, 'not started'),
        );
      }
    });
  }

  private ensureWorker(): PandocWorkerHandle {
    if (this.worker) return this.worker;
    const worker = this.deps.start();
    this.worker = worker;
    worker.on('message', (raw) => {
      if (this.worker !== worker) return;
      this.answer(raw);
    });
    worker.on('exit', (code) => {
      if (this.worker !== worker) return;
      this.worker = null;
      if (this.current) {
        this.settle(
          this.current,
          new ConvertDocumentError('failed', WORDS.crashed, `exit ${code}`),
        );
      }
    });
    return worker;
  }

  private answer(raw: unknown) {
    const pending = this.current;
    if (!pending) return;
    const answer = checkAnswer(raw, pending.request);
    if (!answer) {
      // A worker that says something else can't be trusted with more.
      this.stopWorker();
      this.settle(
        pending,
        new ConvertDocumentError('failed', WORDS.failed, 'unexpected answer'),
      );
      return;
    }
    if (answer.type === 'done') {
      this.settle(pending, null);
      return;
    }
    const detail = `the converter said ${answer.code}`;
    switch (answer.code) {
      case 'unreadable':
        this.settle(
          pending,
          new ConvertDocumentError('unreadable', WORDS.unreadable, detail),
        );
        return;
      case 'too-big':
        // What ran out of memory is let go of with its process.
        this.stopWorker();
        this.settle(
          pending,
          new ConvertDocumentError('too-big', WORDS.tooBig, detail),
        );
        return;
      case 'damaged':
        this.settle(
          pending,
          new ConvertDocumentError('failed', WORDS.damaged, detail),
        );
        return;
      default:
        // A run that stopped part way leaves its runtime as it was then.
        this.stopWorker();
        this.settle(
          pending,
          new ConvertDocumentError('failed', WORDS.failed, detail),
        );
    }
  }

  /** Ends `pending` with `outcome`; once the worker is free, it is
   *  stopped after a while idle. */
  private settle(pending: Pending, outcome: Error | null) {
    if (this.current !== pending) return;
    this.current = null;
    clearTimeout(pending.deadline);
    if (pending.onAbort) {
      pending.signal?.removeEventListener('abort', pending.onAbort);
    }
    if (outcome) pending.reject(outcome);
    else pending.resolve();
    if (this.worker) {
      if (this.idle) clearTimeout(this.idle);
      this.idle = setTimeout(
        () => this.stopIfIdle(),
        this.deps.idleMs ?? IDLE_MS,
      );
      this.idle.unref?.();
    }
  }

  private stopWorker() {
    const worker = this.worker;
    this.worker = null;
    try {
      worker?.kill();
    } catch {
      // Already gone.
    }
  }

  /** Stops the worker if it has nothing to do, letting go of the program
   *  it holds: after a while idle, and when a download changes. */
  stopIfIdle() {
    if (this.current) return;
    if (this.idle) {
      clearTimeout(this.idle);
      this.idle = null;
    }
    this.stopWorker();
  }

  /** Stops everything: the core is stopping. */
  stop() {
    if (this.current) {
      this.stopWorker();
      this.settle(this.current, cancelled());
    }
    this.stopIfIdle();
  }
}

/** `raw` as the worker's answer to `request`, or null if it isn't one. */
function checkAnswer(
  raw: unknown,
  request: ConvertRequest,
): ConvertAnswer | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const answer = raw as ConvertAnswer;
  if (answer.id !== request.id) return null;
  if (answer.type === 'done') return answer;
  if (
    answer.type === 'failed' &&
    ['unreadable', 'too-big', 'damaged', 'failed'].includes(answer.code)
  ) {
    return answer;
  }
  return null;
}

let current: PandocConverter | null = null;

/** Sets the document converter tools use, once compose.ts has made it
 *  (tests: their own). */
export function setPandocConverter(next: PandocConverter | null) {
  current = next;
}

/** Whether documents can be converted into each other now: the document
 *  converter is downloaded. */
export const canConvertDocuments = () => current?.available() ?? false;

/** Makes the document `input` into `out`, each of the kind its extension
 *  names (see PandocConverter.convert). */
export const convertDocument = (
  input: string,
  out: string,
  options?: ConvertDocumentOptions,
): Promise<ConvertDocumentResult> =>
  current
    ? current.convert(input, out, options)
    : Promise.reject(new ConvertDocumentError('failed', WORDS.notReady));
