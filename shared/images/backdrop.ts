// SPDX-License-Identifier: GPL-3.0-or-later
// A backdrop for a picture: room round it on a plain colour or a gradient,
// its corners rounded, a shadow under it, and the whole made a common
// shape (16:9, square, 4:5) or kept to the picture's own. Mark Up Image
// offers it on its page, and Add Backdrop gives a set of pictures the same
// look, in a recipe too. Pure, so the page, the image worker and the tests
// all load it: no Electron, Node or React imports.
//
// Room and corners are shares of the picture, not pixels, so pictures of
// different sizes given the same backdrop look alike.

/** The shapes a backdrop can make the whole: the picture's own, or one
 *  across by down. */
export type BackdropShape = 'fit' | '16:9' | '1:1' | '4:5';

export type BackdropShadow = 'none' | 'soft' | 'strong';

export type Backdrop = {
  /** One of FILLS by its id, or a plain colour as "#rrggbb". */
  fill: string;
  shape: BackdropShape;
  /** Room on each side, as a percentage of the picture's longer side. */
  space: number;
  /** How round the picture's corners are, as a percentage of its shorter
   *  side. */
  corners: number;
  shadow: BackdropShadow;
};

/** A plain colour or a gradient of our own, top left to bottom right. */
export type Fill = { id: string; name: string; stops: readonly string[] };

/** Every fill offered, plain colours first. */
export const FILLS: readonly Fill[] = [
  { id: 'white', name: 'White', stops: ['#ffffff'] },
  { id: 'mist', name: 'Mist', stops: ['#eef1f5'] },
  { id: 'graphite', name: 'Graphite', stops: ['#2b2d31'] },
  { id: 'black', name: 'Black', stops: ['#000000'] },
  { id: 'sky', name: 'Sky', stops: ['#a1c4fd', '#c2e9fb'] },
  { id: 'dawn', name: 'Dawn', stops: ['#fbc2a4', '#f78ca0'] },
  { id: 'meadow', name: 'Meadow', stops: ['#d4fc79', '#96e6a1'] },
  { id: 'ember', name: 'Ember', stops: ['#f6d365', '#fd7043'] },
  { id: 'ocean', name: 'Ocean', stops: ['#1d4e89', '#4fb0c6'] },
  { id: 'dusk', name: 'Dusk', stops: ['#4b3f9e', '#d16ba5'] },
];

/** Every shape, in the order a page offers them. */
export const SHAPES: readonly BackdropShape[] = ['fit', '16:9', '1:1', '4:5'];

/** What each shape is called on a page. */
export const SHAPE_NAMES: Readonly<Record<BackdropShape, string>> = {
  fit: 'Fit',
  '16:9': '16:9',
  '1:1': 'Square',
  '4:5': '4:5',
};

export const SHADOWS: readonly BackdropShadow[] = ['none', 'soft', 'strong'];

export const SHADOW_NAMES: Readonly<Record<BackdropShadow, string>> = {
  none: 'None',
  soft: 'Soft',
  strong: 'Strong',
};

/** The most room on each side, and the roundest corners, as percentages. */
export const MOST_SPACE = 30;
export const MOST_CORNERS = 25;

/** What a backdrop starts as, before the person changes it. */
export const DEFAULT_BACKDROP: Backdrop = {
  fill: 'sky',
  shape: 'fit',
  space: 8,
  corners: 3,
  shadow: 'soft',
};

/** The largest a picture with its backdrop may be: the image worker's own
 *  limits on a side and on all its pixels. */
export const LONGEST_BACKDROP_SIDE = 65_535;
export const MOST_BACKDROP_PIXELS = 268_402_689;

/** Said when a picture with its backdrop would be larger than that. */
export const TOO_LARGE =
  'With its backdrop, this picture would be too large. Choose Fit or less space.';

/** Added to the file's name by Add Backdrop. */
export const BACKDROP_SUFFIX = '-backdrop';

// Checking what a page or a run sent.

const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

const isColour = (value: unknown): value is string =>
  typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);

const fine = (value: number) => Math.round(value * 10) / 10;

/** The fill a backdrop names, as stops: one for a plain colour. */
export function stopsOf(fill: string): readonly string[] {
  if (isColour(fill)) return [fill.toLowerCase()];
  return (FILLS.find((one) => one.id === fill) ?? FILLS[0]).stops;
}

/** A backdrop from untrusted data, or null if any part of it is wrong. */
export function readBackdrop(value: unknown): Backdrop | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const { fill, shape, space, corners, shadow } = raw;
  const known =
    typeof fill === 'string' && FILLS.some((one) => one.id === fill);
  if (!known && !isColour(fill)) return null;
  if (!SHAPES.includes(shape as BackdropShape)) return null;
  if (!SHADOWS.includes(shadow as BackdropShadow)) return null;
  if (!isNumber(space) || space < 0 || space > MOST_SPACE) return null;
  if (!isNumber(corners) || corners < 0 || corners > MOST_CORNERS) return null;
  return {
    fill: known ? fill : fill.toLowerCase(),
    shape: shape as BackdropShape,
    space: fine(space),
    corners: fine(corners),
    shadow: shadow as BackdropShadow,
  };
}

// Where everything goes.

/** How the shadow is drawn: a blur of the picture's shape in black, moved
 *  down. `blur` is a Gaussian's sigma in pixels; a page drawing it with a
 *  CSS shadow gives twice that as the blur radius. */
export type ShadowLayout = { blur: number; down: number; opacity: number };

/** Where a picture `width` by `height` goes on its backdrop. */
export type BackdropLayout = {
  /** The whole, backdrop and picture. */
  width: number;
  height: number;
  /** The picture's top left corner on it. */
  left: number;
  top: number;
  /** The picture's corners, in pixels. */
  radius: number;
  shadow: ShadowLayout | null;
};

/** The ratio of each shape, across over down; null keeps the picture's. */
const RATIOS: Readonly<
  Record<BackdropShape, readonly [number, number] | null>
> = { fit: null, '16:9': [16, 9], '1:1': [1, 1], '4:5': [4, 5] };

/** The most a shadow is blurred, in pixels: more takes long on a large
 *  picture and looks no different. */
const MOST_BLUR = 120;

/** The shadow for a picture whose longer side is `long`. */
function shadowOf(kind: BackdropShadow, long: number): ShadowLayout | null {
  if (kind === 'none') return null;
  const [blur, down, opacity] =
    kind === 'soft' ? [0.02, 0.01, 0.3] : [0.03, 0.02, 0.5];
  return {
    blur: Math.min(MOST_BLUR, Math.max(2, Math.round(long * blur))),
    down: Math.max(1, Math.round(long * down)),
    opacity,
  };
}

/**
 * Where a picture `width` by `height` goes on `backdrop`: room on each
 * side first, then as much more across or down as the shape needs, with
 * the picture in the middle. Null when the whole would be larger than the
 * image worker takes.
 */
export function backdropLayout(
  width: number,
  height: number,
  backdrop: Backdrop,
): BackdropLayout | null {
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  const room = Math.round((long * backdrop.space) / 100);
  let wide = width + room * 2;
  let tall = height + room * 2;
  const ratio = RATIOS[backdrop.shape];
  if (ratio) {
    const [across, down] = ratio;
    // Wider than the shape already: add height; otherwise add width.
    if (wide * down >= tall * across) {
      tall = Math.max(tall, Math.round((wide * down) / across));
    } else {
      wide = Math.max(wide, Math.round((tall * across) / down));
    }
  }
  if (
    wide > LONGEST_BACKDROP_SIDE ||
    tall > LONGEST_BACKDROP_SIDE ||
    wide * tall > MOST_BACKDROP_PIXELS
  ) {
    return null;
  }
  return {
    width: wide,
    height: tall,
    left: Math.floor((wide - width) / 2),
    top: Math.floor((tall - height) / 2),
    radius: Math.min(
      Math.floor(short / 2),
      Math.round((short * backdrop.corners) / 100),
    ),
    shadow: shadowOf(backdrop.shadow, long),
  };
}

// Drawing.

/** The backdrop's fill as an SVG `width` by `height`: what the core draws
 *  under the picture, and what a page shows. */
export function fillSvg(width: number, height: number, fill: string): string {
  const stops = stopsOf(fill);
  const size = `width="${width}" height="${height}"`;
  if (stops.length === 1) {
    return `<svg xmlns="http://www.w3.org/2000/svg" ${size}><rect ${size} fill="${stops[0]}"/></svg>`;
  }
  const marks = stops
    .map(
      (colour, i) =>
        `<stop offset="${i / (stops.length - 1)}" stop-color="${colour}"/>`,
    )
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" ${size}><defs><linearGradient id="fill" x1="0" y1="0" x2="1" y2="1">${marks}</linearGradient></defs><rect ${size} fill="url(#fill)"/></svg>`;
}

/** The picture's shape with its corners rounded, in white, as an SVG its
 *  size: what is kept of it. */
export const cornersSvg = (width: number, height: number, radius: number) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" rx="${radius}" ry="${radius}" fill="#ffffff"/></svg>`;

// Add Backdrop's options, by the names a page shows.

/** The Backdrop option's last choice, which picks a colour of one's own. */
export const OWN_COLOUR = 'Colour…';

export const FILL_CHOICES = [...FILLS.map((one) => one.name), OWN_COLOUR];
export const SHAPE_CHOICES = SHAPES.map((one) => SHAPE_NAMES[one]);
export const SHADOW_CHOICES = SHADOWS.map((one) => SHADOW_NAMES[one]);

/** Room on each side, by name, as a percentage. */
export const SPACES: Readonly<Record<string, number>> = {
  None: 0,
  Small: 4,
  Medium: 8,
  Large: 14,
};

/** Corners, by name, as a percentage. */
export const CORNERS: Readonly<Record<string, number>> = {
  Square: 0,
  Small: 1.5,
  Medium: 3,
  Large: 6,
};

export const SPACE_CHOICES = Object.keys(SPACES);
export const CORNERS_CHOICES = Object.keys(CORNERS);

/** Add Backdrop's option values, already checked, as a backdrop. */
export function backdropOfValues(values: {
  backdrop: string;
  colour: string;
  shape: string;
  space: string;
  corners: string;
  shadow: string;
}): Backdrop {
  const fill =
    values.backdrop === OWN_COLOUR
      ? values.colour
      : (FILLS.find((one) => one.name === values.backdrop) ?? FILLS[0]).id;
  const shape =
    SHAPES.find((one) => SHAPE_NAMES[one] === values.shape) ??
    DEFAULT_BACKDROP.shape;
  const shadow =
    SHADOWS.find((one) => SHADOW_NAMES[one] === values.shadow) ??
    DEFAULT_BACKDROP.shadow;
  const named = (table: Readonly<Record<string, number>>, key: string) =>
    Object.hasOwn(table, key) ? table[key] : undefined;
  return {
    fill: isColour(fill) || FILLS.some((one) => one.id === fill) ? fill : 'sky',
    shape,
    space: named(SPACES, values.space) ?? DEFAULT_BACKDROP.space,
    corners: named(CORNERS, values.corners) ?? DEFAULT_BACKDROP.corners,
    shadow,
  };
}

/** What the image worker is asked to do for Add Backdrop. */
export type BackdropOp = { kind: 'backdrop'; backdrop: Backdrop };
