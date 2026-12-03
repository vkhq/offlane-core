// Looks at how a PDF would come out made smaller, without making a file:
// what each preset would likely save, and one page drawn as it is and as a
// preset would make it, so a person can see both before choosing.
//
// The page is compared on its own: it is taken out of the PDF in memory,
// made smaller as a whole PDF is, and drawn again. A picture is judged by
// where that page shows it, so one shown bigger on another page may come
// out a little better in the real file than here, never worse.
//
// Both pictures are PNG, drawn the same way at the same width, so the only
// difference between them is what making the file smaller did.
//
// No Electron import, so tests load it under plain Node.
import type { CompressPreset } from '../../../shared/pdf/jobs';
import { CANCELLED, PAGE_NOT_DRAWN, type PdfJobResult } from '../messages';
import {
  compressOnce,
  estimateCompress,
  openSource,
  readSource,
} from './compress';
import { type JobWork, WorkFailure } from './context';
import { type Engine, type EngineDocument, loadEngine } from './engine';
import { pictureShape } from './render';
import { SAVE_OPTIONS, isOutOfMemory, tooBigInstead } from './write';

type PdfDocument = NonNullable<ReturnType<EngineDocument['asPDF']>>;

/** Said of a page the PDF doesn't have, as after it changed on disk. */
export const NO_SUCH_PAGE =
  'This page isn’t in the PDF any more. Open it again.';

function stopIfAborted(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw new WorkFailure(CANCELLED);
}

/** Page `index` of `document` drawn `width` pixels wide, on white, as PNG. */
export function drawPng(
  engine: Engine,
  document: EngineDocument | PdfDocument,
  index: number,
  width: number,
): Uint8Array {
  const page = document.loadPage(index);
  let pixmap: ReturnType<typeof page.toPixmap> | null = null;
  try {
    const [x0, y0, x1, y1] = page.getBounds();
    const shape = pictureShape(x1 - x0, y1 - y0, width);
    if (!shape) throw new WorkFailure(PAGE_NOT_DRAWN);
    pixmap = page.toPixmap(
      engine.Matrix.scale(shape.scale, shape.scale),
      engine.ColorSpace.DeviceRGB,
      false,
      true,
    );
    // A copy that owns its memory: the engine's may be reused or freed.
    return new Uint8Array(pixmap.asPNG());
  } catch (error) {
    if (error instanceof WorkFailure || isOutOfMemory(error)) throw error;
    throw new WorkFailure(PAGE_NOT_DRAWN);
  } finally {
    pixmap?.destroy();
    page.destroy();
  }
}

/**
 * Page `index` of the PDF in `source` drawn `width` pixels wide as it is,
 * and as `preset` would make it.
 */
export async function comparePage(
  source: Uint8Array,
  password: string,
  index: number,
  preset: CompressPreset,
  width: number,
  signal?: AbortSignal,
): Promise<{ before: Uint8Array; after: Uint8Array }> {
  const engine = await loadEngine();
  const pdf = await openSource(source, password);
  let before: Uint8Array;
  let alone: Uint8Array;
  try {
    if (index >= pdf.countPages()) throw new WorkFailure(NO_SUCH_PAGE);
    before = drawPng(engine, pdf, index, width);
    stopIfAborted(signal);
    // The page on its own, unlocked, in memory only: what nothing uses any
    // more is left out as it is saved, so only its own pictures are left.
    pdf.rearrangePages([index]);
    const buffer = pdf.saveToBuffer({ ...SAVE_OPTIONS, encrypt: 'none' });
    try {
      alone = buffer.asUint8Array().slice();
    } finally {
      buffer.destroy();
    }
  } finally {
    pdf.destroy();
  }
  stopIfAborted(signal);
  const made = await compressOnce(alone, '', preset, signal);
  stopIfAborted(signal);
  const smaller = await openSource(made.bytes, '');
  try {
    return { before, after: drawPng(engine, smaller, 0, width) };
  } finally {
    smaller.destroy();
  }
}

export const runCompressEstimate: JobWork<'compress-estimate'> = async (
  job,
  { secrets, signal, progress },
): Promise<PdfJobResult> => {
  try {
    const source = await readSource(job.input);
    stopIfAborted(signal);
    const { weight, sizes } = await estimateCompress(
      source,
      secrets.open?.[0] ?? '',
      job.presets,
      signal,
    );
    progress(100);
    return { files: [], look: { kind: 'estimate', weight, sizes } };
  } catch (error) {
    throw tooBigInstead(error);
  }
};

export const runCompressCompare: JobWork<'compress-compare'> = async (
  job,
  { secrets, signal, progress },
): Promise<PdfJobResult> => {
  try {
    const source = await readSource(job.input);
    stopIfAborted(signal);
    const { before, after } = await comparePage(
      source,
      secrets.open?.[0] ?? '',
      job.page,
      job.preset,
      job.width,
      signal,
    );
    progress(100);
    return { files: [], look: { kind: 'compare', before, after } };
  } catch (error) {
    throw tooBigInstead(error);
  }
};
