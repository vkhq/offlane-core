// Opens a job's input in the engine, read from disk a piece at a time as the
// engine needs it, so a large PDF never has to fit in the engine's memory
// whole beside what is being made from it. Every job that reads a person's
// PDF opens it here, and a file is only ever opened for reading.
//
// No Electron import, so tests load it under plain Node.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

import { MAX_PDF_BYTES } from '../../../shared/pdf/types';
import { WorkFailure } from './context';
import {
  type EngineDocument,
  type StreamSource,
  openPdfStream,
} from './engine';
import { TOO_BIG, isOutOfMemory } from './write';

type PdfDocument = NonNullable<ReturnType<EngineDocument['asPDF']>>;

/** Said when the file can't be read as a PDF. */
export const UNREADABLE =
  'Offlane couldn’t read this PDF. It may be damaged, or not a PDF.';
/** Said when the file is locked and the password given doesn't open it. */
export const LOCKED =
  'This PDF is locked, and the password didn’t open it. Unlock it, then try again.';
/** Said when the file isn't where it was. */
export const GONE = 'The PDF was moved or deleted. Choose it again.';
/** Said when the plan names a page the file doesn't have. */
export const CHANGED =
  'The PDF changed since it was opened. Open it again, then save.';

/** Words for a failure to open `input`. Only the kind of failure is looked
 *  at: the error's own words name the path, and with it the person's name. */
function openFailure(error: unknown): WorkFailure {
  if (error instanceof WorkFailure) return error;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') {
    return new WorkFailure(GONE);
  }
  return new WorkFailure(isOutOfMemory(error) ? TOO_BIG : UNREADABLE);
}

/**
 * The PDF at `input`, opened for reading through its descriptor and
 * unlocked with `password` if it needs one. The engine closes the file when
 * the document is destroyed, which the caller must do. Fails in words for
 * the person, never in the engine's or the system's own.
 */
export async function openSource(
  input: string,
  password: string,
): Promise<PdfDocument> {
  let fd: number;
  try {
    // Never through a link: main gives the real path, so a link found there
    // now is something put in the file's place.
    fd = openSync(input, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    throw openFailure(error);
  }
  let owned = true;
  const closeOnce = () => {
    if (!owned) return;
    owned = false;
    try {
      closeSync(fd);
    } catch {
      // Already closed.
    }
  };
  let document: EngineDocument;
  try {
    const facts = fstatSync(fd);
    if (!facts.isFile()) throw new WorkFailure(GONE);
    if (facts.size > MAX_PDF_BYTES) throw new WorkFailure(TOO_BIG);
    const { size } = facts;
    const source: StreamSource = {
      fileSize: () => size,
      read: (memory, offset, length, position) => {
        if (!owned || position >= size) return 0;
        return readSync(fd, memory, offset, length, position);
      },
      close: closeOnce,
    };
    // From here the engine closes the descriptor, through `source`.
    document = await openPdfStream(source);
  } catch (error) {
    closeOnce();
    throw openFailure(error);
  }
  const pdf = document.asPDF();
  if (!pdf) {
    document.destroy();
    throw new WorkFailure(UNREADABLE);
  }
  if (pdf.needsPassword() && pdf.authenticatePassword(password) === 0) {
    pdf.destroy();
    throw new WorkFailure(LOCKED);
  }
  return pdf;
}

/** Whether `pdf` carries tags for screen readers, which saving a new file
 *  from it doesn't keep. */
export function hasTags(pdf: PdfDocument): boolean {
  try {
    return !pdf.getTrailer().get('Root', 'StructTreeRoot').isNull();
  } catch {
    return false;
  }
}

/** Said when a PDF's tags for screen readers aren't in the new one. */
export const TAGS_LOST =
  'The tags that help screen readers weren’t kept in the new PDF.';
