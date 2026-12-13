// SPDX-License-Identifier: GPL-3.0-or-later
// A backdrop drawn under a picture, at its full size, as
// shared/images/backdrop.ts lays it out: the fill, the shadow of the
// picture's own shape (so a cut-out casts the shadow of what is in it, not
// of a box), then the picture with its corners rounded. What is
// transparent in the picture shows the backdrop, so the whole is opaque.
//
// Run in the image worker, for Mark Up Image and Add Backdrop. No Electron
// import, so tests call it under plain Node.
import sharp from 'sharp';

import {
  type Backdrop,
  type BackdropLayout,
  TOO_LARGE,
  backdropLayout,
  cornersSvg,
  fillSvg,
} from '../../shared/images/backdrop';
import { ImageError, maxPixels } from './plan';

/** A picture held as its pixels: red, green, blue and alpha, a byte each. */
export type Canvas = { data: Buffer; width: number; height: number };

const RAW = (canvas: Canvas) => ({
  raw: { width: canvas.width, height: canvas.height, channels: 4 as const },
  limitInputPixels: maxPixels,
});

const cancelled = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new ImageError('Cancelled');
};

/** The picture with its corners cut round: what is outside them made
 *  wholly transparent. */
async function rounded(picture: Canvas, radius: number): Promise<Buffer> {
  if (radius <= 0) return picture.data;
  return sharp(picture.data, RAW(picture))
    .composite([
      {
        input: Buffer.from(cornersSvg(picture.width, picture.height, radius)),
        blend: 'dest-in',
        density: 72,
      },
    ])
    .raw()
    .toBuffer();
}

/**
 * The shadow of `picture`'s shape, blurred, and where it goes on the whole:
 * only the part of it that lands there, as a shadow past the edge isn't
 * seen.
 */
async function shadowLayer(
  picture: Canvas,
  layout: BackdropLayout,
): Promise<{
  input: Buffer;
  left: number;
  top: number;
  raw: { width: number; height: number; channels: 4 };
} | null> {
  const { shadow } = layout;
  if (!shadow) return null;
  // Black, as see-through as the picture is, and fainter by `opacity`.
  const shape = Buffer.alloc(picture.data.length);
  for (let i = 3; i < shape.length; i += 4) {
    shape[i] = Math.round(picture.data[i] * shadow.opacity);
  }
  // Room for the blur to spread into: three sigmas hold all of it that
  // shows.
  const spread = Math.ceil(shadow.blur * 3);
  const blurred = await sharp(shape, RAW(picture))
    .extend({
      top: spread,
      bottom: spread,
      left: spread,
      right: spread,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .blur(shadow.blur)
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = blurred.info;
  const atLeft = layout.left - spread;
  const atTop = layout.top - spread + shadow.down;
  // The part of the shadow on the whole.
  const left = Math.max(0, atLeft);
  const top = Math.max(0, atTop);
  const right = Math.min(layout.width, atLeft + width);
  const bottom = Math.min(layout.height, atTop + height);
  if (right <= left || bottom <= top) return null;
  const part = { width: right - left, height: bottom - top };
  const input = await sharp(blurred.data, {
    raw: { width, height, channels: 4 },
    limitInputPixels: maxPixels,
  })
    .extract({
      left: left - atLeft,
      top: top - atTop,
      width: part.width,
      height: part.height,
    })
    .raw()
    .toBuffer();
  return { input, left, top, raw: { ...part, channels: 4 } };
}

/**
 * `picture` on `backdrop`, as a new canvas the size the backdrop's shape
 * makes it. Throws TOO_LARGE, in words, when that would be more than the
 * image worker takes.
 */
export async function withBackdrop(
  picture: Canvas,
  backdrop: Backdrop,
  signal?: AbortSignal,
): Promise<Canvas> {
  const layout = backdropLayout(picture.width, picture.height, backdrop);
  if (!layout) throw new ImageError(TOO_LARGE);
  const { width, height } = layout;
  const shape = await rounded(picture, layout.radius);
  cancelled(signal);
  const shadow = await shadowLayer({ ...picture, data: shape }, layout);
  cancelled(signal);
  const fill = await sharp(Buffer.from(fillSvg(width, height, backdrop.fill)), {
    density: 72,
    limitInputPixels: maxPixels,
  })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  // An SVG is drawn at the size it says; anything else is a fault here.
  if (fill.info.width !== width || fill.info.height !== height) {
    throw new ImageError(TOO_LARGE);
  }
  const data = await sharp(fill.data, RAW({ data: fill.data, width, height }))
    .composite([
      ...(shadow ? [shadow] : []),
      {
        input: shape,
        raw: { width: picture.width, height: picture.height, channels: 4 },
        left: layout.left,
        top: layout.top,
      },
    ])
    .raw()
    .toBuffer();
  cancelled(signal);
  return { data, width, height };
}
