// Draws pages of a PDF as pictures for text recognition to read: each page
// as it is seen (its crop box, turned and scaled by its own unit), on white,
// with its annotations and form fields, as a person would see it, saved as
// a PNG so the letters keep their edges. The resolution is the one
// `textScale` gives: 300 dots an inch, or less for a scan of a lower
// resolution or a very large page.
//
// The pictures go in the job's own folder and nowhere else; main reads them
// and deletes them. A page that can't be drawn is left out, and main says
// so: the other pages are still read, so a job that draws none still ends
// well, with no pictures.
//
// No Electron import, so tests load it under plain Node.
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type PagePicture,
  textPictureName,
  textScale,
} from '../../../shared/pdf/forText';
import { CANCELLED, type PdfJobResult } from '../messages';
import { type JobWork, WorkFailure } from './context';
import { type Engine, type EngineDocument, loadEngine } from './engine';
import { CHANGED, openSource } from './source';
import { isOutOfMemory, stopIfCancelled } from './write';

type PdfDocument = NonNullable<ReturnType<EngineDocument['asPDF']>>;
type Pixmap = InstanceType<Engine['Pixmap']>;
type Page = ReturnType<EngineDocument['loadPage']>;

/** Said when drawing a page needs more memory than there is. */
export const OUT_OF_MEMORY =
  'There wasn’t enough memory to draw these pages to be read.';

/** Said when the disk fills up while pages are drawn. */
export const DISK_FULL = 'There isn’t enough free space to read these pages.';

/** Whether `error` should end the whole job rather than leave out a page:
 *  out of memory, or cancelled. */
function endsJob(error: unknown): boolean {
  return (
    isOutOfMemory(error) ||
    (error instanceof Error && error.message === CANCELLED)
  );
}

/** The pictures on `page`, with where each is and its size in pixels, so
 *  a scan is drawn no finer than its pictures need. None if they can't be
 *  read: the page is then drawn as any other, by its size alone. */
function picturesOn(page: Page): PagePicture[] {
  const [x0, y0] = page.getBounds();
  const pictures: PagePicture[] = [];
  let text;
  try {
    text = page.toStructuredText('preserve-images');
  } catch (error) {
    if (endsJob(error)) throw error;
    return [];
  }
  try {
    text.walk({
      onImageBlock: (bbox, _transform, image) => {
        try {
          pictures.push({
            box: [
              bbox[0] - x0,
              bbox[1] - y0,
              bbox[2] - bbox[0],
              bbox[3] - bbox[1],
            ],
            width: image.getWidth(),
            height: image.getHeight(),
          });
        } finally {
          image.destroy();
        }
      },
    });
  } catch (error) {
    if (endsJob(error)) throw error;
    return [];
  } finally {
    text.destroy();
  }
  return pictures;
}

/**
 * Draws page `index` of `pdf` for recognition, as a PNG's bytes; null if
 * it can't be loaded or drawn.
 */
function drawForText(
  engine: Engine,
  pdf: PdfDocument,
  index: number,
): Uint8Array | null {
  let page;
  try {
    page = pdf.loadPage(index);
  } catch (error) {
    if (endsJob(error)) throw error;
    return null;
  }
  let pixmap: Pixmap | null = null;
  try {
    const [x0, y0, x1, y1] = page.getBounds();
    const scale = textScale(x1 - x0, y1 - y0, picturesOn(page));
    if (scale === null) return null;
    // Without transparency the engine starts from white, so a page that
    // paints no background of its own is white, as on paper. Annotations
    // and form fields are drawn, as their words are part of what is seen.
    pixmap = page.toPixmap(
      engine.Matrix.scale(scale, scale),
      engine.ColorSpace.DeviceRGB,
      false,
      true,
    );
    if (pixmap.getWidth() < 1 || pixmap.getHeight() < 1) return null;
    const bytes = pixmap.asPNG();
    // A copy that owns its memory: the engine's may be reused or freed.
    return bytes.length > 0 ? new Uint8Array(bytes) : null;
  } catch (error) {
    if (endsJob(error)) throw error;
    return null;
  } finally {
    pixmap?.destroy();
    page.destroy();
  }
}

export const runRenderForText: JobWork<'render-for-text'> = async (
  job,
  { dir, secrets, signal, progress },
): Promise<PdfJobResult> => {
  stopIfCancelled(signal);
  const engine = await loadEngine();
  const pdf = await openSource(job.input, secrets.open?.[0] ?? '');
  const made: string[] = [];
  try {
    const count = pdf.countPages();
    // A page the file doesn't have means it isn't the file that was read.
    if (job.pages.some((page) => page >= count)) {
      throw new WorkFailure(CHANGED);
    }
    const pages = [...job.pages].sort((a, b) => a - b);
    for (const [done, page] of pages.entries()) {
      stopIfCancelled(signal);
      const bytes = drawForText(engine, pdf, page);
      if (bytes) {
        const target = path.join(dir, textPictureName(page));
        try {
          await writeFile(target, bytes, { flag: 'wx' });
        } catch (error) {
          // Said in the app's own words: the system's would name the
          // folder.
          if ((error as NodeJS.ErrnoException).code === 'ENOSPC') {
            throw new WorkFailure(DISK_FULL);
          }
          throw error;
        }
        made.push(target);
      }
      progress(((done + 1) / pages.length) * 100);
    }
    stopIfCancelled(signal);
    return { files: made };
  } catch (error) {
    // A job that fails leaves nothing behind in its folder.
    await Promise.all(made.map((file) => rm(file, { force: true }))).catch(
      () => {
        // Anything left is in the job's own folder, which main deletes.
      },
    );
    throw isOutOfMemory(error) ? new WorkFailure(OUT_OF_MEMORY) : error;
  } finally {
    pdf.destroy();
  }
};
