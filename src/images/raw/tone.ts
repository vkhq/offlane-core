// SPDX-License-Identifier: GPL-3.0-or-later
// The tones of a LibRaw render matched to the camera's own picture. LibRaw
// renders a RAW file plainly: flatter and paler than the camera, or macOS,
// would show it. Most RAW files carry the camera's own JPEG, so the render
// is matched to that, photo by photo: one curve, applied alike to red,
// green and blue, then saturation as a factor around luma.
//
// The curve has KNOTS outputs, evenly spaced over the input from 0 to 1,
// linear between them, each from 0 to 1.1 (what goes over 1 is clipped).
// Fitted per photo, this came closer to the camera's own picture, across
// many cameras, than one fixed curve for all of them. It is fitted on
// small copies of both pictures, by coordinate descent from the curve that
// gives the render the preview's spread of tones (quantileCurve), to the
// least mean CIEDE2000 difference.
//
// The fit is quick because each step changes little: moving one knot
// changes only the samples with a channel between its neighbours, so only
// those are worked out again, from where each sample falls on the curve,
// found once; the target's Lab values are found once too, and the sRGB
// decoding is a table.
//
// Every step keeps the curve rising, by at least MIN_SLOPE and at most
// MAX_SLOPE times the identity's slope, so no tone is lost (banding) or
// swapped with another (inverted); a small cost on its bends keeps it
// smooth where the photo has no samples to say.
//
// A preview that is grey, or barely varies, or isn't the same picture
// (another aspect by far, another photo, turned) can't say how the render's
// colours should be: grey ones fit tones only, the others aren't used, and
// the render is stretched gently instead (stretchTone).
//
// Pure functions on typed arrays: no Electron, sharp or Node import.

/** How many knots the curve has, from input 0 to input 1. */
export const KNOTS = 12;
/** The highest a knot may go: a little over white, clipped after. */
const KNOT_MAX = 1.1;
/** Saturation's bounds. */
export const SATURATION_MIN = 0.6;
export const SATURATION_MAX = 1.8;
/** The least and most a segment of the curve may rise, against the
 *  identity's rise. */
export const MIN_SLOPE = 0.25;
export const MAX_SLOPE = 4;
/** How much a bend in the curve costs, against a mean ΔE of one. */
const SMOOTHNESS = 5;
/** The steps of the descent, each tried for ROUNDS rounds. */
const STEPS = [0.08, 0.04, 0.02, 0.01];
const ROUNDS = 3;
/** Every SAMPLE_EVERY-th pixel is compared. */
const SAMPLE_EVERY = 7;
/** Rec. 709's weights for luma. */
const LUMA = [0.2126, 0.7152, 0.0722] as const;

/** The width the pictures are compared at. */
export const SMALL_WIDTH = 150;

/** A picture as red, green and blue from 0 to 1, sRGB-encoded, row by
 *  row. */
export type Picture = { width: number; height: number; data: Float32Array };

/** A tone step: the curve's knots, and saturation after it. */
export type Tone = { knots: number[]; saturation: number };

/** The tone step that changes nothing. */
export const identityTone = (): Tone => ({
  knots: Array.from({ length: KNOTS }, (_, index) => index / (KNOTS - 1)),
  saturation: 1,
});

/** The curve's value at `x`, from 0 to 1 (not clipped). */
export function curveAt(knots: readonly number[], x: number): number {
  const position = Math.min(1, Math.max(0, x)) * (KNOTS - 1);
  const segment = Math.min(KNOTS - 2, Math.floor(position));
  const t = position - segment;
  return knots[segment] + (knots[segment + 1] - knots[segment]) * t;
}

/** `tone` applied to one colour from 0 to 1, into `out`, clipped. */
export function toneColour(
  tone: Tone,
  r: number,
  g: number,
  b: number,
  out: Float64Array | number[],
): void {
  const cr = curveAt(tone.knots, r);
  const cg = curveAt(tone.knots, g);
  const cb = curveAt(tone.knots, b);
  const y = LUMA[0] * cr + LUMA[1] * cg + LUMA[2] * cb;
  const s = tone.saturation;
  out[0] = clip(y + s * (cr - y));
  out[1] = clip(y + s * (cg - y));
  out[2] = clip(y + s * (cb - y));
}

const clip = (value: number) => (value < 0 ? 0 : value > 1 ? 1 : value);

/** Whether `knots` keep to the curve's rules: within bounds, and each
 *  segment rising as MIN_SLOPE and MAX_SLOPE allow. */
export function isAllowedCurve(knots: readonly number[]): boolean {
  if (knots.length !== KNOTS) return false;
  const step = 1 / (KNOTS - 1);
  for (let index = 0; index < KNOTS; index++) {
    const value = knots[index];
    if (!Number.isFinite(value) || value < 0 || value > KNOT_MAX) return false;
    if (index > 0) {
      const rise = value - knots[index - 1];
      // A hair of room, for sums that land a rounding short.
      if (rise < MIN_SLOPE * step - 1e-9 || rise > MAX_SLOPE * step + 1e-9) {
        return false;
      }
    }
  }
  return true;
}

/** Whether `tone` is one the fit could give. */
export const isAllowedTone = (tone: Tone) =>
  isAllowedCurve(tone.knots) &&
  tone.saturation >= SATURATION_MIN &&
  tone.saturation <= SATURATION_MAX;

// --- Colour -----------------------------------------------------------------

/** sRGB's decoding, as a table over its encoded value. */
const DECODE_SIZE = 4096;
const DECODE = (() => {
  const table = new Float64Array(DECODE_SIZE + 2);
  for (let index = 0; index <= DECODE_SIZE + 1; index++) {
    const v = Math.min(1, index / DECODE_SIZE);
    table[index] = v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }
  return table;
})();

/** sRGB-encoded `v`, from 0 to 1, made linear. */
function linear(v: number): number {
  const position = v * DECODE_SIZE;
  const index = position | 0;
  return (
    DECODE[index] + (DECODE[index + 1] - DECODE[index]) * (position - index)
  );
}

/** CIELAB's f. */
const labF = (t: number) =>
  t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 / 116) * t + 16 / 116;

/** D65's white. */
const WHITE = [0.95047, 1, 1.08883] as const;

/** An sRGB colour, encoded, from 0 to 1, as CIELAB, into `out`. */
export function srgbToLab(
  r: number,
  g: number,
  b: number,
  out: Float64Array | number[],
): void {
  const lr = linear(r);
  const lg = linear(g);
  const lb = linear(b);
  const x = (0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb) / WHITE[0];
  const y = 0.2126729 * lr + 0.7151522 * lg + 0.072175 * lb;
  const z = (0.0193339 * lr + 0.119192 * lg + 0.9503041 * lb) / WHITE[2];
  const fx = labF(x);
  const fy = labF(y);
  const fz = labF(z);
  out[0] = 116 * fy - 16;
  out[1] = 500 * (fx - fy);
  out[2] = 200 * (fy - fz);
}

const DEG = Math.PI / 180;
const POW25_7 = 25 ** 7;

/** The CIEDE2000 difference between two CIELAB colours. */
export function deltaE2000(
  l1: number,
  a1: number,
  b1: number,
  l2: number,
  a2: number,
  b2: number,
): number {
  const c1 = Math.sqrt(a1 * a1 + b1 * b1);
  const c2 = Math.sqrt(a2 * a2 + b2 * b2);
  const cMean7 = ((c1 + c2) / 2) ** 7;
  const g = 0.5 * (1 - Math.sqrt(cMean7 / (cMean7 + POW25_7)));
  const ap1 = (1 + g) * a1;
  const ap2 = (1 + g) * a2;
  const cp1 = Math.sqrt(ap1 * ap1 + b1 * b1);
  const cp2 = Math.sqrt(ap2 * ap2 + b2 * b2);
  let h1 = cp1 === 0 ? 0 : Math.atan2(b1, ap1);
  if (h1 < 0) h1 += 2 * Math.PI;
  let h2 = cp2 === 0 ? 0 : Math.atan2(b2, ap2);
  if (h2 < 0) h2 += 2 * Math.PI;

  const dL = l2 - l1;
  const dC = cp2 - cp1;
  let dh = 0;
  if (cp1 * cp2 !== 0) {
    dh = h2 - h1;
    if (dh > Math.PI) dh -= 2 * Math.PI;
    else if (dh < -Math.PI) dh += 2 * Math.PI;
  }
  const dH = 2 * Math.sqrt(cp1 * cp2) * Math.sin(dh / 2);

  const lMean = (l1 + l2) / 2;
  const cpMean = (cp1 + cp2) / 2;
  let hMean = h1 + h2;
  if (cp1 * cp2 !== 0) {
    if (Math.abs(h1 - h2) > Math.PI) {
      hMean += h1 + h2 < 2 * Math.PI ? 2 * Math.PI : -2 * Math.PI;
    }
    hMean /= 2;
  }
  const t =
    1 -
    0.17 * Math.cos(hMean - 30 * DEG) +
    0.24 * Math.cos(2 * hMean) +
    0.32 * Math.cos(3 * hMean + 6 * DEG) -
    0.2 * Math.cos(4 * hMean - 63 * DEG);
  const dTheta = 30 * DEG * Math.exp(-(((hMean / DEG - 275) / 25) ** 2));
  const cpMean7 = cpMean ** 7;
  const rc = 2 * Math.sqrt(cpMean7 / (cpMean7 + POW25_7));
  const l50 = (lMean - 50) ** 2;
  const sl = 1 + (0.015 * l50) / Math.sqrt(20 + l50);
  const sc = 1 + 0.045 * cpMean;
  const sh = 1 + 0.015 * cpMean * t;
  const rt = -Math.sin(2 * dTheta) * rc;
  const vl = dL / sl;
  const vc = dC / sc;
  const vh = dH / sh;
  return Math.sqrt(vl * vl + vc * vc + vh * vh + rt * vc * vh);
}

/** The mean CIEDE2000 difference between two pictures of one size, over
 *  every `every`-th pixel. */
export function meanDeltaE(a: Picture, b: Picture, every = 1): number {
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error('The pictures aren’t the same size.');
  }
  const one = [0, 0, 0];
  const two = [0, 0, 0];
  let sum = 0;
  let count = 0;
  for (let at = 0; at < a.width * a.height; at += every) {
    const i = at * 3;
    srgbToLab(a.data[i], a.data[i + 1], a.data[i + 2], one);
    srgbToLab(b.data[i], b.data[i + 1], b.data[i + 2], two);
    sum += deltaE2000(one[0], one[1], one[2], two[0], two[1], two[2]);
    count++;
  }
  return count ? sum / count : 0;
}

// --- Small copies -----------------------------------------------------------

/** `picture` turned `quarters` quarter turns clockwise. */
export function turned(picture: Picture, quarters: number): Picture {
  const q = ((quarters % 4) + 4) % 4;
  if (q === 0) return picture;
  const { width, height, data } = picture;
  const sideways = q % 2 === 1;
  const w = sideways ? height : width;
  const h = sideways ? width : height;
  const out = new Float32Array(data.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let tx: number;
      let ty: number;
      if (q === 1) {
        tx = height - 1 - y;
        ty = x;
      } else if (q === 2) {
        tx = width - 1 - x;
        ty = height - 1 - y;
      } else {
        tx = y;
        ty = width - 1 - x;
      }
      const from = (y * width + x) * 3;
      const to = (ty * w + tx) * 3;
      out[to] = data[from];
      out[to + 1] = data[from + 1];
      out[to + 2] = data[from + 2];
    }
  }
  return { width: w, height: h, data: out };
}

/** The middle of `picture` at `aspect` (width over height). */
export function centreCrop(picture: Picture, aspect: number): Picture {
  const { width, height, data } = picture;
  let w = width;
  let h = Math.round(width / aspect);
  if (h > height) {
    h = height;
    w = Math.round(height * aspect);
  }
  w = Math.max(1, Math.min(width, w));
  h = Math.max(1, Math.min(height, h));
  if (w === width && h === height) return picture;
  const left = Math.floor((width - w) / 2);
  const top = Math.floor((height - h) / 2);
  const out = new Float32Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    const from = ((top + y) * width + left) * 3;
    out.set(data.subarray(from, from + w * 3), y * w * 3);
  }
  return { width: w, height: h, data: out };
}

/** `picture` made `width` × `height`, each pixel the mean of the area it
 *  covers. */
export function resized(
  picture: Picture,
  width: number,
  height: number,
): Picture {
  const out = new Float32Array(width * height * 3);
  const sx = picture.width / width;
  const sy = picture.height / height;
  for (let y = 0; y < height; y++) {
    const y0 = y * sy;
    const y1 = y0 + sy;
    for (let x = 0; x < width; x++) {
      const x0 = x * sx;
      const x1 = x0 + sx;
      let r = 0;
      let g = 0;
      let b = 0;
      let weight = 0;
      for (
        let py = Math.floor(y0);
        py < Math.min(picture.height, Math.ceil(y1));
        py++
      ) {
        const wy = Math.min(y1, py + 1) - Math.max(y0, py);
        for (
          let px = Math.floor(x0);
          px < Math.min(picture.width, Math.ceil(x1));
          px++
        ) {
          const w = wy * (Math.min(x1, px + 1) - Math.max(x0, px));
          const at = (py * picture.width + px) * 3;
          r += picture.data[at] * w;
          g += picture.data[at + 1] * w;
          b += picture.data[at + 2] * w;
          weight += w;
        }
      }
      const to = (y * width + x) * 3;
      out[to] = r / weight;
      out[to + 1] = g / weight;
      out[to + 2] = b / weight;
    }
  }
  return { width, height, data: out };
}

/** `picture` blurred by a Gaussian of one pixel, edges held. */
export function blurred(picture: Picture): Picture {
  // A Gaussian of sigma 1, to two pixels each side.
  const kernel = [0.054, 0.244, 0.403, 0.244, 0.054];
  const { width, height } = picture;
  const pass = (from: Float32Array, dx: number, dy: number) => {
    const out = new Float32Array(from.length);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let r = 0;
        let g = 0;
        let b = 0;
        for (let k = -2; k <= 2; k++) {
          const px = Math.min(width - 1, Math.max(0, x + k * dx));
          const py = Math.min(height - 1, Math.max(0, y + k * dy));
          const at = (py * width + px) * 3;
          const w = kernel[k + 2];
          r += from[at] * w;
          g += from[at + 1] * w;
          b += from[at + 2] * w;
        }
        const to = (y * width + x) * 3;
        out[to] = r;
        out[to + 1] = g;
        out[to + 2] = b;
      }
    }
    return out;
  };
  return { width, height, data: pass(pass(picture.data, 1, 0), 0, 1) };
}

/** The small copy the fit compares: the middle of `picture` at `aspect`,
 *  SMALL_WIDTH wide, blurred by a pixel. Its height follows from `aspect`
 *  alone, so two pictures cropped to one aspect are of one size, whatever
 *  a pixel's rounding does to each crop. */
export function smallCopy(picture: Picture, aspect: number): Picture {
  const height = Math.max(1, Math.round(SMALL_WIDTH / aspect));
  return blurred(resized(centreCrop(picture, aspect), SMALL_WIDTH, height));
}

/** Each pixel's luma. */
function lumaOf(picture: Picture): Float64Array {
  const out = new Float64Array(picture.width * picture.height);
  for (let at = 0; at < out.length; at++) {
    const i = at * 3;
    out[at] =
      LUMA[0] * picture.data[i] +
      LUMA[1] * picture.data[i + 1] +
      LUMA[2] * picture.data[i + 2];
  }
  return out;
}

/** The standard deviation of `values`. */
function spread(values: Float64Array): number {
  let mean = 0;
  for (const value of values) mean += value;
  mean /= values.length || 1;
  let sum = 0;
  for (const value of values) sum += (value - mean) ** 2;
  return Math.sqrt(sum / (values.length || 1));
}

/** The correlation of two pictures' lumas, of one size; 0 where either
 *  doesn't vary. */
export function correlation(a: Picture, b: Picture): number {
  const x = lumaOf(a);
  const y = lumaOf(b);
  if (x.length !== y.length || x.length === 0) return 0;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < x.length; i++) {
    mx += x[i];
    my += y[i];
  }
  mx /= x.length;
  my /= y.length;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < x.length; i++) {
    const dx = x[i] - mx;
    const dy = y[i] - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : 0;
}

// --- Matching the preview ---------------------------------------------------

/** How far the preview's aspect may be from the render's, as the larger
 *  over the smaller: 4:3 against 3:2 is 1.125, 16:9 against 3:2 1.19. */
const MAX_ASPECT_RATIO = 1.25;
/** The least correlation that says the two are one picture. */
export const MIN_CORRELATION = 0.7;
/** A preview's luma must vary at least this much to say anything. */
const MIN_SPREAD = 0.02;
/** A preview whose colours are all this near grey (CIELAB chroma, at the
 *  95th percentile) is black and white. */
const GREY_CHROMA = 4;

/** Why a preview can't be fitted to. */
export type Unmatched = 'aspect' | 'flat' | 'different';

/** The pair the fit works on: the small copies of the render and the
 *  preview, the way up they match, and whether the preview is black and
 *  white. */
export type Matched = {
  render: Picture;
  preview: Picture;
  quarters: number;
  grey: boolean;
  correlation: number;
};

/** Whether `picture`'s colours are all near grey. */
export function isGrey(picture: Picture): boolean {
  const lab = [0, 0, 0];
  const chroma: number[] = [];
  for (let at = 0; at < picture.width * picture.height; at++) {
    const i = at * 3;
    srgbToLab(picture.data[i], picture.data[i + 1], picture.data[i + 2], lab);
    chroma.push(Math.hypot(lab[1], lab[2]));
  }
  chroma.sort((a, b) => a - b);
  return (chroma[Math.floor(chroma.length * 0.95)] ?? 0) < GREY_CHROMA;
}

/**
 * The small copies of `render` and `preview` (each already shrunk to a few
 * hundred pixels) that match, trying the preview each of the four ways
 * round; or why there are none.
 */
export function matchPreview(
  render: Picture,
  preview: Picture,
): Matched | Unmatched {
  const renderAspect = render.width / render.height;
  let best: Matched | null = null;
  let anyAspect = false;
  let flat = false;
  for (let quarters = 0; quarters < 4; quarters++) {
    const turn = turned(preview, quarters);
    const aspect = turn.width / turn.height;
    const ratio =
      Math.max(aspect, renderAspect) / Math.min(aspect, renderAspect);
    if (ratio > MAX_ASPECT_RATIO) continue;
    anyAspect = true;
    const small = smallCopy(turn, aspect);
    const ours = smallCopy(render, aspect);
    if (
      spread(lumaOf(small)) < MIN_SPREAD ||
      spread(lumaOf(ours)) < MIN_SPREAD
    ) {
      flat = true;
      continue;
    }
    const r = correlation(ours, small);
    if (!best || r > best.correlation) {
      best = {
        render: ours,
        preview: small,
        quarters,
        grey: false,
        correlation: r,
      };
    }
  }
  if (!anyAspect) return 'aspect';
  if (!best) return flat ? 'flat' : 'different';
  if (best.correlation < MIN_CORRELATION) return 'different';
  best.grey = isGrey(best.preview);
  return best;
}

// --- The fit ----------------------------------------------------------------

/** What the fit found: the tone, and the mean ΔE before and after. */
export type Fitted = { tone: Tone; before: number; after: number };

/**
 * The tone step that brings `render` nearest `preview`, two small copies
 * of one size. With `grey`, the preview is black and white: only its
 * lightness is matched, and saturation stays 1.
 */
export function fitTone(
  render: Picture,
  preview: Picture,
  { grey = false }: { grey?: boolean } = {},
): Fitted {
  if (render.width !== preview.width || render.height !== preview.height) {
    throw new Error('The pictures aren’t the same size.');
  }
  // The samples: where each channel falls on the curve, and the target.
  const pixels = render.width * render.height;
  const count = Math.ceil(pixels / SAMPLE_EVERY);
  const segment = new Uint8Array(count * 3);
  const along = new Float64Array(count * 3);
  const target = new Float64Array(count * 3);
  const lab = [0, 0, 0];
  for (let n = 0; n < count; n++) {
    const i = n * SAMPLE_EVERY * 3;
    for (let c = 0; c < 3; c++) {
      const position = clip(render.data[i + c]) * (KNOTS - 1);
      const s = Math.min(KNOTS - 2, Math.floor(position));
      segment[n * 3 + c] = s;
      along[n * 3 + c] = position - s;
    }
    srgbToLab(preview.data[i], preview.data[i + 1], preview.data[i + 2], lab);
    target[n * 3] = lab[0];
    target[n * 3 + 1] = grey ? 0 : lab[1];
    target[n * 3 + 2] = grey ? 0 : lab[2];
  }
  // Which samples each knot moves: those with a channel on a segment
  // either side of it.
  const touches: number[][] = Array.from({ length: KNOTS }, () => []);
  for (let n = 0; n < count; n++) {
    const seen = new Set<number>();
    for (let c = 0; c < 3; c++) {
      const s = segment[n * 3 + c];
      seen.add(s);
      seen.add(s + 1);
    }
    for (const knot of seen) touches[knot].push(n);
  }
  const touched = touches.map((list) => Int32Array.from(list));
  const all = Int32Array.from({ length: count }, (_, n) => n);

  // From whichever of the two starts nearer. One knot moves at a time and
  // the curve must rise at every step, so a dark render, whose low knots all
  // have to go up past the next, would be stuck if it began at the identity.
  const starts = [identityTone().knots, quantileCurve(render, preview)];
  const knots = starts[0];
  let saturation = 1;
  const out = [0, 0, 0];
  /** One sample's ΔE under the knots and saturation as they are. */
  const sampleError = (n: number) => {
    const at = n * 3;
    const cr =
      knots[segment[at]] +
      (knots[segment[at] + 1] - knots[segment[at]]) * along[at];
    const cg =
      knots[segment[at + 1]] +
      (knots[segment[at + 1] + 1] - knots[segment[at + 1]]) * along[at + 1];
    const cb =
      knots[segment[at + 2]] +
      (knots[segment[at + 2] + 1] - knots[segment[at + 2]]) * along[at + 2];
    const y = LUMA[0] * cr + LUMA[1] * cg + LUMA[2] * cb;
    srgbToLab(
      clip(y + saturation * (cr - y)),
      clip(y + saturation * (cg - y)),
      clip(y + saturation * (cb - y)),
      out,
    );
    return deltaE2000(
      out[0],
      grey ? 0 : out[1],
      grey ? 0 : out[2],
      target[at],
      target[at + 1],
      target[at + 2],
    );
  };
  const errors = new Float64Array(count);
  let total = 0;
  for (let n = 0; n < count; n++) {
    errors[n] = sampleError(n);
    total += errors[n];
  }
  const before = total / count;
  const held = [...knots];
  starts[1].forEach((value, k) => (knots[k] = value));
  const others = Float64Array.from({ length: count }, (_, n) => sampleError(n));
  const other = others.reduce((sum, error) => sum + error, 0);
  if (other < total) {
    errors.set(others);
    total = other;
  } else {
    held.forEach((value, k) => (knots[k] = value));
  }
  const bends = () => {
    let sum = 0;
    for (let k = 1; k < KNOTS - 1; k++) {
      sum += (knots[k - 1] - 2 * knots[k] + knots[k + 1]) ** 2;
    }
    return SMOOTHNESS * sum;
  };
  let cost = before + bends();
  const scratch = new Float64Array(count);

  /** Tries a change made by `apply` (and undone by `undo`) on the samples
   *  `which`, keeping it only if it lowers the cost. */
  const attempt = (which: Int32Array, apply: () => void, undo: () => void) => {
    apply();
    let next = total;
    for (let j = 0; j < which.length; j++) {
      const n = which[j];
      scratch[j] = sampleError(n);
      next += scratch[j] - errors[n];
    }
    const nextCost = next / count + bends();
    if (nextCost < cost - 1e-9) {
      for (let j = 0; j < which.length; j++) errors[which[j]] = scratch[j];
      total = next;
      cost = nextCost;
      return true;
    }
    undo();
    return false;
  };

  for (const step of STEPS) {
    for (let round = 0; round < ROUNDS; round++) {
      for (let k = 0; k < KNOTS; k++) {
        for (const sign of [1, -1]) {
          const was = knots[k];
          knots[k] = was + sign * step;
          if (!isAllowedCurve(knots)) {
            knots[k] = was;
            continue;
          }
          if (
            attempt(
              touched[k],
              () => {},
              () => {
                knots[k] = was;
              },
            )
          ) {
            break;
          }
        }
      }
      if (grey) continue;
      for (const sign of [1, -1]) {
        const was = saturation;
        const next = was + sign * 2 * step;
        if (next < SATURATION_MIN || next > SATURATION_MAX) continue;
        if (
          attempt(
            all,
            () => {
              saturation = next;
            },
            () => {
              saturation = was;
            },
          )
        ) {
          break;
        }
      }
    }
  }
  return { tone: { knots, saturation }, before, after: total / count };
}

/**
 * The curve that gives `render` the lightness `preview` has, tone by tone:
 * each knot goes to the preview's luma at the place among its pixels that
 * the knot has among the render's. Above the render's lightest and below its
 * darkest it goes on as steeply as the identity.
 */
export function quantileCurve(render: Picture, preview: Picture): number[] {
  const from = lumaOf(render).sort();
  const to = lumaOf(preview).sort();
  const last = from.length - 1;
  const knots = identityTone().knots.map((x) => {
    if (x <= from[0]) return to[0] - (from[0] - x);
    if (x >= from[last]) return to[last] + (x - from[last]);
    let low = 0;
    let high = last;
    while (high - low > 1) {
      const middle = (low + high) >> 1;
      if (from[middle] <= x) low = middle;
      else high = middle;
    }
    return to[low];
  });
  return allowedCurve(knots);
}

/** What cameras do to a plain render, as ten of them did it: the mean of
 *  the curves fitted to their own previews. */
const TYPICAL = [
  0.01, 0.12, 0.31, 0.5, 0.65, 0.79, 0.89, 0.95, 1, 1.03, 1.06, 1.09,
] as const;
/** The luma the lightest fiftieth of a picture may be given before the
 *  curve is used less. */
const LIGHTEST = 0.99;

/**
 * A curve for `render` (a small copy of it) where there is no preview to
 * match: what cameras usually do, mixed with the identity just as far as
 * the picture's lightest parts allow, so a render that is light already
 * isn't blown out. Saturation stays as LibRaw made it.
 */
export function stretchTone(render: Picture): Tone {
  const luma = lumaOf(render).sort();
  const at = (fraction: number) =>
    luma[Math.min(luma.length - 1, Math.floor(luma.length * fraction))] ?? 0;
  const light = at(0.98);
  const typical = curveAt(TYPICAL, light);
  const most =
    typical > light
      ? Math.min(1, Math.max(0, (LIGHTEST - light) / (typical - light)))
      : 0;
  const knots = identityTone().knots.map((x, k) => x + (TYPICAL[k] - x) * most);
  return { knots: allowedCurve(knots), saturation: 1 };
}

/** `knots` made to keep the curve's rules: clipped to its bounds, then
 *  each made to rise as it may from the one before. */
export function allowedCurve(knots: readonly number[]): number[] {
  const step = 1 / (KNOTS - 1);
  const out = knots.map((value) => Math.min(KNOT_MAX, Math.max(0, value)));
  // Walked down from the top, so the top stays as asked where it can.
  for (let index = KNOTS - 2; index >= 0; index--) {
    const highest = out[index + 1] - MIN_SLOPE * step;
    const lowest = out[index + 1] - MAX_SLOPE * step;
    out[index] = Math.min(highest, Math.max(lowest, out[index]));
  }
  // And up from the bottom, should the walk down have gone under 0.
  out[0] = Math.max(0, out[0]);
  for (let index = 1; index < KNOTS; index++) {
    const lowest = out[index - 1] + MIN_SLOPE * step;
    const highest = out[index - 1] + MAX_SLOPE * step;
    out[index] = Math.min(highest, Math.max(lowest, out[index]));
  }
  return out;
}

// --- At 16 bits -------------------------------------------------------------

/** The curve as a table over 16-bit values: what each becomes, clipped. */
export function curveTable(tone: Tone): Uint16Array {
  const table = new Uint16Array(65536);
  for (let v = 0; v < 65536; v++) {
    table[v] = Math.round(clip(curveAt(tone.knots, v / 65535)) * 65535);
  }
  return table;
}

/**
 * `tone` applied in place to `pixels`, 16-bit red, green and blue, by way
 * of `table` (curveTable). One row, or many, at a time: nothing is kept
 * between calls.
 */
export function toneRow(
  pixels: Uint16Array,
  tone: Tone,
  table: Uint16Array,
): void {
  const s = tone.saturation;
  for (let i = 0; i + 2 < pixels.length; i += 3) {
    const r = table[pixels[i]];
    const g = table[pixels[i + 1]];
    const b = table[pixels[i + 2]];
    if (s === 1) {
      pixels[i] = r;
      pixels[i + 1] = g;
      pixels[i + 2] = b;
      continue;
    }
    const y = LUMA[0] * r + LUMA[1] * g + LUMA[2] * b;
    pixels[i] = clip16(y + s * (r - y));
    pixels[i + 1] = clip16(y + s * (g - y));
    pixels[i + 2] = clip16(y + s * (b - y));
  }
}

const clip16 = (value: number) =>
  value <= 0 ? 0 : value >= 65535 ? 65535 : Math.round(value);
