// Draws a page as a picture, at one of the fixed widths, for a screen to
// show. The page is drawn as it is seen (its crop box, turned and scaled by
// its own unit), on white, with its annotations and form fields, as a
// person would see it in any PDF app.
//
// Small pictures are JPEG, which is quick to make and small. Wide ones of a
// page that is mostly text or drawing are PNG, so letters stay crisp when
// someone looks closely; a page that is mostly a photograph or a scan stays
// JPEG, as a PNG of it would be several times the size.
//
// A page of a hostile file can be any shape: a picture is never made bigger
// than `MAX_PICTURE_PIXELS`, so a page a mile long is drawn smaller rather
// than filling the reader's memory.
//
// No Electron import, so tests load it under plain Node.
import {
  CANCELLED,
  PAGE_NOT_DRAWN,
  type PagePicture,
  type PictureWidth,
} from '../messages';
import { type AskWork, WorkFailure } from './context';
import { type Engine, type EngineDocument, loadEngine } from './engine';
import { heldDocument } from './open';

/** Up to this width, every picture is JPEG. */
export const SMALL_PICTURE = 640;
/** JPEG quality for small pictures, and for wide ones of photographs. */
export const SMALL_QUALITY = 80;
export const LARGE_QUALITY = 90;
/** The share of a page that pictures must cover for it to be drawn as a
 *  photograph rather than as text. */
export const PICTURE_SHARE = 0.5;
/** The most pixels a picture may have, and the longest side: about two
 *  pages of the widest kind. */
export const MAX_PICTURE_PIXELS = 2_400 * 2_400 * 2;
export const MAX_PICTURE_SIDE = 16_384;

/** How a picture is to be drawn: its size in pixels and how it is saved. */
export interface PictureShape {
  /** What one point of the page becomes, in pixels. */
  scale: number;
  width: number;
  height: number;
}

/**
 * The size to draw a page `pageWidth` by `pageHeight` points at, to be
 * `width` pixels wide: that wide, unless the picture would then be too big,
 * when it is drawn smaller, keeping its shape. Never less than a pixel a
 * side. Null for a page with no size.
 */
export function pictureShape(
  pageWidth: number,
  pageHeight: number,
  width: number,
): PictureShape | null {
  if (
    !Number.isFinite(pageWidth) ||
    !Number.isFinite(pageHeight) ||
    pageWidth <= 0 ||
    pageHeight <= 0 ||
    !Number.isFinite(width) ||
    width < 1
  ) {
    return null;
  }
  let scale = width / pageWidth;
  const tallest = pageHeight * scale;
  if (tallest > MAX_PICTURE_SIDE) scale = MAX_PICTURE_SIDE / pageHeight;
  const pixels = pageWidth * scale * pageHeight * scale;
  if (pixels > MAX_PICTURE_PIXELS)
    scale *= Math.sqrt(MAX_PICTURE_PIXELS / pixels);
  return {
    scale,
    width: Math.max(1, Math.round(pageWidth * scale)),
    height: Math.max(1, Math.round(pageHeight * scale)),
  };
}

/** How a picture is saved. */
export type PictureFormat =
  | { type: 'image/jpeg'; quality: number }
  | { type: 'image/png' };

/**
 * How to save a picture `width` pixels wide of a page whose pictures cover
 * `pictureShare` of it (0 to 1). Only wide pictures of pages that are
 * mostly text are PNG.
 */
export function pictureFormat(
  width: number,
  pictureShare: number,
): PictureFormat {
  if (width <= SMALL_PICTURE)
    return { type: 'image/jpeg', quality: SMALL_QUALITY };
  return pictureShare < PICTURE_SHARE
    ? { type: 'image/png' }
    : { type: 'image/jpeg', quality: LARGE_QUALITY };
}

/** The share of a page of `pageArea` that pictures of `areas` cover, at
 *  most all of it: pictures may overlap or reach past its edge. */
export function shareOf(areas: readonly number[], pageArea: number): number {
  if (!(pageArea > 0)) return 0;
  let covered = 0;
  for (const area of areas)
    if (Number.isFinite(area) && area > 0) covered += area;
  return Math.min(1, covered / pageArea);
}

type Matrix = [number, number, number, number, number, number];
type DisplayList = InstanceType<Engine['DisplayList']>;
type Pixmap = InstanceType<Engine['Pixmap']>;

/** How much of the page the pictures drawn by `list` cover, in square
 *  points. A picture is drawn into a square of one point, so its area on
 *  the page is how much its matrix stretches that square. */
function pictureAreas(engine: Engine, list: DisplayList): number[] {
  const areas: number[] = [];
  const add = (matrix: Matrix) =>
    areas.push(Math.abs(matrix[0] * matrix[3] - matrix[1] * matrix[2]));
  const device = new engine.Device({
    fillImage: (_image, matrix) => add(matrix as Matrix),
    fillImageMask: (_image, matrix) => add(matrix as Matrix),
  });
  try {
    list.run(device, engine.Matrix.identity);
    device.close();
  } finally {
    device.destroy();
  }
  return areas;
}

/** Throws "Cancelled" once the picture is no longer wanted. */
function stopIfAborted(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw new WorkFailure(CANCELLED);
}

/**
 * Draws page `index` of `document` to be `width` pixels wide: a picture of
 * it, saved as `pictureFormat` says. A page that can't be loaded or drawn
 * fails with `PAGE_NOT_DRAWN`.
 */
export function drawPage(
  engine: Engine,
  document: EngineDocument,
  index: number,
  width: PictureWidth,
  signal?: AbortSignal,
): PagePicture {
  let count: number;
  try {
    count = document.countPages();
  } catch {
    throw new WorkFailure(PAGE_NOT_DRAWN);
  }
  if (!Number.isInteger(index) || index < 0 || index >= count)
    throw new WorkFailure(PAGE_NOT_DRAWN);

  // Each thing the engine makes is let go of here, in turn, as the
  // engine's memory is its own and is never collected by itself.
  let page;
  try {
    page = document.loadPage(index);
  } catch {
    throw new WorkFailure(PAGE_NOT_DRAWN);
  }
  let list: DisplayList | null = null;
  let pixmap: Pixmap | null = null;
  try {
    const [x0, y0, x1, y1] = page.getBounds();
    const shape = pictureShape(x1 - x0, y1 - y0, width);
    if (!shape) throw new WorkFailure(PAGE_NOT_DRAWN);
    // Drawn once into a list, which is then both measured and drawn, so
    // the page's contents are read only once.
    list = page.toDisplayList(true);
    stopIfAborted(signal);
    const format =
      width <= SMALL_PICTURE
        ? pictureFormat(width, 1)
        : pictureFormat(
            width,
            shareOf(pictureAreas(engine, list), (x1 - x0) * (y1 - y0)),
          );
    stopIfAborted(signal);
    // Without transparency the engine starts from white, so a page that
    // paints no background of its own is white, as on paper.
    pixmap = list.toPixmap(
      engine.Matrix.scale(shape.scale, shape.scale),
      engine.ColorSpace.DeviceRGB,
      false,
    );
    stopIfAborted(signal);
    // A page far longer than it is wide can come out less than a pixel
    // across, which is no picture at all.
    if (pixmap.getWidth() < 1 || pixmap.getHeight() < 1)
      throw new WorkFailure(PAGE_NOT_DRAWN);
    const bytes =
      format.type === 'image/png'
        ? pixmap.asPNG()
        : pixmap.asJPEG(format.quality, false);
    if (bytes.length === 0) throw new WorkFailure(PAGE_NOT_DRAWN);
    // A copy that owns its memory: the engine's may be reused or freed.
    return { type: format.type, width, bytes: new Uint8Array(bytes) };
  } catch (error) {
    if (error instanceof WorkFailure) throw error;
    throw new WorkFailure(PAGE_NOT_DRAWN);
  } finally {
    pixmap?.destroy();
    list?.destroy();
    page.destroy();
  }
}

export const answerPicture: AskWork<'picture'> = async (ask, { signal }) => {
  // The document first: one not open fails at once, and one that is
  // means the engine is already loaded.
  const document = await heldDocument(ask.doc);
  const engine = await loadEngine();
  stopIfAborted(signal);
  return drawPage(engine, document, ask.page, ask.width, signal);
};
