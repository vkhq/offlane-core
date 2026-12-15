// The work main asks of a PDF job worker, and its check. Each side checks
// what it gets, as anything that crosses between processes may have been
// made by something hostile: main checks a job before it starts a worker
// for it, and the worker checks it again before it touches a file. What a
// check gives back is built afresh, so nothing else that came with it
// (other keys, a changed prototype) goes any further.
//
// Passwords never travel in a job: they go beside it, as its secrets, so a
// job can be shown, logged or kept without one ever going with it.
//
// No Electron, Node, React or engine imports, so the page, main, the worker
// and the unit tests all load it.
import { MAX_TARGET, MIN_TARGET } from './compress';
import { BOOK_FORMATS, type BookFormat } from './convert';
import { type MetadataChoice, checkChoice } from './metadata';
import { type PageWidth, pageWidths } from './pageUrl';
import { type PagePlan, parsePlan } from './plan';
import { type SearchPage, checkSearchPages } from './searchable';
import { type Stamp, checkStamp } from './stamp';
import type { Turn } from './types';

/** How much a picture is let down when a PDF is made smaller: pictures go
 *  to at most `dpi` dots an inch, at JPEG `quality`. */
export interface CompressPreset {
  dpi: number;
  quality: number;
}

/** What a locked PDF allows anyone who opens it to do. */
export interface Limits {
  print: boolean;
  copy: boolean;
  edit: boolean;
}

/** How pictures are laid on sheets when they are made into a PDF: the
 *  paper, the space around each picture, which way up the paper goes, and
 *  each picture's turn, by its place in the job's inputs. */
export interface SheetPlan {
  paper: 'fit' | 'a4' | 'letter';
  margin: 'none' | 'small' | 'large';
  /** Which way up A4 or Letter goes: `auto`, the default, the way each
   *  picture is. Paper that fits its picture already is. */
  orientation?: 'auto' | 'portrait' | 'landscape';
  turns: Turn[];
}

/** A place on a page as it is seen, in points from its top left corner. */
export type Box = readonly [
  x: number,
  y: number,
  width: number,
  height: number,
];

/** The colours typed text can be: as ink is, black or a ballpoint's blue. */
export type TextColour = 'black' | 'blue';

/** Each colour's red, green and blue, from 0 to 255: the blue is the one
 *  a signature is drawn in, so a date beside one matches it. */
export const TEXT_RGB: Record<TextColour, readonly [number, number, number]> = {
  black: [0, 0, 0],
  blue: [0x19, 0x3c, 0xb8],
};

/** Something put on a page: a picture (a signature, made by main as a PNG
 *  file), a line of text, or a tick or cross. Pages are counted from 0.
 *  Text with no colour is black. */
export type Placed =
  | { kind: 'picture'; page: number; box: Box; file: string }
  | {
      kind: 'text';
      page: number;
      box: Box;
      text: string;
      size: number;
      colour?: TextColour;
    }
  | { kind: 'tick' | 'cross'; page: number; box: Box };

/** A place on a page to redact, on the page as it is seen. Pages are
 *  counted from 0. */
export interface RedactMark {
  page: number;
  box: Box;
}
/** The smallest side a page is cropped to, in points: a sliver no app
 *  could show is never what was meant. */
export const MIN_CROP = 4;

/** A form field's new value, by the field's full name. */
export interface FieldValue {
  name: string;
  value: string | boolean | string[];
}

export type PdfJob =
  | {
      kind: 'pages';
      inputs: string[];
      plan: PagePlan;
      keep: { outline: boolean; perFile: boolean; fields: boolean };
    }
  | {
      kind: 'compress';
      input: string;
      preset: CompressPreset;
      /** If given, the file is to be under this many bytes: presets are
       *  tried from the best looking down until one is. */
      target?: number;
    }
  | {
      kind: 'pictures';
      input: string;
      pages: number[];
      format: 'png' | 'jpeg' | 'webp';
      dpi: number;
      quality: number;
    }
  | { kind: 'from-pictures'; inputs: string[]; sheets: SheetPlan }
  | { kind: 'lock'; input: string; limits: Limits }
  | {
      kind: 'unlock';
      input: string;
      /** The person said the PDF is theirs to change, so its limits go
       *  too even without the owner password. */
      mine?: boolean;
    }
  | {
      kind: 'place';
      input: string;
      things: Placed[];
      fields: FieldValue[];
      flatten: boolean;
    }
  | {
      /** Page numbers, or a watermark, written on the pages (see
       *  stamp.ts). A picture watermark is a PNG main made for the job,
       *  beside it: its words are then empty. */
      kind: 'stamp';
      input: string;
      stamp: Stamp;
      picture?: string;
    }
  | {
      /** Each of `pages` (from 0) shows only the part of it inside `box`,
       *  a place on the page as it is seen; what is outside is hidden, not
       *  removed. On a page smaller than the box, the part of the box on
       *  the page is kept. */
      kind: 'crop';
      input: string;
      pages: number[];
      box: Box;
    }
  | {
      /** What each preset would likely make of a PDF, without making it. */
      kind: 'compress-estimate';
      input: string;
      presets: CompressPreset[];
    }
  | {
      /** One page as it is and as a preset would make it, both drawn
       *  `width` pixels wide, so the two can be set side by side. */
      kind: 'compress-compare';
      input: string;
      page: number;
      preset: CompressPreset;
      width: PageWidth;
    }
  | {
      /** A copy with everything under each mark gone for good: its text,
       *  pictures and lines, and the words it held from everywhere else
       *  in the file. */
      kind: 'redact';
      input: string;
      marks: RedactMark[];
    }
  | {
      /** A copy without the metadata chosen, and without the earlier
       *  versions the file keeps. */
      kind: 'remove-metadata';
      input: string;
      choice: MetadataChoice;
    }
  | {
      /** Each of `pages` (from 0) drawn as a PNG for text recognition to
       *  read, at the resolution `textScale` gives it, named by
       *  `textPictureName`. Nothing is saved for the person: the pictures
       *  are read, then deleted. */
      kind: 'render-for-text';
      input: string;
      pages: number[];
    }
  | {
      /** A copy with the text recognized on each of `pages` written into
       *  it, unseen, where it was read (see searchable.ts), so it can be
       *  selected and searched while it looks the same. */
      kind: 'searchable';
      input: string;
      pages: SearchPage[];
    }
  | {
      /** A book, comic or other document the engine opens, made into a
       *  PDF of all its pages. Where its words flow, as an EPUB's do, they
       *  are laid out on `paper`; fixed pages keep their own size. */
      kind: 'from-book';
      input: string;
      format: BookFormat;
      paper: 'a4' | 'letter';
    }
  | {
      /** A Markdown file written as a page of HTML in the job's folder,
       *  with the pictures it shows from beside it, for the printer. */
      kind: 'page-from-markdown';
      input: string;
    }
  | {
      /** An HTML page copied into the job's folder with the files beside
       *  it that it uses, for the printer. */
      kind: 'page-from-html';
      input: string;
    };

export type PdfJobKind = PdfJob['kind'];

/** Every kind of job, in the order they are listed above. */
export const JOB_KINDS: readonly PdfJobKind[] = [
  'pages',
  'compress',
  'pictures',
  'from-pictures',
  'lock',
  'unlock',
  'place',
  'crop',
  'stamp',
  'compress-estimate',
  'compress-compare',
  'redact',
  'remove-metadata',
  'render-for-text',
  'searchable',
  'from-book',
  'page-from-markdown',
  'page-from-html',
];

/** The passwords a job needs, beside it: those that open its inputs, by
 *  their place in the job (an empty one where an input has none), and the
 *  one it sets. */
export interface JobSecrets {
  open?: string[];
  set?: string;
}

/** The most files one job may read. */
export const MAX_JOB_INPUTS = 2_000;
/** The most pages one job may name, as a plan may make. */
export const MAX_JOB_PAGES = 20_000;
/** The most things one job may put on pages, and fields it may fill in. */
export const MAX_PLACED = 2_000;
export const MAX_FIELDS = 5_000;
/** The most places one job may redact. */
export const MAX_MARKS = 5_000;
/** The longest a path may be, as macOS allows. */
export const MAX_PATH = 4_096;
/** A PDF password may be at most 127 bytes once written as UTF-8. */
export const MAX_PASSWORD_BYTES = 127;

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const isIndex = (value: unknown, below: number): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 0 &&
  value < below;

const isWhole = (value: unknown, low: number, high: number): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= low &&
  value <= high;

const isFlag = (value: unknown): value is boolean => typeof value === 'boolean';

const oneOf = <T extends string>(
  value: unknown,
  choices: readonly T[],
): value is T => typeof value === 'string' && choices.includes(value as T);

const TURNS: readonly number[] = [0, 90, 180, 270];

/**
 * An absolute path of reasonable length with nothing a program could
 * misread in it: no NUL, no `.` or `..` part, no empty part and no slash at
 * the end. The same as Node's `path.normalize(p) === p` for an absolute
 * path, without needing Node.
 */
export function isJobPath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  if (value.length < 2 || value.length > MAX_PATH) return false;
  if (!value.startsWith('/') || value.includes('\0')) return false;
  return value
    .slice(1)
    .split('/')
    .every((part) => part !== '' && part !== '.' && part !== '..');
}

/** A list of `low` to `high` paths, or null. */
function paths(raw: unknown, low: number, high: number): string[] | null {
  if (!Array.isArray(raw) || raw.length < low || raw.length > high) {
    return null;
  }
  const checked: string[] = [];
  for (const item of raw as unknown[]) {
    if (!isJobPath(item)) return null;
    checked.push(item);
  }
  return checked;
}

/** A side or a place on a page, in points: PDFs allow up to 14,400. */
const isPoints = (value: unknown, low: number): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= low &&
  value <= 14_400;

function box(raw: unknown): Box | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const [x, y, width, height] = raw as unknown[];
  if (!isPoints(x, -14_400) || !isPoints(y, -14_400)) return null;
  if (!isPoints(width, 0.1) || !isPoints(height, 0.1)) return null;
  return [x, y, width, height];
}

/** Whether a value is one of the colours text can be. */
export const isTextColour = (value: unknown): value is TextColour =>
  value === 'black' || value === 'blue';

function placed(raw: unknown): Placed | null {
  const thing = record(raw);
  if (!thing || !isIndex(thing.page, MAX_JOB_PAGES)) return null;
  const where = box(thing.box);
  if (!where) return null;
  const page = thing.page;
  switch (thing.kind) {
    case 'picture':
      return isJobPath(thing.file)
        ? { kind: 'picture', page, box: where, file: thing.file }
        : null;
    case 'text': {
      if (
        typeof thing.text !== 'string' ||
        thing.text.length > 2_000 ||
        typeof thing.size !== 'number' ||
        !Number.isFinite(thing.size) ||
        thing.size < 4 ||
        thing.size > 144
      ) {
        return null;
      }
      const text = {
        kind: 'text',
        page,
        box: where,
        text: thing.text,
      } as const;
      if (thing.colour === undefined) return { ...text, size: thing.size };
      return isTextColour(thing.colour)
        ? { ...text, size: thing.size, colour: thing.colour }
        : null;
    }
    case 'tick':
    case 'cross':
      return { kind: thing.kind, page, box: where };
    default:
      return null;
  }
}

function redactMark(raw: unknown): RedactMark | null {
  const mark = record(raw);
  if (!mark || !isIndex(mark.page, MAX_JOB_PAGES)) return null;
  const where = box(mark.box);
  return where ? { page: mark.page, box: where } : null;
}

function fieldValue(raw: unknown): FieldValue | null {
  const field = record(raw);
  if (!field) return null;
  const { name, value } = field;
  if (typeof name !== 'string' || name.length < 1 || name.length > 1_000) {
    return null;
  }
  if (isFlag(value)) return { name, value };
  if (typeof value === 'string') {
    return value.length <= 10_000 ? { name, value } : null;
  }
  if (Array.isArray(value) && value.length <= 100) {
    const chosen: string[] = [];
    for (const item of value as unknown[]) {
      if (typeof item !== 'string' || item.length > 1_000) return null;
      chosen.push(item);
    }
    return { name, value: chosen };
  }
  return null;
}

function list<T>(
  raw: unknown,
  most: number,
  check: (item: unknown) => T | null,
): T[] | null {
  if (!Array.isArray(raw) || raw.length > most) return null;
  const checked: T[] = [];
  for (const item of raw as unknown[]) {
    const one = check(item);
    if (one === null) return null;
    checked.push(one);
  }
  return checked;
}

function sheets(raw: unknown, files: number): SheetPlan | null {
  const plan = record(raw);
  if (!plan) return null;
  if (!oneOf(plan.paper, ['fit', 'a4', 'letter'] as const)) return null;
  if (!oneOf(plan.margin, ['none', 'small', 'large'] as const)) return null;
  const { orientation } = plan;
  if (
    orientation !== undefined &&
    !oneOf(orientation, ['auto', 'portrait', 'landscape'] as const)
  ) {
    return null;
  }
  if (!Array.isArray(plan.turns) || plan.turns.length !== files) return null;
  const turns: Turn[] = [];
  for (const turn of plan.turns as unknown[]) {
    if (typeof turn !== 'number' || !TURNS.includes(turn)) return null;
    turns.push(turn as Turn);
  }
  return {
    paper: plan.paper,
    margin: plan.margin,
    ...(orientation !== undefined && { orientation }),
    turns,
  };
}

/** The most presets one estimate may weigh. */
export const MAX_ESTIMATE_PRESETS = 4;

function presetOf(raw: unknown): CompressPreset | null {
  const preset = record(raw);
  if (!preset) return null;
  const { dpi, quality } = preset;
  return isWhole(dpi, 36, 600) && isWhole(quality, 1, 100)
    ? { dpi, quality }
    : null;
}

function pageList(raw: unknown): number[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_JOB_PAGES) {
    return null;
  }
  const seen = new Set<number>();
  for (const page of raw as unknown[]) {
    if (!isIndex(page, MAX_JOB_PAGES) || seen.has(page)) return null;
    seen.add(page);
  }
  return [...seen];
}

function parseJob(raw: unknown): PdfJob | null {
  const job = record(raw);
  switch (job?.kind) {
    case 'pages': {
      const inputs = paths(job.inputs, 1, MAX_JOB_INPUTS);
      if (!inputs) return null;
      const plan = parsePlan(job.plan, inputs.length);
      const keep = record(job.keep);
      if (!plan || !keep) return null;
      const { outline, perFile, fields } = keep;
      if (!isFlag(outline) || !isFlag(perFile) || !isFlag(fields)) return null;
      return {
        kind: 'pages',
        inputs,
        plan,
        keep: { outline, perFile, fields },
      };
    }
    case 'compress': {
      const preset = presetOf(job.preset);
      if (!isJobPath(job.input) || !preset) return null;
      const { dpi, quality } = preset;
      const { target } = job;
      if (target !== undefined && !isWhole(target, MIN_TARGET, MAX_TARGET)) {
        return null;
      }
      return {
        kind: 'compress',
        input: job.input,
        preset: { dpi, quality },
        ...(target !== undefined && { target }),
      };
    }
    case 'compress-estimate': {
      if (!isJobPath(job.input)) return null;
      const presets = list(job.presets, MAX_ESTIMATE_PRESETS, presetOf);
      if (!presets || presets.length === 0) return null;
      return { kind: 'compress-estimate', input: job.input, presets };
    }
    case 'compress-compare': {
      const preset = presetOf(job.preset);
      if (!isJobPath(job.input) || !preset) return null;
      if (!isIndex(job.page, MAX_JOB_PAGES)) return null;
      if (!(pageWidths as readonly unknown[]).includes(job.width)) return null;
      return {
        kind: 'compress-compare',
        input: job.input,
        page: job.page,
        preset,
        width: job.width as PageWidth,
      };
    }
    case 'pictures': {
      const pages = pageList(job.pages);
      if (!isJobPath(job.input) || !pages) return null;
      const { format, dpi, quality } = job;
      if (!oneOf(format, ['png', 'jpeg', 'webp'] as const)) return null;
      if (!isWhole(dpi, 36, 600) || !isWhole(quality, 1, 100)) return null;
      return {
        kind: 'pictures',
        input: job.input,
        pages,
        format,
        dpi,
        quality,
      };
    }
    case 'from-pictures': {
      const inputs = paths(job.inputs, 1, MAX_JOB_INPUTS);
      const plan = inputs && sheets(job.sheets, inputs.length);
      return inputs && plan
        ? { kind: 'from-pictures', inputs, sheets: plan }
        : null;
    }
    case 'lock': {
      const limits = record(job.limits);
      if (!isJobPath(job.input) || !limits) return null;
      const { print, copy, edit } = limits;
      if (!isFlag(print) || !isFlag(copy) || !isFlag(edit)) return null;
      return { kind: 'lock', input: job.input, limits: { print, copy, edit } };
    }
    case 'unlock': {
      if (!isJobPath(job.input)) return null;
      if (job.mine === undefined) return { kind: 'unlock', input: job.input };
      return isFlag(job.mine)
        ? { kind: 'unlock', input: job.input, mine: job.mine }
        : null;
    }
    case 'place': {
      if (!isJobPath(job.input) || !isFlag(job.flatten)) return null;
      const things = list(job.things, MAX_PLACED, placed);
      const fields = list(job.fields, MAX_FIELDS, fieldValue);
      if (!things || !fields) return null;
      return {
        kind: 'place',
        input: job.input,
        things,
        fields,
        flatten: job.flatten,
      };
    }
    case 'redact': {
      if (!isJobPath(job.input)) return null;
      const marks = list(job.marks, MAX_MARKS, redactMark);
      if (!marks || marks.length === 0) return null;
      return { kind: 'redact', input: job.input, marks };
    }
    case 'remove-metadata': {
      const choice = checkChoice(job.choice);
      if (!isJobPath(job.input) || !choice) return null;
      return { kind: 'remove-metadata', input: job.input, choice };
    }
    case 'render-for-text': {
      const pages = pageList(job.pages);
      if (!isJobPath(job.input) || !pages) return null;
      return { kind: 'render-for-text', input: job.input, pages };
    }
    case 'searchable': {
      const pages = checkSearchPages(job.pages, MAX_JOB_PAGES);
      if (!isJobPath(job.input) || !pages) return null;
      return { kind: 'searchable', input: job.input, pages };
    }
    case 'stamp': {
      const stamp = checkStamp(job.stamp);
      if (!isJobPath(job.input) || !stamp) return null;
      const { picture } = job;
      // A watermark is its words or a picture, never both or neither;
      // page numbers have no picture.
      const wantsPicture = stamp.kind === 'watermark' && stamp.text === '';
      if (wantsPicture !== (picture !== undefined)) return null;
      if (picture !== undefined && !isJobPath(picture)) return null;
      return {
        kind: 'stamp',
        input: job.input,
        stamp,
        ...(picture !== undefined && { picture }),
      };
    }
    case 'from-book': {
      if (!isJobPath(job.input) || !oneOf(job.format, BOOK_FORMATS)) {
        return null;
      }
      if (!oneOf(job.paper, ['a4', 'letter'] as const)) return null;
      return {
        kind: 'from-book',
        input: job.input,
        format: job.format,
        paper: job.paper,
      };
    }
    case 'page-from-markdown':
    case 'page-from-html':
      return isJobPath(job.input) ? { kind: job.kind, input: job.input } : null;
    case 'crop': {
      const pages = pageList(job.pages);
      const where = box(job.box);
      if (!isJobPath(job.input) || !pages || !where) return null;
      // A place on a page as seen starts at its top left corner.
      if (where[0] < 0 || where[1] < 0) return null;
      return { kind: 'crop', input: job.input, pages, box: where };
    }
    default:
      return null;
  }
}

/** A job, if `raw` is a whole and sensible one; else null. */
export function checkJob(raw: unknown): PdfJob | null {
  try {
    return parseJob(raw);
  } catch {
    // A getter or proxy that throws is as wrong as any other bad shape.
    return null;
  }
}

/** How many files a job reads. */
export function jobInputs(job: PdfJob): number {
  return 'inputs' in job ? job.inputs.length : 1;
}

/** A password a PDF can hold: a string of at most 127 bytes as UTF-8. */
export function isPassword(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    // Each character is at least one byte, so a long one is turned away
    // before it is encoded.
    value.length <= MAX_PASSWORD_BYTES &&
    new TextEncoder().encode(value).length <= MAX_PASSWORD_BYTES
  );
}

/**
 * The secrets for a job of `inputs` files, if `raw` is sensible; else null.
 * Nothing about a password is said back if it isn't: only that it was
 * turned away.
 */
export function checkSecrets(raw: unknown, inputs: number): JobSecrets | null {
  try {
    if (raw === undefined) return {};
    const secrets = record(raw);
    if (!secrets) return null;
    const checked: JobSecrets = {};
    if (secrets.open !== undefined) {
      if (!Array.isArray(secrets.open) || secrets.open.length > inputs) {
        return null;
      }
      const open: string[] = [];
      for (const password of secrets.open as unknown[]) {
        if (!isPassword(password)) return null;
        open.push(password);
      }
      checked.open = open;
    }
    if (secrets.set !== undefined) {
      // A password that is set can't be empty: that would lock nothing.
      if (!isPassword(secrets.set) || secrets.set.length === 0) return null;
      checked.set = secrets.set;
    }
    return checked;
  } catch {
    return null;
  }
}

/** Every password in `secrets` worth looking for in text: those that are
 *  not empty. */
export function secretWords(secrets: JobSecrets): string[] {
  return [
    ...(secrets.open ?? []),
    ...(secrets.set ? [secrets.set] : []),
  ].filter((word) => word.length > 0);
}
