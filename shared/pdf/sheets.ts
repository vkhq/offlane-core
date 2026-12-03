// How pictures are laid on sheets of paper when they are made into a PDF:
// how big each sheet is, where its picture goes on it, and the matrix that
// draws the picture there, stood the right way up and turned as the person
// turned it. The job that writes the PDF and the screen that shows the
// sheets both lay them out here, so what is shown is what is saved.
//
// A camera often stores a photo on its side, with a tag saying which way is
// up (its EXIF orientation, 1 to 8). The picture's bytes are kept as they
// are, and the tag is followed by the matrix the picture is drawn with.
//
// Pure: no Electron, Node, React or engine imports, so the page, the worker
// and the unit tests all load it.
import { counted } from './desk';
import type { SheetPlan } from './jobs';
import type { Turn } from './types';

export type Paper = SheetPlan['paper'];
export type Margin = SheetPlan['margin'];
export type Facing = NonNullable<SheetPlan['orientation']>;

/** A width and a height, in points. */
export type Size = readonly [width: number, height: number];

/** A place on a sheet as it is seen, in points from its top left corner. */
export type Place = readonly [
  x: number,
  y: number,
  width: number,
  height: number,
];

/** A PDF matrix: [a b c d e f], as `cm` takes it. */
export type Matrix = readonly [
  a: number,
  b: number,
  c: number,
  d: number,
  e: number,
  f: number,
];

/** A4 and Letter upright, in points. */
export const PAPER_SIZES: Readonly<Record<Exclude<Paper, 'fit'>, Size>> = {
  a4: [595.28, 841.89],
  letter: [612, 792],
};

/** The space left round a picture, in points: none, a quarter of an inch,
 *  half an inch. */
export const MARGINS: Readonly<Record<Margin, number>> = {
  none: 0,
  small: 18,
  large: 36,
};

/** The longest and shortest a side of a PDF page may be, in points. */
export const MAX_SHEET_SIDE = 14_400;
export const MIN_SHEET_SIDE = 3;

/** The dots an inch a picture is taken to have when it doesn't say, or
 *  says something no picture has. */
export const PLAIN_DPI = 72;

/** The choices on the tool's page, as a job names them. */
export const PAPER_CHOICES = {
  'Fit Picture': 'fit',
  A4: 'a4',
  Letter: 'letter',
} as const satisfies Record<string, Paper>;
export const MARGIN_CHOICES = {
  None: 'none',
  Small: 'small',
  Large: 'large',
} as const satisfies Record<string, Margin>;
export const FACING_CHOICES = {
  Automatic: 'auto',
  Portrait: 'portrait',
  Landscape: 'landscape',
} as const satisfies Record<string, Facing>;

const choice = <T>(choices: Readonly<Record<string, T>>, name: unknown) =>
  typeof name === 'string' && Object.hasOwn(choices, name)
    ? choices[name]
    : null;

/** The job's value for each choice's name; null for one not offered. */
export const paperOf = (name: unknown) => choice(PAPER_CHOICES, name);
export const marginOf = (name: unknown) => choice(MARGIN_CHOICES, name);
export const facingOf = (name: unknown) => choice(FACING_CHOICES, name);

/** An EXIF orientation: 1 is stored the right way up. */
export type Orientation = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

/** `value` as an orientation; 1 for anything that isn't one, as an app
 *  that can't read the tag shows the picture as stored. */
export const orientationOf = (value: unknown): Orientation =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 1 &&
  value <= 8
    ? (value as Orientation)
    : 1;

/** Whether a picture stored with `orientation` is seen on its side: its
 *  width and height change places. */
export const onItsSide = (orientation: Orientation) => orientation >= 5;

/** A two by two matrix, [m11, m12, m21, m22]: x' = m11 x + m12 y and
 *  y' = m21 x + m22 y, with y going up, as in a PDF. */
type Square = readonly [number, number, number, number];

const times = (a: Square, b: Square): Square => [
  a[0] * b[0] + a[1] * b[2],
  a[0] * b[1] + a[1] * b[3],
  a[2] * b[0] + a[3] * b[2],
  a[2] * b[1] + a[3] * b[3],
];

const SAME: Square = [1, 0, 0, 1];
/** A quarter turn clockwise, as seen, with y going up. */
const RIGHT: Square = [0, 1, -1, 0];
const HALF: Square = [-1, 0, 0, -1];
const LEFT: Square = [0, -1, 1, 0];
/** Left and right change places. */
const MIRROR: Square = [-1, 0, 0, 1];

/** What stands a picture stored with each orientation the right way up:
 *  the tag's meaning, mirrored first where it says so. */
const UPRIGHT: Readonly<Record<Orientation, Square>> = {
  1: SAME,
  2: MIRROR,
  3: HALF,
  4: times(HALF, MIRROR),
  5: times(LEFT, MIRROR),
  6: RIGHT,
  7: times(RIGHT, MIRROR),
  8: LEFT,
};

const TURNS: Readonly<Record<Turn, Square>> = {
  0: SAME,
  90: RIGHT,
  180: HALF,
  270: LEFT,
};

/** Whether a turn puts a picture on its side. */
const sideways = (turn: Turn) => turn === 90 || turn === 270;

/** `size` with its sides changing places when `swap` is true. */
const swapped = (size: Size, swap: boolean): Size =>
  swap ? [size[1], size[0]] : size;

/** The dots an inch to take a picture as having, from what it says. */
export function dpiOf(density: unknown): number {
  return typeof density === 'number' &&
    Number.isFinite(density) &&
    density >= 36 &&
    density <= 2_400
    ? density
    : PLAIN_DPI;
}

/**
 * A picture's size as it is seen, in points: `pixels` as stored, at `dpi`,
 * stood the right way up by its `orientation`, then turned by `turn`.
 */
export function seenSize(
  pixels: Size,
  dpi: number,
  orientation: Orientation,
  turn: Turn,
): Size {
  const scale = 72 / dpiOf(dpi);
  const points: Size = [pixels[0] * scale, pixels[1] * scale];
  return swapped(points, onItsSide(orientation) !== sideways(turn));
}

/** How the sheets are laid out: the paper, its margin and which way up. */
export interface SheetChoices {
  paper: Paper;
  margin: Margin;
  orientation?: Facing;
}

/** One sheet: its size, and where its picture goes on it. */
export interface SheetLayout {
  page: Size;
  picture: Place;
}

/** Whether a picture of `size` goes on paper turned on its side. */
export function landscape(size: Size, facing: Facing = 'auto') {
  if (facing === 'auto') return size[0] > size[1];
  return facing === 'landscape';
}

/**
 * The sheet a picture `seen` points in size (as `seenSize` gives) goes on,
 * and where on it the picture goes. Paper that fits the picture is the
 * picture's size with the margin round it, made smaller as a whole if it
 * would be bigger than a PDF page may be. On A4 or Letter the picture is
 * made as big as fits inside the margin, keeping its shape, in the middle.
 */
export function layOut(seen: Size, choices: SheetChoices): SheetLayout {
  const margin = MARGINS[choices.margin];
  const width = Math.max(seen[0], 1e-3);
  const height = Math.max(seen[1], 1e-3);
  if (choices.paper === 'fit') {
    const room = MAX_SHEET_SIDE - 2 * margin;
    const scale = Math.min(1, room / width, room / height);
    const shown: Size = [width * scale, height * scale];
    const page: Size = [
      Math.max(MIN_SHEET_SIDE, shown[0] + 2 * margin),
      Math.max(MIN_SHEET_SIDE, shown[1] + 2 * margin),
    ];
    return { page, picture: centred(page, shown) };
  }
  const page = swapped(
    PAPER_SIZES[choices.paper],
    landscape([width, height], choices.orientation),
  );
  const scale = Math.min(
    (page[0] - 2 * margin) / width,
    (page[1] - 2 * margin) / height,
  );
  return { page, picture: centred(page, [width * scale, height * scale]) };
}

/** `size` in the middle of `page`. */
const centred = (page: Size, size: Size): Place => [
  (page[0] - size[0]) / 2,
  (page[1] - size[1]) / 2,
  size[0],
  size[1],
];

/**
 * The matrix that draws a picture stored with `orientation`, turned by
 * `turn`, to fill `place` on a sheet `pageHeight` points tall. A PDF draws
 * a picture into a square one unit a side, its first row at the top; this
 * stands it the right way up, turns it, and stretches and moves it into
 * place, with y going up from the sheet's foot as a PDF counts.
 */
export function pictureMatrix(
  orientation: Orientation,
  turn: Turn,
  place: Place,
  pageHeight: number,
): Matrix {
  const [x, y, width, height] = place;
  const [m11, m12, m21, m22] = times(
    [width, 0, 0, height],
    times(TURNS[turn], UPRIGHT[orientation]),
  );
  // The square is turned about its middle, which goes to the place's.
  const middle = [x + width / 2, pageHeight - (y + height / 2)];
  return [
    m11,
    m21,
    m12,
    m22,
    middle[0] - (m11 + m12) / 2,
    middle[1] - (m21 + m22) / 2,
  ];
}

/** Where the matrix puts the point (u, v) of the unit square. */
export const mapPoint = (
  matrix: Matrix,
  u: number,
  v: number,
): readonly [number, number] => [
  matrix[0] * u + matrix[2] * v + matrix[4],
  matrix[1] * u + matrix[3] * v + matrix[5],
];

/** The longest the turns a page sends may be, as JSON. */
const MAX_TURNS_TEXT = 8 * 2_000 + 2;

const TURN_VALUES: readonly number[] = [0, 90, 180, 270];

/**
 * Each picture's turn, from what the page sent: a JSON list with one for
 * each of the `count` pictures, in the order they go. Empty is every
 * picture as it is. Null for anything else.
 */
export function readTurns(text: unknown, count: number): Turn[] | null {
  if (typeof text !== 'string' || text.length > MAX_TURNS_TEXT) return null;
  if (text.trim() === '') return Array.from({ length: count }, () => 0);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(raw) || raw.length !== count) return null;
  const turns: Turn[] = [];
  for (const turn of raw as unknown[]) {
    if (typeof turn !== 'number' || !TURN_VALUES.includes(turn)) return null;
    turns.push(turn as Turn);
  }
  return turns;
}

/** The turns as the page sends them. */
export const writeTurns = (turns: readonly Turn[]) => JSON.stringify(turns);

/** Said when the turns sent don't fit the pictures given. */
export const TURNS_UNREADABLE =
  'The pictures to save don’t match the ones open. Add them again and try once more.';

/** The main button's words: "Make PDF of 3 Pictures", or with a PDF for
 *  each picture, "Make 3 PDFs". */
export function makeLabel(count: number, each: boolean): string {
  if (each && count > 1) return `Make ${counted(count, 'PDF')}`;
  return `Make PDF of ${counted(count, 'Picture')}`;
}

/** The longest side a sheet is drawn at on the screen is taken to be when
 *  the picture's own size isn't known: about A4's, so a margin looks as it
 *  would round a page-sized picture. */
export const SHOWN_SIDE = 842;

/**
 * The sheet a picture `aspect` wide for each unit of height is shown on,
 * when only its shape is known: as if its longest side were `SHOWN_SIDE`
 * points.
 */
export function shownLayout(
  aspect: number,
  turn: Turn,
  choices: SheetChoices,
): SheetLayout {
  const shape = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  const upright: Size =
    shape >= 1
      ? [SHOWN_SIDE, SHOWN_SIDE / shape]
      : [SHOWN_SIDE * shape, SHOWN_SIDE];
  return layOut(swapped(upright, sideways(turn)), choices);
}

/** A picture the page may put on a sheet it shows: one main made small,
 *  given as a data: URL of a JPEG, PNG or WebP. */
const SHOWABLE = /^data:image\/(?:jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

/** A number as an SVG's attributes write it: short. */
const svgNumber = (value: number) => {
  const fixed = value.toFixed(2).replace(/\.?0+$/, '');
  return fixed === '-0' ? '0' : fixed;
};

/**
 * A picture of a sheet as the screen shows it, as a data: URL of an SVG:
 * white paper of `layout`'s shape with `picture` (a small one, the right
 * way up, as main makes them) in its place, turned by `turn`. Without a
 * picture, or with one that isn't a data: URL of a picture, its place is
 * grey, as a page is while it is drawn.
 */
export function sheetFace(
  layout: SheetLayout,
  turn: Turn,
  picture: string | null,
): string {
  const [width, height] = layout.page;
  const [x, y, w, h] = layout.picture;
  const n = svgNumber;
  let inside: string;
  if (picture !== null && SHOWABLE.test(picture)) {
    // Drawn about its middle, at its size before the turn.
    const [across, down] = sideways(turn) ? [h, w] : [w, h];
    inside =
      `<g transform="translate(${n(x + w / 2)} ${n(y + h / 2)}) rotate(${turn})">` +
      `<image href="${picture}" x="${n(-across / 2)}" y="${n(-down / 2)}" width="${n(across)}" height="${n(down)}" preserveAspectRatio="none"/>` +
      '</g>';
  } else {
    inside = `<rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="${n(h)}" fill="#e8e8e8"/>`;
  }
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n(width)} ${n(height)}" preserveAspectRatio="none">` +
    `<rect width="100%" height="100%" fill="#fff"/>${inside}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
