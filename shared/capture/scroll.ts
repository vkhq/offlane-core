// SPDX-License-Identifier: GPL-3.0-or-later
// Capture Scrolling Area: the person picks an area, then scrolls it, or
// lets Offlane scroll it, while the Mac helper takes a picture of the area
// each time it changes. Here is everything about joining those pictures
// into one long one that needs no disk or screen: what each row of a
// picture looks like, how far the area scrolled between two pictures,
// which bars stay put at its top and bottom, and which rows of which
// picture make up the long one.
//
// Pictures are compared by their rows, each cut into a few bands across
// and the grey of each band averaged: enough to tell rows apart, and small
// enough to compare thousands of them as each picture comes. Rows that are
// one plain colour say nothing about where they are, so only rows with
// something in them count towards a match. Where two pictures can't be
// joined without doubt (scrolled too far between them, or rows that repeat
// so a join could be in more than one place) joining stops, and what was
// joined until then is kept.
//
// Pure: no Electron, Node or React here.

/** The bands each row is cut into across. */
export const BANDS = 32;

/** How far apart, on average over its bands, two rows may be and still be
 *  the same row: room for the little a screen's colours can wander. */
const ROW_TOLERANCE = 3;

/** How much a row must hold to count towards a match: the darkest and
 *  lightest of its bands this far apart, or the row this far from the one
 *  above it (a rule across the whole width). */
const INFORMATIVE = 6;

/** The share of the rows with something in them that must match for a
 *  join to be believed: what is left over is room for a moving picture. */
export const MIN_MATCH = 0.6;

/** The share that will do where the join is where Offlane itself
 *  scrolled: the scrolling is evidence too, and a video can take much of
 *  what two pictures share. */
const HINTED_MATCH = 0.4;

/** How close a second join may come to the best before the two can't be
 *  told apart. */
const AMBIGUOUS = 0.05;

/** The fewest rows two pictures must share to be joined: a tenth of the
 *  part that moves, and never fewer than this. */
const MIN_OVERLAP_ROWS = 16;

/** The fewest rows with something in them that a join is judged on. */
const MIN_EVIDENCE = 8;

/** A row seen more often than this in one picture isn't used to suggest
 *  joins: it would only suggest them everywhere. */
const MAX_REPEATS = 48;

/** How many suggested joins are looked at closely. */
const CANDIDATES = 8;

/** The tallest picture the helper may send, in pixels. */
export const MAX_FRAME_ROWS = 8192;

/** The widest, in pixels. */
export const MAX_FRAME_COLUMNS = 16_384;

/** The tallest long picture made, in pixels: past it, joining stops and
 *  what there is, cut to this, is kept. */
export const MAX_LONG_ROWS = 40_000;

/** The most pixels in a long picture, so one wide area can't make one too
 *  large to write. */
export const MAX_LONG_PIXELS = 80_000_000;

/** The most pictures one capture may be made from. */
export const MAX_FRAMES = 2000;

/** The longest a scrolling capture may go on, after which it finishes by
 *  itself. */
export const MAX_SCROLL_MS = 10 * 60_000;

/** A picture's rows as bands of grey: `rows[r * BANDS + b]` is band `b` of
 *  row `r`. */
export interface Signature {
  width: number;
  height: number;
  rows: Uint8Array;
}

/**
 * The signature of a picture given as one byte of grey for each pixel,
 * row after row. Each band is the average of its pixels; where the width
 * doesn't divide evenly, the bands differ by a pixel at most.
 */
export function signatureOf(
  grey: Uint8Array,
  width: number,
  height: number,
): Signature {
  if (grey.length < width * height) throw new Error('Too few pixels');
  const rows = new Uint8Array(height * BANDS);
  const edges: number[] = [];
  for (let b = 0; b <= BANDS; b++) edges.push(Math.round((b * width) / BANDS));
  for (let y = 0; y < height; y++) {
    const at = y * width;
    for (let b = 0; b < BANDS; b++) {
      // A band narrower than a pixel takes the pixel it falls on.
      const from = Math.min(edges[b], width - 1);
      const to = Math.min(width, Math.max(edges[b + 1], from + 1));
      let sum = 0;
      for (let x = from; x < to; x++) sum += grey[at + x];
      rows[y * BANDS + b] = Math.round(sum / (to - from));
    }
  }
  return { width, height, rows };
}

/** How far apart row `i` of `a` and row `j` of `b` are: the average
 *  difference of their bands. */
function rowDistance(a: Uint8Array, i: number, b: Uint8Array, j: number) {
  let sum = 0;
  const ai = i * BANDS;
  const bj = j * BANDS;
  for (let k = 0; k < BANDS; k++) sum += Math.abs(a[ai + k] - b[bj + k]);
  return sum / BANDS;
}

const sameRow = (a: Uint8Array, i: number, b: Uint8Array, j: number) =>
  rowDistance(a, i, b, j) <= ROW_TOLERANCE;

/** Which rows hold something: not one plain colour across, or unlike the
 *  row above. */
export function informativeRows(signature: Signature): Uint8Array {
  const { rows, height } = signature;
  const marks = new Uint8Array(height);
  for (let y = 0; y < height; y++) {
    let low = 255;
    let high = 0;
    for (let k = 0; k < BANDS; k++) {
      const v = rows[y * BANDS + k];
      if (v < low) low = v;
      if (v > high) high = v;
    }
    const edge = y > 0 && rowDistance(rows, y, rows, y - 1) >= INFORMATIVE;
    marks[y] = high - low >= INFORMATIVE || edge ? 1 : 0;
  }
  return marks;
}

/** A row's key for suggesting joins: its bands, a little coarser, so a
 *  row matches itself however it is drawn. */
function rowKey(rows: Uint8Array, y: number): string {
  let key = '';
  for (let k = 0; k < BANDS; k++) {
    key += String.fromCharCode(65 + (rows[y * BANDS + k] >> 3));
  }
  return key;
}

/** How two pictures in a row are joined. `dy` is how far the area
 *  scrolled, in pixels: row `r` of the later picture shows what row
 *  `r + dy` of the earlier one did, so it is more than 0 going down.
 *  `top` and `bottom` are the rows of bars that stayed put. */
export type Join =
  /** Nothing moved, or only something in place (a video playing). */
  | { kind: 'same' }
  | { kind: 'moved'; dy: number; top: number; bottom: number }
  /** They can't be joined without doubt. */
  | { kind: 'unsure' };

/** The share of the informative rows of `next` in rows [from, to) that
 *  match `prev` `dy` rows further on, and how many were judged; rows of
 *  `prev` outside [from, to) aren't used. */
function score(
  prev: Signature,
  next: Signature,
  marks: Uint8Array,
  dy: number,
  from: number,
  to: number,
): { share: number; judged: number; overlap: number } {
  const start = Math.max(from, from - dy);
  const end = Math.min(to, to - dy);
  let judged = 0;
  let matched = 0;
  for (let r = start; r < end; r++) {
    if (!marks[r]) continue;
    judged += 1;
    if (sameRow(next.rows, r, prev.rows, r + dy)) matched += 1;
  }
  return {
    share: judged === 0 ? 0 : matched / judged,
    judged,
    overlap: Math.max(0, end - start),
  };
}

/** The rows at the top (or bottom) that are the same in both pictures,
 *  ending at the last of them that holds something: plain rows past a bar
 *  may be page that scrolled. */
function stillRows(
  prev: Signature,
  next: Signature,
  marks: Uint8Array,
  fromTop: boolean,
): number {
  const { height } = next;
  let count = 0;
  let kept = 0;
  while (count < height) {
    const y = fromTop ? count : height - 1 - count;
    if (!sameRow(prev.rows, y, next.rows, y)) break;
    count += 1;
    if (marks[y]) kept = count;
  }
  return kept;
}

/**
 * How `next` joins on to `prev`: the same, moved by some rows, or not
 * without doubt. `hint` is how far Offlane itself scrolled between them,
 * in pixels, where it did: it settles which of two equally good joins is
 * right where rows repeat.
 */
export function joinFrames(
  prev: Signature,
  next: Signature,
  hint: number | null = null,
): Join {
  if (prev.width !== next.width || prev.height !== next.height) {
    return { kind: 'unsure' };
  }
  const { height } = next;
  const marks = informativeRows(next);

  // Nothing scrolled where nothing changed, or where most of what is
  // there is where it was: something moving in place, such as a video.
  if (!differs(prev, next)) return { kind: 'same' };
  const still = score(prev, next, marks, 0, 0, height);
  if (still.judged >= MIN_EVIDENCE && still.share >= MIN_MATCH) {
    return { kind: 'same' };
  }

  let top = stillRows(prev, next, marks, true);
  let bottom = stillRows(prev, next, marks, false);
  // Bars never take most of the area: past that, what stayed is page.
  if (top + bottom > height / 2) {
    top = Math.min(top, Math.floor(height / 4));
    bottom = Math.min(bottom, Math.floor(height / 4));
  }
  const from = top;
  const to = height - bottom;
  const band = to - from;
  const least = Math.max(MIN_OVERLAP_ROWS, Math.ceil(band / 10));
  if (band <= least) return { kind: 'unsure' };

  // Joins suggested by rows seen in both, counted.
  const prevMarks = informativeRows(prev);
  const seen = new Map<string, number[]>();
  for (let y = from; y < to; y++) {
    if (!prevMarks[y]) continue;
    const key = rowKey(prev.rows, y);
    const list = seen.get(key);
    if (!list) seen.set(key, [y]);
    else if (list.length <= MAX_REPEATS) list.push(y);
  }
  const votes = new Map<number, number>();
  for (let r = from; r < to; r++) {
    if (!marks[r]) continue;
    const list = seen.get(rowKey(next.rows, r));
    if (!list || list.length > MAX_REPEATS) continue;
    for (const y of list) {
      const dy = y - r;
      if (dy === 0 || Math.abs(dy) > band - least) continue;
      votes.set(dy, (votes.get(dy) ?? 0) + 1);
    }
  }
  if (hint !== null && hint !== 0 && Math.abs(hint) <= band - least) {
    // Where Offlane scrolled is always looked at, and a little either side,
    // as a page may round what it was asked to scroll.
    for (let d = -2; d <= 2; d++) {
      const dy = Math.round(hint) + d;
      if (dy !== 0) votes.set(dy, (votes.get(dy) ?? 0) + 0.5);
    }
  }
  const suggested = [...votes.entries()]
    .sort((a, b) => b[1] - a[1] || Math.abs(a[0]) - Math.abs(b[0]))
    .slice(0, CANDIDATES)
    .map(([dy]) => dy);

  const hinted = (dy: number) => hint !== null && Math.abs(dy - hint) <= 2;
  const judged = suggested
    .map((dy) => ({ dy, ...score(prev, next, marks, dy, from, to) }))
    .filter(
      (one) =>
        one.overlap >= least &&
        one.judged >= MIN_EVIDENCE &&
        one.share >= (hinted(one.dy) ? HINTED_MATCH : MIN_MATCH),
    )
    .sort((a, b) => b.share - a.share || b.judged - a.judged);
  if (judged.length === 0) return { kind: 'unsure' };
  const best = judged[0];
  const rivals = judged.filter(
    (one) =>
      Math.abs(one.dy - best.dy) >= 2 && one.share >= best.share - AMBIGUOUS,
  );
  if (rivals.length === 0) return { kind: 'moved', dy: best.dy, top, bottom };
  if (hint === null) return { kind: 'unsure' };
  // Rows that repeat: the join nearest where Offlane scrolled, if it is
  // clearly nearer than any other.
  const near = [best, ...rivals].sort(
    (a, b) => Math.abs(a.dy - hint) - Math.abs(b.dy - hint),
  );
  const gap = Math.abs(near[1].dy - hint) - Math.abs(near[0].dy - hint);
  if (gap < 4) return { kind: 'unsure' };
  return { kind: 'moved', dy: near[0].dy, top, bottom };
}

/** Whether any row of two pictures of one size differs. */
function differs(a: Signature, b: Signature): boolean {
  for (let y = 0; y < a.height; y++) {
    if (!sameRow(a.rows, y, b.rows, y)) return true;
  }
  return false;
}

/** Rows [from, from + rows) of picture `frame`, put `at` rows down the
 *  long picture. */
export interface Strip {
  frame: number;
  from: number;
  rows: number;
  at: number;
}

/** Why joining stopped before the person finished: a join that couldn't
 *  be trusted, or the long picture at its largest. */
export type ScrollStop = 'unsure' | 'longest';

/** What became of a picture given to the joiner. */
export type Added =
  /** The first picture, or one that adds rows: keep its file. */
  | { kind: 'kept' }
  /** Nothing new in it: its file can go. */
  | { kind: 'unused' }
  /** Joining stopped at it; it isn't in the long picture. */
  | { kind: 'stopped'; why: ScrollStop };

interface Placed {
  frame: number;
  /** Where its first row is, down the page, from the first picture's. */
  at: number;
  top: number;
  bottom: number;
}

/**
 * Joins pictures one by one, as they come, into the plan of a long one:
 * the first picture whole but for any bar at its bottom, then the rows
 * each later one adds below, and at the end the bar at the bottom once.
 * A bar at the top is in the first picture, and never again, as rows are
 * only ever added below what is there. Scrolling back up adds nothing.
 */
export class ScrollJoiner {
  private frames: Signature[] = [];
  private placed: Placed[] = [];
  /** Where the page is joined down to, from the first picture's top. */
  private reach = 0;
  private stopped: ScrollStop | null = null;
  private strips: Strip[] = [];
  /** The last picture placed, joined or not, to join the next on to. */
  private last: { signature: Signature; at: number; frame: number } | null =
    null;

  /** Why joining stopped, if it did. */
  get stop(): ScrollStop | null {
    return this.stopped;
  }

  get width(): number {
    return this.frames[0]?.width ?? 0;
  }

  /** How many pictures are in the long one. */
  get used(): number {
    return new Set(this.strips.map((strip) => strip.frame)).size;
  }

  /** Gives the next picture, numbered `frame`, with how far Offlane
   *  scrolled since the one before, where it did. */
  add(frame: number, signature: Signature, hint: number | null = null): Added {
    if (this.stopped) return { kind: 'stopped', why: this.stopped };
    if (!this.last) {
      if (signature.width * signature.height <= 0) {
        return this.halt('unsure');
      }
      this.frames[frame] = signature;
      this.last = { signature, at: 0, frame };
      this.placed.push({ frame, at: 0, top: 0, bottom: 0 });
      this.reach = signature.height;
      this.strips = [{ frame, from: 0, rows: signature.height, at: 0 }];
      if (this.overSize()) return this.halt('longest');
      return { kind: 'kept' };
    }
    const join = joinFrames(this.last.signature, signature, hint);
    if (join.kind === 'unsure') return this.halt('unsure');
    if (join.kind === 'same') {
      // Joined on to from now on, as what moves in place moves on.
      this.last = { ...this.last, signature, frame };
      return { kind: 'unused' };
    }
    const at = this.last.at + join.dy;
    this.last = { signature, at, frame };
    const first = this.placed[0];
    if (this.placed.length === 1) {
      // The first join is the first time its bottom bar can be seen.
      first.bottom = join.bottom;
      this.reach = signature.height - join.bottom;
      this.strips[0].rows = this.reach;
    }
    const end = at + signature.height - join.bottom;
    if (end <= this.reach) return { kind: 'unused' };
    const from = this.reach - at;
    if (from < join.top) return this.halt('unsure');
    this.frames[frame] = signature;
    this.placed.push({ frame, at, top: join.top, bottom: join.bottom });
    this.strips.push({
      frame,
      from,
      rows: end - this.reach,
      at: this.reach,
    });
    this.reach = end;
    if (this.overSize()) {
      this.trim();
      return this.halt('longest');
    }
    return { kind: 'kept' };
  }

  /** Stops joining from outside: too many pictures, or too long. */
  end(why: ScrollStop): void {
    this.stopped ??= why;
  }

  private halt(why: ScrollStop): Added {
    this.stopped = why;
    return { kind: 'stopped', why };
  }

  /** The bar at the bottom, taken once from the last picture that added
   *  rows. */
  private footer(): Strip | null {
    const last = this.placed[this.placed.length - 1];
    if (!last || last.bottom <= 0) return null;
    const height = this.frames[last.frame].height;
    return {
      frame: last.frame,
      from: height - last.bottom,
      rows: last.bottom,
      at: this.reach,
    };
  }

  /** How tall the long picture is so far, in pixels. */
  get height(): number {
    if (this.strips.length === 0) return 0;
    return this.reach + (this.footer()?.rows ?? 0);
  }

  private overSize(): boolean {
    return (
      this.height > MAX_LONG_ROWS || this.height * this.width > MAX_LONG_PIXELS
    );
  }

  /** Cuts the last rows added so the long picture fits, keeping at least
   *  a row of the first picture. */
  private trim(): void {
    const most = Math.min(
      MAX_LONG_ROWS,
      Math.floor(MAX_LONG_PIXELS / Math.max(1, this.width)),
    );
    let over = this.height - most;
    while (over > 0) {
      const last = this.strips[this.strips.length - 1];
      const cut = Math.min(
        over,
        last.rows - (this.strips.length === 1 ? 1 : 0),
      );
      if (cut <= 0) break;
      last.rows -= cut;
      this.reach -= cut;
      over -= cut;
      if (last.rows === 0) {
        this.strips.pop();
        this.placed.pop();
      }
    }
  }

  /** The strips of the long picture, top to bottom; empty before the
   *  first picture. */
  plan(): Strip[] {
    const footer = this.footer();
    return [
      ...this.strips.map((strip) => ({ ...strip })),
      ...(footer ? [footer] : []),
    ];
  }

  /** The pictures the plan uses, whose files must be kept. */
  frameNumbers(): number[] {
    return [...new Set(this.plan().map((strip) => strip.frame))];
  }
}

/** The name the helper gives picture `seq` of a scrolling capture, in the
 *  folder the core made for it. */
export const scrollFrameName = (seq: number) => `frame-${seq}.png`;

/** How a scrolling capture is getting on, as told to the app as it grows:
 *  the long picture's size so far in pixels, and how many pictures were
 *  taken. */
export interface ScrollProgress {
  width: number;
  height: number;
  frames: number;
  /** Set once Offlane needs Accessibility to scroll for the person. */
  needs?: 'accessibility';
}

/** Told to those holding the launcher scope as a scrolling capture
 *  grows. */
export const SCROLL_TOPIC = 'capture:scrolling';

/** What the person is told where a scrolling capture stopped by itself. */
export const SCROLL_WORDS = {
  unsure: 'Kept what joined cleanly. Scroll more slowly to take more',
  longest: 'Kept as much as one picture can hold',
  allowScroll: 'Allow Offlane in Accessibility to let it scroll',
} as const;

/** What the helper is sent for a scrolling capture: the area, as an area
 *  capture is taken; the folder the core made for its pictures; and the
 *  apps whose windows are never in them. */
export interface ScrollRequest {
  display: number;
  rect: [number, number, number, number];
  folder: string;
  leaveOut: string[];
}

/** What the helper tells of a scrolling capture, line by line. */
export type ScrollLine =
  /** The area is shown, with the name of the app in it, where known. */
  | { type: 'shown'; app: string | null }
  /** Picture `seq` (from 0, one more each time) is written in the folder
   *  as scrollFrameName(seq): its size in pixels, the display's pixels per
   *  point, and how far Offlane scrolled the area since the picture before,
   *  in pixels, down being more than 0, or null where it didn't. */
  | {
      type: 'frame';
      seq: number;
      width: number;
      height: number;
      scale: number;
      scrolled: number | null;
    }
  /** The person pressed Done. */
  | { type: 'finish' }
  /** The person pressed Cancel, or Esc. */
  | { type: 'cancel' }
  /** Offlane scrolled, and nothing moved: the end of what can scroll. */
  | { type: 'bottom' }
  /** The person asked Offlane to scroll, and macOS doesn't let it. */
  | { type: 'scroll-refused' };
