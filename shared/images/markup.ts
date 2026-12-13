// SPDX-License-Identifier: GPL-3.0-or-later
// What Mark Up Image draws on a picture, and how: the marks a page sends,
// their check, where each one's parts go, and the drawing itself as SVG.
// The page draws the same SVG over the picture as the core draws into it,
// so what is saved is what was seen. Pure, so the page, main, the image
// worker and the tests all load it: no Electron, Node or React imports.
//
// Everything is in pixels of the picture as it is seen (after its camera's
// turn), from its top left corner. Blur and cover aren't drawn: they
// replace the pixels under them, in the core, so nothing of what was there
// is left in the file.

import { type Backdrop, readBackdrop } from './backdrop';

/** A place on the picture: across, then down. */
export type Point = readonly [number, number];

/** A box on the picture: its left, top, width and height. */
export type Box = readonly [number, number, number, number];

/** A line, or a line with a head at `to`. */
export type LineMark = {
  kind: 'arrow' | 'line';
  from: Point;
  to: Point;
  colour: string;
  width: number;
};

/** A box or an oval, drawn round `box` and not filled. */
export type ShapeMark = {
  kind: 'box' | 'oval';
  box: Box;
  colour: string;
  width: number;
};

/** A line drawn by hand; a highlighter's can be seen through. */
export type StrokeMark = {
  kind: 'pen' | 'highlighter';
  points: Point[];
  colour: string;
  width: number;
};

/** Words, their first line's top left at `at`, a line for each "\n". */
export type TextMark = {
  kind: 'text';
  at: Point;
  text: string;
  colour: string;
  size: number;
};

/** A numbered step: a filled circle round `at`, `size` across. */
export type StepMark = {
  kind: 'step';
  at: Point;
  number: number;
  colour: string;
  size: number;
};

/** What is under `box` made unreadable, or covered in one colour. */
export type BlurMark = { kind: 'blur'; box: Box };
export type CoverMark = { kind: 'cover'; box: Box; colour: string };

export type Mark =
  | LineMark
  | ShapeMark
  | StrokeMark
  | TextMark
  | StepMark
  | BlurMark
  | CoverMark;

export type MarkKind = Mark['kind'];

/** The marks that replace the pixels under them, rather than being drawn. */
export type RegionMark = BlurMark | CoverMark;

/** The marks that are drawn. */
export type DrawnMark = Exclude<Mark, RegionMark>;

/**
 * One picture's marks, as a save sends them: the size of the picture they
 * were made on, the marks in the order they were made (later ones over
 * earlier ones), the part of the picture kept, or null for all of it, and
 * the backdrop put under what is kept, if any (see ./backdrop.ts). A page
 * that doesn't know backdrops leaves it out.
 */
export type MarkUp = {
  width: number;
  height: number;
  marks: Mark[];
  crop: Box | null;
  backdrop?: Backdrop | null;
};

/** What the image worker is asked to do for Mark Up Image. */
export type MarkupOp = { kind: 'markup'; work: MarkUp };

/** Every kind, in the order the page offers them. */
export const MARK_KINDS: readonly MarkKind[] = [
  'arrow',
  'line',
  'box',
  'oval',
  'pen',
  'highlighter',
  'text',
  'step',
  'blur',
  'cover',
];

// Limits. Each keeps one save within what a run takes (512 KiB) and what
// the image worker draws in good time.

/** The most marks on one picture. */
export const MOST_MARKS = 500;
/** The most points in one line drawn by hand, and in all of them. */
export const MOST_STROKE_POINTS = 4000;
export const MOST_POINTS = 20_000;
/** The most characters in one text, and lines in it, and in all the
 *  texts together: each letter is drawn as an outline of its own. */
export const MOST_TEXT = 1000;
export const MOST_LETTERS = 10_000;
export const MOST_LINES = 50;
/** How thick a line may be, in pixels. */
export const THINNEST = 1;
export const THICKEST = 200;
/** How large text may be, in pixels from one line to the next. */
export const SMALLEST_TEXT = 6;
export const LARGEST_TEXT = 1000;
/** How large a step may be across, and the numbers it may show. */
export const SMALLEST_STEP = 12;
export const LARGEST_STEP = 1000;
export const LAST_STEP = 999;
/** The longest side a picture marked up may have. */
export const LONGEST_SIDE = 65_535;
/** The narrowest a crop may be, along either side. */
export const NARROWEST_CROP = 8;

/** How far apart lines of text are, as a share of their size. */
export const LINE_HEIGHT = 1.25;
/** How see-through a highlighter's line is. */
export const HIGHLIGHTER_OPACITY = 0.4;

/** What each kind starts as, before the person changes it. */
export const DEFAULT_COLOUR = '#e5383b';
export const DEFAULT_COVER = '#000000';
export const DEFAULT_HIGHLIGHTER = '#ffd60a';

// Words.

/** What a kind is called on the page, in Undo and to a screen reader. */
export const MARK_NAMES: Readonly<Record<MarkKind, string>> = {
  arrow: 'Arrow',
  line: 'Line',
  box: 'Box',
  oval: 'Oval',
  pen: 'Pen',
  highlighter: 'Highlighter',
  text: 'Text',
  step: 'Step',
  blur: 'Blur',
  cover: 'Cover',
};

/** The line under the save button while something is blurred or covered. */
export const GONE_FOR_GOOD =
  'Blurred and covered parts are replaced in the saved copy, not hidden. Its location and other hidden details are removed too.';

/** Said by the handler when what the page sent can't be read. */
export const UNREADABLE =
  'The marks couldn’t be read. Mark the picture again, then save.';

/** Said when the picture isn't the size it was marked at. */
export const SIZE_CHANGED =
  'This picture has changed since it was marked. Open it again, then save.';

/** Why the save button is off with nothing marked or cropped. */
export const NOTHING_MARKED =
  'Mark the picture first: draw on it, add text or steps, blur or crop it, or give it a backdrop.';

/** Added to the file's name when nothing else is typed. */
export const SUFFIX = '-marked';

// Numbers.

/** A tenth of a pixel is finer than anything the page or the core draws. */
const fine = (value: number) => Math.round(value * 10) / 10;

const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

const isColour = (value: unknown): value is string =>
  typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** Whether a number of pixels is between `low` and `high`. */
const within = (value: unknown, low: number, high: number): value is number =>
  isNumber(value) && value >= low && value <= high;

/** The box `box` keeps of a picture `width` by `height`, in whole pixels,
 *  each pixel it touches taken whole; null if none of it is on the
 *  picture. */
export function pixelBox(box: Box, width: number, height: number): Box | null {
  const left = Math.max(0, Math.floor(box[0]));
  const top = Math.max(0, Math.floor(box[1]));
  const right = Math.min(width, Math.ceil(box[0] + box[2]));
  const bottom = Math.min(height, Math.ceil(box[1] + box[3]));
  if (right <= left || bottom <= top) return null;
  return [left, top, right - left, bottom - top];
}

// Checking what a page sent.

/**
 * A place from untrusted data, within a picture's own size again either
 * side of it: a mark may start off the picture, but not anywhere at all.
 */
function pointOf(value: unknown, width: number, height: number): Point | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const [x, y] = value as unknown[];
  if (!within(x, -width, width * 2) || !within(y, -height, height * 2)) {
    return null;
  }
  return [fine(x), fine(y)];
}

/** A box from untrusted data, as a point and a size, more than nothing. */
function boxOf(value: unknown, width: number, height: number): Box | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const [x, y, w, h] = value as unknown[];
  const at = pointOf([x, y], width, height);
  if (!at || !within(w, 0.1, width * 3) || !within(h, 0.1, height * 3)) {
    return null;
  }
  return [at[0], at[1], fine(w), fine(h)];
}

/** A whole number from `low` to `high`. */
const wholeIn = (value: unknown, low: number, high: number): value is number =>
  Number.isInteger(value) && within(value, low, high);

/** Text a mark may hold: lines of letters, no other control characters. */
function textOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\r\n?/g, '\n');
  if (text.trim() === '' || [...text].length > MOST_TEXT) return null;
  if (text.split('\n').length > MOST_LINES) return null;
  // Tabs become a space; other control characters and broken letters
  // are refused, as no one types them. Anything else is checked at the
  // save, where a letter no face has is refused by name.
  const plain = text.replace(/\t/g, ' ');
  if (/[\p{Cc}\p{Cs}]/u.test(plain.replace(/\n/g, ''))) return null;
  return plain;
}

/** One mark from untrusted data, or null. Blur and cover are kept to the
 *  picture, and dropped (as `false`) if none of them is on it. */
function markOf(
  value: unknown,
  width: number,
  height: number,
): Mark | false | null {
  const raw = record(value);
  if (!raw) return null;
  switch (raw.kind) {
    case 'arrow':
    case 'line': {
      const from = pointOf(raw.from, width, height);
      const to = pointOf(raw.to, width, height);
      if (!from || !to || !isColour(raw.colour)) return null;
      if (!within(raw.width, THINNEST, THICKEST)) return null;
      return {
        kind: raw.kind,
        from,
        to,
        colour: raw.colour.toLowerCase(),
        width: fine(raw.width),
      };
    }
    case 'box':
    case 'oval': {
      const box = boxOf(raw.box, width, height);
      if (!box || !isColour(raw.colour)) return null;
      if (!within(raw.width, THINNEST, THICKEST)) return null;
      return {
        kind: raw.kind,
        box,
        colour: raw.colour.toLowerCase(),
        width: fine(raw.width),
      };
    }
    case 'pen':
    case 'highlighter': {
      if (!Array.isArray(raw.points)) return null;
      const count = raw.points.length;
      if (count === 0 || count > MOST_STROKE_POINTS) return null;
      const points: Point[] = [];
      for (const one of raw.points as unknown[]) {
        const point = pointOf(one, width, height);
        if (!point) return null;
        points.push(point);
      }
      if (!isColour(raw.colour)) return null;
      if (!within(raw.width, THINNEST, THICKEST)) return null;
      return {
        kind: raw.kind,
        points,
        colour: raw.colour.toLowerCase(),
        width: fine(raw.width),
      };
    }
    case 'text': {
      const at = pointOf(raw.at, width, height);
      const text = textOf(raw.text);
      if (!at || text === null || !isColour(raw.colour)) return null;
      if (!within(raw.size, SMALLEST_TEXT, LARGEST_TEXT)) return null;
      return {
        kind: 'text',
        at,
        text,
        colour: raw.colour.toLowerCase(),
        size: fine(raw.size),
      };
    }
    case 'step': {
      const at = pointOf(raw.at, width, height);
      if (!at || !isColour(raw.colour)) return null;
      if (!wholeIn(raw.number, 1, LAST_STEP)) return null;
      if (!within(raw.size, SMALLEST_STEP, LARGEST_STEP)) return null;
      return {
        kind: 'step',
        at,
        number: raw.number,
        colour: raw.colour.toLowerCase(),
        size: fine(raw.size),
      };
    }
    case 'blur':
    case 'cover': {
      const box = boxOf(raw.box, width, height);
      if (!box) return null;
      if (raw.kind === 'cover' && !isColour(raw.colour)) return null;
      const kept = pixelBox(box, width, height);
      if (!kept) return false;
      return raw.kind === 'blur'
        ? { kind: 'blur', box: kept }
        : {
            kind: 'cover',
            box: kept,
            colour: String(raw.colour).toLowerCase(),
          };
    }
    default:
      return null;
  }
}

/** Whether `crop` keeps the whole of a picture `width` by `height`. */
export const isWholePicture = (
  crop: Box | null,
  width: number,
  height: number,
): boolean =>
  crop === null ||
  (crop[0] === 0 && crop[1] === 0 && crop[2] === width && crop[3] === height);

/**
 * What a page sent, checked whole: a picture's size, at most MOST_MARKS
 * marks of the kinds above with every number in range, and a crop at least
 * NARROWEST_CROP along each side, and a backdrop as ./backdrop.ts takes
 * one. Blur, cover and the crop are kept to the picture, in whole pixels. Null for anything else, or when nothing would
 * change: the page may be hostile, and only what a screen makes gets
 * through.
 */
export function readMarkUp(value: unknown): MarkUp | null {
  const raw = record(value);
  if (!raw) return null;
  const { width, height } = raw;
  if (!wholeIn(width, 1, LONGEST_SIDE) || !wholeIn(height, 1, LONGEST_SIDE)) {
    return null;
  }
  if (!Array.isArray(raw.marks) || raw.marks.length > MOST_MARKS) return null;
  const marks: Mark[] = [];
  let points = 0;
  let letters = 0;
  for (const one of raw.marks as unknown[]) {
    const mark = markOf(one, width, height);
    if (mark === null) return null;
    if (mark === false) continue;
    if (mark.kind === 'pen' || mark.kind === 'highlighter') {
      points += mark.points.length;
      if (points > MOST_POINTS) return null;
    }
    if (mark.kind === 'text') {
      letters += [...mark.text].length;
      if (letters > MOST_LETTERS) return null;
    }
    marks.push(mark);
  }
  let crop: Box | null = null;
  if (raw.crop !== null && raw.crop !== undefined) {
    const box = boxOf(raw.crop, width, height);
    const kept = box && pixelBox(box, width, height);
    if (!kept || kept[2] < NARROWEST_CROP || kept[3] < NARROWEST_CROP) {
      return null;
    }
    crop = isWholePicture(kept, width, height) ? null : kept;
  }
  let backdrop: Backdrop | null = null;
  if (raw.backdrop !== null && raw.backdrop !== undefined) {
    backdrop = readBackdrop(raw.backdrop);
    if (!backdrop) return null;
  }
  if (marks.length === 0 && crop === null && backdrop === null) return null;
  return { width, height, marks, crop, ...(backdrop && { backdrop }) };
}

/** What a run was sent, as text: null if it isn't marks a screen makes. */
export function readWork(text: unknown): MarkUp | null {
  if (typeof text !== 'string' || text === '' || text.length > 600_000) {
    return null;
  }
  try {
    return readMarkUp(JSON.parse(text));
  } catch {
    return null;
  }
}

/** The values a save is given: the marks as text, and the name typed. */
export const runValues = (work: MarkUp, name: string) => ({
  marks: JSON.stringify(work),
  name: name.trim(),
});

/** Why the save button is off, or '' when it can be pressed. */
export const saveReason = (work: MarkUp): string =>
  work.marks.length > 0 ||
  !isWholePicture(work.crop, work.width, work.height) ||
  Boolean(work.backdrop)
    ? ''
    : NOTHING_MARKED;

/** Whether a save replaces any pixels, so the page says what it does. */
export const replacesPixels = (marks: readonly Mark[]): boolean =>
  marks.some((mark) => mark.kind === 'blur' || mark.kind === 'cover');

// Where the parts of each mark go.

/** The head of an arrow from `from` to `to`: its tip, then its two back
 *  corners, and where the line stops so its end doesn't show past them. */
export function arrowHead(
  from: Point,
  to: Point,
  width: number,
): { points: [Point, Point, Point]; shaftEnd: Point } {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const length = Math.hypot(dx, dy);
  // A head in proportion to the line, never longer than the arrow.
  const long = Math.min(Math.max(width * 4, 12), Math.max(length, 1));
  const half = long * 0.55;
  const [ux, uy] = length > 0 ? [dx / length, dy / length] : [1, 0];
  const baseX = to[0] - ux * long;
  const baseY = to[1] - uy * long;
  const r = (n: number) => fine(n);
  return {
    points: [
      [r(to[0]), r(to[1])],
      [r(baseX - uy * half), r(baseY + ux * half)],
      [r(baseX + uy * half), r(baseY - ux * half)],
    ],
    // Half way into the head, so the line's round end is hidden in it.
    shaftEnd: [r(to[0] - ux * long * 0.5), r(to[1] - uy * long * 0.5)],
  };
}

/** How text is measured: the face's height above and below its line, as
 *  shares of its size, and each letter's width as a share of it. */
export type Measure = {
  ascent: number;
  descent: number;
  advance: (letter: string) => number;
};

/** How text is drawn as shapes: each letter's outline as SVG path data,
 *  a size of 1 across, down as positive, from where it sits on its line;
 *  null for a letter no face has. */
export type Letters = Measure & {
  capHeight: number;
  outline: (letter: string) => string | null;
};

/** Where each line of a text mark sits: its left, its baseline, its
 *  letters and its width, as a browser lays out a line of `LINE_HEIGHT`. */
export function textLines(
  mark: TextMark,
  measure: Measure,
): { x: number; baseline: number; text: string; width: number }[] {
  const { size } = mark;
  const between = LINE_HEIGHT * size;
  const leading = (between - (measure.ascent + measure.descent) * size) / 2;
  return mark.text.split('\n').map((text, i) => ({
    x: mark.at[0],
    baseline: mark.at[1] + i * between + leading + measure.ascent * size,
    text,
    width: [...text].reduce((sum, c) => sum + measure.advance(c) * size, 0),
  }));
}

/** The box a mark takes up, for finding it under the pointer and fitting
 *  a selection round it. */
export function markBox(mark: Mark, measure: Measure): Box {
  const span = (xs: number[], ys: number[], pad: number): Box => {
    const left = Math.min(...xs) - pad;
    const top = Math.min(...ys) - pad;
    return [
      left,
      top,
      Math.max(...xs) + pad - left,
      Math.max(...ys) + pad - top,
    ];
  };
  switch (mark.kind) {
    case 'arrow':
    case 'line': {
      const pad = mark.kind === 'arrow' ? Math.max(mark.width * 2.2, 6.6) : 0;
      return span(
        [mark.from[0], mark.to[0]],
        [mark.from[1], mark.to[1]],
        Math.max(pad, mark.width / 2),
      );
    }
    case 'box':
    case 'oval': {
      const [x, y, w, h] = mark.box;
      return span([x, x + w], [y, y + h], mark.width / 2);
    }
    case 'pen':
    case 'highlighter':
      return span(
        mark.points.map(([x]) => x),
        mark.points.map(([, y]) => y),
        mark.width / 2,
      );
    case 'text': {
      const lines = textLines(mark, measure);
      const wide = Math.max(0, ...lines.map((line) => line.width));
      return [
        mark.at[0],
        mark.at[1],
        wide,
        lines.length * LINE_HEIGHT * mark.size,
      ];
    }
    case 'step':
      return [
        mark.at[0] - mark.size / 2,
        mark.at[1] - mark.size / 2,
        mark.size,
        mark.size,
      ];
    case 'blur':
    case 'cover':
      return mark.box;
  }
}

/** The colour a step's number is written in on `colour`: white, as steps
 *  usually are, or black once the colour is light enough that white
 *  wouldn't stand out (yellow, light grey). */
export function onColour(colour: string): '#ffffff' | '#000000' {
  const channel = (at: number) => {
    const c = parseInt(colour.slice(at, at + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  const light = 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
  // Lighter than this, as yellows and pale greys are, white stands out
  // too little.
  return light > 0.35 ? '#000000' : '#ffffff';
}

/** The size of the squares a blurred box is first made of: large enough
 *  that words under it can't be read, and in proportion to the box up to
 *  a size that softening still takes a moment, not minutes. */
export const blurCell = (box: Box): number =>
  Math.min(64, Math.max(16, Math.ceil(Math.min(box[2], box[3]) / 4)));

/** How soft the squares are made after: most of a square. */
export const blurSoftness = (box: Box): number => blurCell(box) * 0.75;

/**
 * The marks in the order they are put on, in layers: each run of drawn
 * marks is drawn at once, and each blur or cover replaces what is under
 * it, marks drawn before it included, before anything later goes on top.
 */
export function layersOf(
  marks: readonly Mark[],
): ({ drawn: DrawnMark[] } | { region: RegionMark })[] {
  const layers: ({ drawn: DrawnMark[] } | { region: RegionMark })[] = [];
  for (const mark of marks) {
    if (mark.kind === 'blur' || mark.kind === 'cover') {
      layers.push({ region: mark });
      continue;
    }
    const last = layers.at(-1);
    if (last && 'drawn' in last) last.drawn.push(mark);
    else layers.push({ drawn: [mark] });
  }
  return layers;
}

// Drawing.

const num = (value: number) => String(fine(value));

const escaped = (text: string) =>
  text.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ]!,
  );

/** The family a page draws text in when it isn't given the outlines. */
export const TEXT_FAMILY = 'Noto Sans';

/** Letters written as shapes, each from where it sits on its line. */
function letterShapes(
  text: string,
  x: number,
  baseline: number,
  size: number,
  letters: Letters,
): string {
  let at = x;
  const shapes: string[] = [];
  for (const letter of text) {
    const outline = letters.outline(letter);
    if (outline) {
      shapes.push(
        `<path transform="translate(${num(at)} ${num(baseline)}) scale(${size})" d="${outline}"/>`,
      );
    }
    at += letters.advance(letter) * size;
  }
  return shapes.join('');
}

/** One drawn mark as SVG. Text is written as shapes when `letters` are
 *  given, and as text in `TEXT_FAMILY` when not. */
function markSvg(mark: DrawnMark, letters: Letters | null, measure: Measure) {
  const stroke = (colour: string, width: number) =>
    `fill="none" stroke="${colour}" stroke-width="${num(width)}" stroke-linecap="round" stroke-linejoin="round"`;
  switch (mark.kind) {
    case 'line':
      return `<line x1="${num(mark.from[0])}" y1="${num(mark.from[1])}" x2="${num(mark.to[0])}" y2="${num(mark.to[1])}" ${stroke(mark.colour, mark.width)}/>`;
    case 'arrow': {
      const { points, shaftEnd } = arrowHead(mark.from, mark.to, mark.width);
      const corners = points.map(([x, y]) => `${num(x)},${num(y)}`).join(' ');
      return (
        `<line x1="${num(mark.from[0])}" y1="${num(mark.from[1])}" x2="${num(shaftEnd[0])}" y2="${num(shaftEnd[1])}" ${stroke(mark.colour, mark.width)}/>` +
        `<polygon points="${corners}" fill="${mark.colour}" stroke="${mark.colour}" stroke-width="${num(Math.min(mark.width, 4))}" stroke-linejoin="round"/>`
      );
    }
    case 'box': {
      const [x, y, w, h] = mark.box;
      return `<rect x="${num(x)}" y="${num(y)}" width="${num(w)}" height="${num(h)}" ${stroke(mark.colour, mark.width)}/>`;
    }
    case 'oval': {
      const [x, y, w, h] = mark.box;
      return `<ellipse cx="${num(x + w / 2)}" cy="${num(y + h / 2)}" rx="${num(w / 2)}" ry="${num(h / 2)}" ${stroke(mark.colour, mark.width)}/>`;
    }
    case 'pen':
    case 'highlighter': {
      const see = mark.kind === 'highlighter';
      const opacity = see ? ` opacity="${HIGHLIGHTER_OPACITY}"` : '';
      if (mark.points.length === 1) {
        const [[x, y]] = mark.points;
        return `<circle cx="${num(x)}" cy="${num(y)}" r="${num(mark.width / 2)}" fill="${mark.colour}"${opacity}/>`;
      }
      const points = mark.points.map(([x, y]) => `${num(x)},${num(y)}`);
      return `<polyline points="${points.join(' ')}" ${stroke(mark.colour, mark.width)}${opacity}/>`;
    }
    case 'text': {
      const lines = textLines(mark, measure);
      if (letters) {
        return `<g fill="${mark.colour}">${lines
          .map((line) =>
            letterShapes(line.text, line.x, line.baseline, mark.size, letters),
          )
          .join('')}</g>`;
      }
      return `<g fill="${mark.colour}" font-family="${TEXT_FAMILY}" font-size="${num(mark.size)}" style="font-kerning:none" xml:space="preserve">${lines
        .map(
          (line) =>
            `<text x="${num(line.x)}" y="${num(line.baseline)}">${escaped(line.text)}</text>`,
        )
        .join('')}</g>`;
    }
    case 'step': {
      const [cx, cy] = mark.at;
      const label = String(mark.number);
      // The number's size: a little smaller for each digit it has.
      const size =
        mark.size * (label.length === 1 ? 0.6 : label.length === 2 ? 0.5 : 0.4);
      const wide = [...label].reduce(
        (sum, c) => sum + measure.advance(c) * size,
        0,
      );
      const capHeight = letters?.capHeight ?? 0.714;
      const x = cx - wide / 2;
      const baseline = cy + (capHeight * size) / 2;
      const ink = onColour(mark.colour);
      const circle = `<circle cx="${num(cx)}" cy="${num(cy)}" r="${num(mark.size / 2)}" fill="${mark.colour}"/>`;
      const number = letters
        ? `<g fill="${ink}">${letterShapes(label, x, baseline, size, letters)}</g>`
        : `<text x="${num(x)}" y="${num(baseline)}" fill="${ink}" font-family="${TEXT_FAMILY}" font-size="${num(size)}" style="font-kerning:none">${label}</text>`;
      return circle + number;
    }
  }
}

/**
 * The drawn marks as one SVG the picture's size, to lay over it; or, with
 * `part`, only that part of the picture, to lay over it there. The core
 * gives `letters`, so text is shapes and no font on the Mac is needed; a
 * page may leave them out and give only `measure`, and its text is drawn
 * in Noto Sans at the same places.
 */
export function markupSvg(
  width: number,
  height: number,
  marks: readonly DrawnMark[],
  letters: Letters | null,
  measure: Measure | null = letters,
  part: Box = [0, 0, width, height],
): string {
  const sized = measure ?? {
    ascent: 1.069,
    descent: 0.293,
    advance: () => 0.6,
  };
  const body = marks.map((mark) => markSvg(mark, letters, sized)).join('');
  const [x, y, w, h] = part;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="${x} ${y} ${w} ${h}">${body}</svg>`;
}

/** Each letter of the text marks, once: what must have a face before a
 *  save. */
export function lettersUsed(marks: readonly Mark[]): string[] {
  const used = new Set<string>();
  for (const mark of marks) {
    if (mark.kind === 'text') {
      for (const c of mark.text) if (c !== '\n') used.add(c);
    } else if (mark.kind === 'step') {
      for (const c of String(mark.number)) used.add(c);
    }
  }
  return [...used];
}
