// SPDX-License-Identifier: GPL-3.0-or-later
//
// The Office document converter, which comes in the Documents toolkit: it
// turns Office files into PDFs, PDFs back into Office files, and PDFs into
// archival PDF/A copies. Tools call the functions at the end of this file,
// which go to the converter compose.ts sets. They rely on nothing but
// `DocumentConverter`, so another converter could take this one's place.
//
// The toolkit's own program, office-convert, runs the converter confined
// by macOS's sandbox, with no network, at most 1 GB of memory and a time
// limit of its own. Here it is run with argument lists only, never a
// shell: a fixed command, a level from a fixed list, and paths that are
// absolute and of this file's own making, so none can be read as an
// option. It has a time limit past its own, and is stopped by SIGTERM,
// which it passes on to Java. One conversion runs at a time in the whole
// core: a Mac with 8 GB has no room for two such Java runtimes beside
// everything else.
//
// Each conversion gets a folder of its own in the job's folder, beside the
// file it is to make: the input is linked in under a plain name whose
// extension says its kind, the output is made there, and office-convert
// puts its temporary files there too. Only a whole output, checked, is
// linked to where it was asked for, and the folder goes, whatever
// happened. What the converter prints is its own and never reaches a
// person: its exit status is told in plain words instead.
//
// No Electron import: tests give a fake program and a fake runner.
import { constants } from 'node:fs';
import { copyFile, link, mkdtemp, open, rm, symlink } from 'node:fs/promises';
import path from 'node:path';

import {
  isOfficeToPdfExtension,
  isPdfaLevel,
  isPdfToOfficeFormat,
  type PdfaLevel,
  type PdfToOfficeFormat,
} from '../../shared/documentFormats';
import { run as runProgram, type RunResult } from '../engine/runner';
import { ToolkitMissingError } from '../toolkits/store';
import { EngineError } from './index';

/** Why a conversion failed, by kind, for a tool that words it its own way. */
export type DocumentConvertErrorCode =
  | 'unsupported'
  | 'unreadable'
  | 'too-long'
  | 'cancelled'
  | 'failed';

/** A conversion failed; its message is the person's words. */
export class DocumentConvertError extends EngineError {
  constructor(
    readonly code: DocumentConvertErrorCode,
    message: string,
    /** Its exit status, for debug info; never the converter's own words. */
    detail = '',
  ) {
    super(message, detail);
    this.name = 'DocumentConvertError';
  }
}

export type DocumentConvertOptions = {
  /** Aborting stops the conversion, or its wait for its turn. */
  signal?: AbortSignal;
};

/**
 * What tools need of a document converter. Each path is absolute; `out`
 * is a new file in the job's folder, which is where anything else the
 * conversion makes goes too, and is gone again by the time it ends. A
 * failure throws a DocumentConvertError in words, or a ToolkitMissingError
 * while the converter isn't installed.
 */
export interface DocumentConverter {
  /** Whether it can be used now. */
  available(): boolean;
  /** Makes `input`, an Office file of a kind its extension names (one of
   *  OFFICE_TO_PDF_EXTENSIONS), into the PDF `out`. */
  toPdf(
    input: string,
    out: string,
    options?: DocumentConvertOptions,
  ): Promise<void>;
  /** Makes the PDF `input` into `out`, a file in `format`. */
  toOffice(
    input: string,
    out: string,
    format: PdfToOfficeFormat,
    options?: DocumentConvertOptions,
  ): Promise<void>;
  /**
   * Makes the PDF `input` into `out`, an archival PDF/A copy at `level`,
   * and says the level made, as the copy says it, when it does: an "a"
   * level needs a tagged PDF, and without one the "b" level is made.
   */
  toPdfa(
    input: string,
    out: string,
    level: PdfaLevel,
    options?: DocumentConvertOptions,
  ): Promise<{ level: PdfaLevel | null }>;
}

/** office-convert's exit statuses, as it documents them. */
const EXIT = {
  done: 0,
  unreadable: 1,
  usage: 2,
  tooLong: 3,
  cantStart: 4,
  stopped: 5,
} as const;

/** How long a conversion may take: office-convert stops Java itself after
 *  five minutes and kills it 30 s later, so this is only for a program
 *  that doesn't end even then. */
const CONVERT_TIMEOUT_MS = 6 * 60_000;

type Command = 'to-pdf' | 'from-pdf' | 'to-pdfa';

const WORDS = {
  unreadable: {
    'to-pdf':
      'This file couldn’t be made into a PDF. It may be damaged, empty or protected by a password.',
    'from-pdf':
      'This PDF couldn’t be converted. It may be damaged, empty or protected by a password.',
    'to-pdfa':
      'This PDF couldn’t be made into a PDF/A copy. It may be damaged, empty or protected by a password.',
  } satisfies Record<Command, string>,
  unsupported: 'This kind of file can’t be made into a PDF.',
  path: 'Can’t read that file.',
  tooLong: 'The Office document converter took too long, so it was stopped.',
  cantStart:
    'The Office document converter couldn’t start. Install the Documents toolkit again in Settings › Toolkits.',
  failed: 'The Office document converter couldn’t convert this file.',
  noOutput: 'The Office document converter made no usable file.',
  notSaved: 'The converted file couldn’t be saved in this folder.',
  exists: 'A file of that name is there already.',
  notReady: 'The Office document converter isn’t ready yet.',
  cancelled: 'Cancelled.',
};

const cancelled = () => new DocumentConvertError('cancelled', WORDS.cancelled);

/**
 * Takes turns: one holder at a time, the rest waiting in the order they
 * asked. A wait that is aborted leaves the line at once.
 */
export class Turns {
  private busy = false;
  private readonly waiting: (() => void)[] = [];

  /** Waits for the turn, and gives what ends it. */
  take(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(cancelled());
    return new Promise((resolve, reject) => {
      let ended = false;
      const end = () => {
        if (ended) return;
        ended = true;
        const next = this.waiting.shift();
        if (next) next();
        else this.busy = false;
      };
      const start = () => {
        signal?.removeEventListener('abort', leave);
        this.busy = true;
        resolve(end);
      };
      const leave = () => {
        const at = this.waiting.indexOf(start);
        if (at !== -1) this.waiting.splice(at, 1);
        reject(cancelled());
      };
      if (!this.busy) {
        start();
        return;
      }
      this.waiting.push(start);
      signal?.addEventListener('abort', leave, { once: true });
    });
  }
}

/** The core's one line for conversions, whichever converter runs them:
 *  this one, or the document converter (./pandoc.ts). */
export const sharedTurns = new Turns();

/** A path the program may be given: absolute and plain, so it can never
 *  be read as an option or reach somewhere other than it says. */
function checkPath(file: string) {
  if (
    typeof file !== 'string' ||
    !path.isAbsolute(file) ||
    path.normalize(file) !== file ||
    file.includes('\0')
  ) {
    throw new DocumentConvertError('failed', WORDS.path);
  }
}

/** The first bytes of `file`, if it is a plain file with something in it.
 *  Opened without waiting, so a pipe named like a document is never
 *  waited on; with `noFollow`, a link isn't followed. */
async function startOf(
  file: string,
  { noFollow = false } = {},
): Promise<Buffer | null> {
  let handle;
  try {
    handle = await open(
      file,
      constants.O_RDONLY |
        constants.O_NONBLOCK |
        (noFollow ? constants.O_NOFOLLOW : 0),
    );
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size === 0) return null;
    const start = Buffer.alloc(1024);
    const { bytesRead } = await handle.read(start, 0, start.length, 0);
    return start.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

/** The bytes each kind of output starts with: a PDF's header (which
 *  readers find within its first kilobyte), a zip's for the Office and
 *  OpenDocument formats, and RTF's own. */
function looksLike(start: Buffer, extension: string): boolean {
  if (extension === 'pdf') return start.includes('%PDF-', 0, 'latin1');
  if (extension === 'rtf') return start.toString('latin1').startsWith('{\\rtf');
  return start.toString('latin1').startsWith('PK\x03\x04');
}

/** The PDF/A level a PDF says it is, in its metadata, or null. Read in
 *  pieces, so a large PDF is never held whole. */
export async function pdfaLevelOf(file: string): Promise<PdfaLevel | null> {
  let part: string | null = null;
  let conformance: string | null = null;
  let carry = '';
  let handle;
  try {
    handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    if (!(await handle.stat()).isFile()) return null;
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      const text = carry + (chunk as Buffer).toString('latin1');
      part ??= /pdfaid:part(?:>|\s*=\s*["'])(\d)/.exec(text)?.[1] ?? null;
      conformance ??=
        /pdfaid:conformance(?:>|\s*=\s*["'])([ABU])/i.exec(text)?.[1] ?? null;
      if (part && conformance) break;
      carry = text.slice(-64);
    }
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
  const level = `${part ?? ''}${(conformance ?? '').toLowerCase()}`;
  return part && isPdfaLevel(level) ? level : null;
}

export type ToolkitDocumentConverterDeps = {
  /** office-convert's path; null (or a ToolkitMissingError thrown) while
   *  the Documents toolkit isn't installed. Looked up for each run, so an
   *  install or removal applies at once. */
  program: () => string | null;
  /** Runs a program; tests give a fake. */
  run?: typeof runProgram;
  /** How long one conversion may take, in ms. */
  timeoutMs?: number;
  /** Whose turn it is; the core's one line unless tests give their own. */
  turns?: Turns;
};

/** The Documents toolkit's converter, run through office-convert. */
export class ToolkitDocumentConverter implements DocumentConverter {
  private readonly run: typeof runProgram;
  private readonly turns: Turns;

  constructor(private readonly deps: ToolkitDocumentConverterDeps) {
    this.run = deps.run ?? runProgram;
    this.turns = deps.turns ?? sharedTurns;
  }

  available(): boolean {
    try {
      return this.deps.program() !== null;
    } catch {
      return false;
    }
  }

  async toPdf(
    input: string,
    out: string,
    options: DocumentConvertOptions = {},
  ): Promise<void> {
    checkPath(input);
    const from = path.extname(input).slice(1).toLowerCase();
    if (!isOfficeToPdfExtension(from)) {
      throw new DocumentConvertError('unsupported', WORDS.unsupported);
    }
    await this.convert(
      { command: 'to-pdf', input, out, from, to: 'pdf' },
      options.signal,
    );
  }

  async toOffice(
    input: string,
    out: string,
    format: PdfToOfficeFormat,
    options: DocumentConvertOptions = {},
  ): Promise<void> {
    if (!isPdfToOfficeFormat(format)) {
      throw new DocumentConvertError('failed', WORDS.failed);
    }
    await this.convert(
      { command: 'from-pdf', input, out, from: 'pdf', to: format },
      options.signal,
    );
  }

  async toPdfa(
    input: string,
    out: string,
    level: PdfaLevel,
    options: DocumentConvertOptions = {},
  ): Promise<{ level: PdfaLevel | null }> {
    if (!isPdfaLevel(level)) {
      throw new DocumentConvertError('failed', WORDS.failed);
    }
    await this.convert(
      { command: 'to-pdfa', level, input, out, from: 'pdf', to: 'pdf' },
      options.signal,
    );
    return { level: await pdfaLevelOf(out) };
  }

  /**
   * Runs one conversion, in its turn, in a folder of its own beside
   * `job.out`, and links the checked output there. Throws in words.
   */
  private async convert(
    job: {
      command: Command;
      level?: PdfaLevel;
      input: string;
      out: string;
      /** The extension that tells the converter the input's kind. */
      from: string;
      /** The extension of the kind made. */
      to: string;
    },
    signal: AbortSignal | undefined,
  ): Promise<void> {
    checkPath(job.input);
    checkPath(job.out);
    const program = this.deps.program();
    if (!program) throw new ToolkitMissingError('documents');
    if (signal?.aborted) throw cancelled();
    if (!(await startOf(job.input))) {
      throw new DocumentConvertError(
        'unreadable',
        WORDS.unreadable[job.command],
      );
    }
    const done = await this.turns.take(signal);
    let work: string | null = null;
    try {
      work = await mkdtemp(
        path.join(path.dirname(job.out), '.document-convert-'),
      );
      const input = path.join(work, `input.${job.from}`);
      const made = path.join(work, `output.${job.to}`);
      // Linked where the disk can; a drive without links (exFAT) gets a
      // copy, which goes with the folder.
      await symlink(job.input, input).catch(() =>
        copyFile(job.input, input, constants.COPYFILE_EXCL),
      );
      const result = await this.run(
        program,
        [
          job.command,
          ...(job.command === 'to-pdfa' && job.level ? [job.level] : []),
          input,
          made,
        ],
        {
          signal,
          timeoutMs: this.deps.timeoutMs ?? CONVERT_TIMEOUT_MS,
          cwd: work,
          // It passes this on to Java, and tidies up after it.
          stopSignal: 'SIGTERM',
        },
      ).catch(() => null);
      if (signal?.aborted) throw cancelled();
      if (!result) throw new DocumentConvertError('failed', WORDS.cantStart);
      judge(result, job.command);
      const start = await startOf(made, { noFollow: true });
      if (!start || !looksLike(start, job.to)) {
        throw new DocumentConvertError('failed', WORDS.noOutput);
      }
      // A link, not a move, so it never replaces a file that is there; a
      // copy, as carefully, on a drive without links.
      const placed = await link(made, job.out).then(
        () => null,
        (error: NodeJS.ErrnoException) =>
          error.code === 'EEXIST'
            ? error
            : copyFile(made, job.out, constants.COPYFILE_EXCL).then(
                () => null,
                (copyError: NodeJS.ErrnoException) => copyError,
              ),
      );
      if (placed) {
        throw new DocumentConvertError(
          'failed',
          placed.code === 'EEXIST' ? WORDS.exists : WORDS.notSaved,
        );
      }
    } catch (error) {
      // Anything else (a folder it can't write in, a disk that's full) is
      // said plainly too: a file system's own words name paths.
      if (error instanceof DocumentConvertError) throw error;
      throw new DocumentConvertError('failed', WORDS.notSaved);
    } finally {
      if (work)
        await rm(work, { recursive: true, force: true }).catch(() => {});
      done();
    }
  }
}

/** Throws, in words, unless `result` is a conversion that went well. */
function judge(result: RunResult, command: Command) {
  const detail = result.timedOut
    ? 'office-convert ran past its time limit'
    : result.code === null
      ? 'office-convert was ended by a signal'
      : `office-convert ended with ${result.code}`;
  if (result.timedOut || result.code === EXIT.tooLong) {
    throw new DocumentConvertError('too-long', WORDS.tooLong, detail);
  }
  switch (result.code) {
    case EXIT.done:
      return;
    case EXIT.unreadable:
      throw new DocumentConvertError(
        'unreadable',
        WORDS.unreadable[command],
        detail,
      );
    case EXIT.cantStart:
      throw new DocumentConvertError('failed', WORDS.cantStart, detail);
    default:
      // Its arguments refused (they are this file's own, so a fault
      // here), stopped by someone else, or ended by a signal.
      throw new DocumentConvertError('failed', WORDS.failed, detail);
  }
}

let current: DocumentConverter | null = null;

/** Sets the converter tools use, once compose.ts has made it (tests: a
 *  fake). */
export function setDocumentConverter(next: DocumentConverter | null) {
  current = next;
}

const notReady = () =>
  Promise.reject(new DocumentConvertError('failed', WORDS.notReady));

/** Whether documents can be converted now: the converter is installed. */
export const documentConverterAvailable = () => current?.available() ?? false;

/** Makes the Office file `input` into the PDF `out` (see
 *  DocumentConverter.toPdf). */
export const officeToPdf = (
  input: string,
  out: string,
  options?: DocumentConvertOptions,
): Promise<void> => (current ? current.toPdf(input, out, options) : notReady());

/** Makes the PDF `input` into `out`, in `format` (see
 *  DocumentConverter.toOffice). */
export const pdfToOffice = (
  input: string,
  out: string,
  format: PdfToOfficeFormat,
  options?: DocumentConvertOptions,
): Promise<void> =>
  current ? current.toOffice(input, out, format, options) : notReady();

/** Makes the PDF `input` into `out`, a PDF/A copy at `level` (see
 *  DocumentConverter.toPdfa). */
export const pdfToPdfa = (
  input: string,
  out: string,
  level: PdfaLevel,
  options?: DocumentConvertOptions,
): Promise<{ level: PdfaLevel | null }> =>
  current ? current.toPdfa(input, out, level, options) : notReady();
