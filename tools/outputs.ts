// Turns a page's references to earlier outputs ("job X's second file") into
// paths, from the main process's own records. The page never names a path,
// so a step in a chain can only work on files a tool or download wrote.
//
// No Electron import, so it can be driven by plain Node in tests.
import { constants } from 'node:fs';
import { lstat, open, stat } from 'node:fs/promises';

import { onConnection, type OwnerKey } from '../../shared/core/owner';
import {
  MAX_TEXT_BYTES,
  type OutputText,
  decodeText,
  textKindOf,
} from '../../shared/textResult';
import type { Job } from '../../shared/types';
import { type DocumentText, readDocument } from '../text/read';
import type { OutputRef } from '../../shared/tools';

export type OutputSources = {
  /** Full paths of a finished tool job's outputs (ToolQueue.outputsOf). */
  toolOutputs: (jobId: string) => string[];
  /** A download job (DownloadManager.get). */
  download: (jobId: string) => Job | undefined;
};

const gone = () => new Error('That file is no longer available.');

/** The most outputs one run makes. */
const MOST_OUTPUTS = 100_000;

/**
 * Which of a run's outputs a page means: the first when it names none,
 * else a whole number from 0. Anything else a page sends (a fraction, a
 * string, a number past any run's outputs) is refused, never taken as the
 * first, so a forged index names no file.
 */
export function checkOutputIndex(value: unknown): number {
  if (value === undefined) return 0;
  if (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value < MOST_OUTPUTS
  ) {
    // Adding zero makes -0 plain 0.
    return value + 0;
  }
  throw new Error('Invalid request');
}

/** Checks a page's references, untrusted, and resolves them to paths. */
export function resolveOutputs(raw: unknown, sources: OutputSources): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > 1000) {
    throw new Error('Invalid request');
  }
  return raw.map((value: unknown) => {
    const ref = (value ?? {}) as Partial<OutputRef>;
    if (
      (ref.source !== 'tool' && ref.source !== 'download') ||
      typeof ref.jobId !== 'string' ||
      !/^[0-9a-f-]{36}$/i.test(ref.jobId) ||
      !Number.isInteger(ref.index) ||
      (ref.index as number) < 0
    ) {
      throw new Error('Invalid request');
    }
    if (ref.source === 'tool') {
      const output = sources.toolOutputs(ref.jobId)[ref.index as number];
      if (!output) throw gone();
      return output;
    }
    const job = sources.download(ref.jobId);
    if (job?.status !== 'completed' || !job.outputPath || ref.index !== 0) {
      throw gone();
    }
    return job.outputPath;
  });
}

/**
 * Which page ran each run, so a run's text reaches only the page that ran
 * it: a page never gets text from a file it didn't run a tool on. A run from
 * before the app started, or whose page has gone (the window was closed
 * and opened again), belongs to no page, and the main window's page may
 * read it, as History shows it there.
 */
export class RunOwners {
  private owners = new Map<string, OwnerKey>();

  /** Notes that the page `owner` started the runs `ids`. */
  claim(ids: readonly string[], owner: OwnerKey) {
    for (const id of ids) this.owners.set(id, owner);
  }

  /** Forgets a run that was taken off the list. */
  forget(id: string) {
    this.owners.delete(id);
  }

  /** Forgets which runs pages on `connection` started: it closed, so they
   *  belong to no page now, as a run whose window closed does. */
  forgetConnection(connection: string) {
    for (const [id, owner] of this.owners) {
      if (onConnection(owner, connection)) this.owners.delete(id);
    }
  }

  /** Whether the page `reader` may read the run `id`'s text: one it ran,
   *  or one whose page is no longer open (`open` says which are). */
  mayRead(id: string, reader: OwnerKey, open: (owner: OwnerKey) => boolean) {
    const owner = this.owners.get(id);
    return owner === undefined || owner === reader || !open(owner);
  }
}

/**
 * A run's text output, for its card: only a .txt, .md, .srt or .vtt file,
 * of at most MAX_TEXT_BYTES, that is text. The file is opened without
 * following a link, then measured and read through what was opened, so a
 * link put in its place is never followed, and a file that grows while it
 * is read is refused rather than read past what was measured.
 */
export async function readOutputText(file: string): Promise<OutputText> {
  const kind = textKindOf(file);
  if (!kind) throw new Error('This result isn’t text.');
  let handle;
  try {
    // Without blocking, so a pipe of that name can't hold the read open.
    handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch {
    throw new Error('That result is no longer there.');
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('This result isn’t text.');
    if (info.size > MAX_TEXT_BYTES) throw tooLarge();
    // One byte past its size, to tell a file that grew since.
    const bytes = new Uint8Array(info.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        length,
        bytes.length - length,
        length,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > info.size) {
      throw new Error('This result changed while it was read. Try again.');
    }
    const text = decodeText(bytes.subarray(0, length));
    if (text === null) throw new Error('This result isn’t text.');
    return { kind, text };
  } finally {
    await handle.close();
  }
}

const tooLarge = () =>
  new Error('This text is too long to show here. Open it to read it.');

/**
 * The text a run's output was made from, for its card beside it (a
 * translation's original): its input read again as the tool read it, any
 * kind of document. Only while it is the file the run read: not a link put
 * in its place, and not changed since `made` (the output) was written, as
 * then it isn't what was translated, and the page never gets the text of a
 * file it didn't run a tool on. Refused past MAX_TEXT_BYTES, as an output
 * is, rather than shown in part.
 */
export async function readOriginalText(
  file: string,
  made: string,
  read: (file: string) => Promise<DocumentText> = readDocument,
): Promise<OutputText> {
  const changed = () =>
    new Error('The original has changed since it was translated.');
  const stamp = async () => {
    const info = await lstat(file).catch(() => null);
    if (!info?.isFile()) throw changed();
    return info;
  };
  const before = await stamp();
  const output = await stat(made).catch(() => null);
  if (!output || before.mtimeMs > output.mtimeMs) throw changed();
  const { kind, text } = await read(file);
  // The same file, as it was, once it has been read.
  const after = await stamp();
  if (
    after.dev !== before.dev ||
    after.ino !== before.ino ||
    after.size !== before.size ||
    after.mtimeMs !== before.mtimeMs
  ) {
    throw changed();
  }
  if (new TextEncoder().encode(text).length > MAX_TEXT_BYTES) throw tooLarge();
  return { kind, text };
}
