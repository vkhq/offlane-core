// Saves pages from one PDF as new files, as a page plan says: in a new
// order, turned, with some left out, some twice, blank pages put in, and
// in one or several parts, each a file of its own.
//
// The engine's own way of reordering keeps links and bookmarks with their
// pages, and drops those to pages left out, so it does the moving. What it
// doesn't do is done here first: a page used twice is copied, as the same
// page listed twice would be one page shown in two places, and anything
// later put on one would show on both; and page labels ("iv") are read
// before and written again after, as the engine drops them. Each part is
// made from the PDF opened afresh, so one part's changes never reach
// another's.
//
// Joining several PDFs is work of its own, in join.ts.
//
// No Electron import, so tests load it under plain Node.
import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';

import { MAX_JOB_PAGES } from '../../../shared/pdf/jobs';
import { uniqueNames } from '../../../shared/pdf/names';
import type { PagePlan, PlanPage } from '../../../shared/pdf/plan';
import type { Turn } from '../../../shared/pdf/types';
import type { PdfJobResult } from '../messages';
import { type JobWork, WorkFailure } from './context';
import { type EngineDocument, loadEngine } from './engine';
import { runJoin } from './join';
import { refuseBigPlan } from './room';
import { CHANGED, TAGS_LOST, UNREADABLE, hasTags, openSource } from './source';
import { type Size, sizeOf, verifySaved } from './verify';
import { stopIfCancelled, tooBigInstead, writeChecked } from './write';

type PdfDocument = NonNullable<ReturnType<EngineDocument['asPDF']>>;
type PdfObject = ReturnType<PdfDocument['newDictionary']>;

export { CHANGED, GONE, LOCKED, UNREADABLE } from './source';

// Reading a PDF's objects.

/** What `object` stands for: the object it names if it names one. One that
 *  isn't there is the engine's shared null, which can't be looked through,
 *  so only a reference is. */
const through = (object: PdfObject): PdfObject =>
  object.isIndirect() ? object.resolve() : object;

// Deciding what each page of a part is made from.

/** How one page of a part is made: from a page of the PDF as it is, from a
 *  copy of one already used, or blank. */
export type PageStep =
  | { make: 'page'; page: number; turn: Turn }
  | { make: 'copy'; page: number; turn: Turn }
  | { make: 'blank'; size: Size };

/**
 * How each page of a part is made from a PDF of `count` pages: the first
 * time a page is used it is that page, and every later time a copy of it.
 * Null if a page is named that the PDF doesn't have.
 */
export function pageSteps(
  pages: readonly PlanPage[],
  count: number,
): PageStep[] | null {
  const used = new Set<number>();
  const steps: PageStep[] = [];
  for (const planned of pages) {
    if (planned[0] === 'b') {
      steps.push({ make: 'blank', size: [planned[1], planned[2]] });
      continue;
    }
    const [, , page, turn] = planned;
    if (!Number.isInteger(page) || page < 0 || page >= count) return null;
    steps.push({ make: used.has(page) ? 'copy' : 'page', page, turn });
    used.add(page);
  }
  return steps;
}

/** A page's own `/Rotate` as the engine reads it: the nearest quarter turn,
 *  from 0 to 270. */
export function quarterTurn(degrees: number): Turn {
  if (!Number.isFinite(degrees)) return 0;
  const quarters = Math.round(degrees / 90) % 4;
  return (((quarters + 4) % 4) * 90) as Turn;
}

/** A page's size as seen once it is turned by `turn` more. */
export function turnedSize(size: Size, turn: Turn): Size {
  return turn === 90 || turn === 270 ? [size[1], size[0]] : size;
}

// Page labels.

/** How a label's number is written: decimal, Roman, letters (upper or
 *  lower case), or not at all. */
export type LabelStyle = 'D' | 'R' | 'r' | 'A' | 'a' | '';

/** One page's label: its prefix, then its number in `style`. */
export interface PageLabel {
  style: LabelStyle;
  prefix: string;
  n: number;
}

/** A run of labels from page `start` on, as a PDF keeps them: numbered
 *  from `first`. */
export interface LabelRange {
  start: number;
  style: LabelStyle;
  prefix: string;
  first: number;
}

const STYLES: readonly string[] = ['D', 'R', 'r', 'A', 'a'];

/** A blank page put in has a label of nothing. */
const NO_LABEL: PageLabel = { style: '', prefix: '', n: 1 };

/** The label of the page at `index`, from runs sorted by where they start.
 *  A page before the first run is numbered as it would be with none. */
export function labelAt(
  ranges: readonly LabelRange[],
  index: number,
): PageLabel {
  let low = 0;
  let high = ranges.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (ranges[middle].start <= index) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  if (found < 0) return { style: 'D', prefix: '', n: index + 1 };
  const range = ranges[found];
  return {
    style: range.style,
    prefix: range.prefix,
    n: range.first + (index - range.start),
  };
}

/**
 * The fewest runs that give each page in turn the label in `labels`: a run
 * goes on while the prefix and style stay the same and the number goes up
 * by one.
 */
export function labelRuns(labels: readonly PageLabel[]): LabelRange[] {
  const runs: LabelRange[] = [];
  let before: PageLabel | null = null;
  labels.forEach((label, at) => {
    const goesOn =
      before !== null &&
      label.style === before.style &&
      label.prefix === before.prefix &&
      (label.style === '' || label.n === before.n + 1);
    if (!goesOn) {
      runs.push({
        start: at,
        style: label.style,
        prefix: label.prefix,
        first: label.n,
      });
    }
    before = label;
  });
  return runs;
}

/** How deep a PDF's tree of labels may go before the rest is ignored: a
 *  real one is one or two levels. */
const MAX_TREE_DEPTH = 32;

/**
 * The runs of labels a PDF has, sorted, or null if it has none. They are
 * kept in a tree of numbers, which a crafted file can make loop or go deep,
 * so the walk keeps to what it has seen and to a depth.
 */
export function readLabels(pdf: PdfDocument): LabelRange[] | null {
  const tree = pdf.getTrailer().get('Root', 'PageLabels');
  if (!through(tree).isDictionary()) return null;
  const ranges = new Map<number, LabelRange>();
  const seen = new Set<number>();
  const walk = (node: PdfObject, depth: number) => {
    if (depth > MAX_TREE_DEPTH || ranges.size > MAX_JOB_PAGES) return;
    if (node.isIndirect()) {
      const number = node.asIndirect();
      if (seen.has(number)) return;
      seen.add(number);
    }
    const dict = through(node);
    if (!dict.isDictionary()) return;
    const nums = through(dict.get('Nums'));
    if (nums.isArray()) {
      for (let i = 0; i + 1 < nums.length; i += 2) {
        const key = through(nums.get(i));
        const value = through(nums.get(i + 1));
        if (!key.isInteger() || !value.isDictionary()) continue;
        const start = key.asNumber();
        if (start < 0 || start > MAX_JOB_PAGES || ranges.has(start)) continue;
        const style = through(value.get('S'));
        const prefix = through(value.get('P'));
        const first = through(value.get('St'));
        const name = style.isName() ? style.asName() : '';
        const from = first.isInteger() ? first.asNumber() : 1;
        ranges.set(start, {
          start,
          style: (STYLES.includes(name) ? name : '') as LabelStyle,
          prefix: prefix.isString() ? prefix.asString().slice(0, 1_000) : '',
          first: from >= 1 && from <= 2 ** 31 - 1 ? from : 1,
        });
      }
    }
    const kids = through(dict.get('Kids'));
    if (kids.isArray()) {
      for (let i = 0; i < kids.length; i++) walk(kids.get(i), depth + 1);
    }
  };
  walk(tree, 0);
  return [...ranges.values()].sort((a, b) => a.start - b.start);
}

// Copying a page.

/** What a page may take from the page tree above it, which a copy is given
 *  as its own, as it may not be put in the same place in the tree. */
const INHERITED = ['Resources', 'MediaBox', 'CropBox', 'Rotate'];

/** What a copy doesn't take from its page as it is: its place in the tree
 *  is set when it is put in; it gets annotations of its own; and the
 *  tagged structure and article threads know only the page it copies. */
const NOT_COPIED = new Set(['Parent', 'Annots', 'StructParents', 'B']);

/** How deep a value written in place may nest before the page is taken as
 *  damaged: a real page's are a few levels at most. */
const MAX_NESTING = 64;

/**
 * A copy of `object` for a copied page to hold. What it names by reference
 * is shared, but whatever is written out in place is copied all the way
 * down: when the engine writes a file it renumbers the references in each
 * such value once for every place that holds it, so one held in two places
 * would end up pointing at the wrong thing, or nothing.
 */
export function copyInPlace(
  pdf: PdfDocument,
  object: PdfObject,
  depth = 0,
): PdfObject {
  if (object.isIndirect()) return object;
  if (depth > MAX_NESTING) throw new WorkFailure(UNREADABLE);
  if (object.isDictionary()) {
    const copy = pdf.newDictionary();
    object.forEach((value, key) =>
      copy.put(key, copyInPlace(pdf, value, depth + 1)),
    );
    return copy;
  }
  if (object.isArray()) {
    const copy = pdf.newArray();
    for (let i = 0; i < object.length; i++) {
      copy.push(copyInPlace(pdf, object.get(i), depth + 1));
    }
    return copy;
  }
  // Names, numbers and text hold no references, so they can be shared.
  return object;
}

/** What one annotation names of another, which must name the copy's. */
const ANNOTATION_LINKS = ['Popup', 'Parent', 'IRT'];

const subtypeOf = (annotation: PdfObject) => {
  const subtype = through(annotation.get('Subtype'));
  return subtype.isName() ? subtype.asName() : '';
};

/**
 * Copies of the annotations in `annots`, for the page `page`, as a new list:
 * notes, highlights and links, but no form fields, as one field can't be
 * on two pages and still be filled in apart. What one annotation names of
 * another (its pop-up, what it answers) is pointed at the copies.
 */
function copyAnnotations(
  pdf: PdfDocument,
  annots: PdfObject,
  page: PdfObject,
): PdfObject | null {
  const list = through(annots);
  if (!list.isArray() || list.length === 0) return null;
  const fields = new Set<number>();
  const items: PdfObject[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = list.get(i);
    const annotation = through(item);
    if (!annotation.isDictionary()) continue;
    if (subtypeOf(annotation) === 'Widget') {
      if (item.isIndirect()) fields.add(item.asIndirect());
      continue;
    }
    items.push(item);
  }
  const copies = new Map<number, PdfObject>();
  const made: PdfObject[] = [];
  for (const item of items) {
    const annotation = through(item);
    // A pop-up belongs to the annotation it opens from; one that opens from
    // a form field goes with it.
    const parent = annotation.get('Parent');
    if (parent.isIndirect() && fields.has(parent.asIndirect())) continue;
    const added = pdf.addObject(copyInPlace(pdf, annotation));
    added.put('P', page);
    if (item.isIndirect()) copies.set(item.asIndirect(), added);
    made.push(added);
  }
  for (const copy of made) {
    for (const key of ANNOTATION_LINKS) {
      const named = copy.get(key);
      if (named.isNull()) continue;
      const twin = named.isIndirect() ? copies.get(named.asIndirect()) : null;
      if (twin) copy.put(key, twin);
      else copy.delete(key);
    }
  }
  if (made.length === 0) return null;
  const copied = pdf.newArray();
  for (const copy of made) copied.push(copy);
  return copied;
}

/** A copy of the page at `index`, put at the end, and its place. It shares
 *  what is drawn on it with the page it copies, but nothing that a change
 *  to one would change on the other. */
function copyPage(pdf: PdfDocument, index: number): number {
  const original = pdf.findPage(index);
  const copy = pdf.newDictionary();
  original.forEach((value, key) => {
    if (!NOT_COPIED.has(String(key))) copy.put(key, copyInPlace(pdf, value));
  });
  for (const key of INHERITED) {
    if (!copy.get(key).isNull()) continue;
    const inherited = original.getInheritable(key);
    if (!inherited.isNull()) copy.put(key, copyInPlace(pdf, inherited));
  }
  const added = pdf.addObject(copy);
  const annotations = copyAnnotations(pdf, original.get('Annots'), added);
  if (annotations) added.put('Annots', annotations);
  pdf.insertPage(-1, added);
  return pdf.countPages() - 1;
}

/** Turns the page at `index` by `turn` more than it is turned already. */
function turnPage(pdf: PdfDocument, index: number, turn: Turn) {
  if (turn === 0) return;
  const page = pdf.findPage(index);
  const own = through(page.getInheritable('Rotate'));
  const was = own.isNumber() ? own.asNumber() : 0;
  page.put('Rotate', quarterTurn(was + turn));
}

/** Takes form fields off every page and out of the PDF. */
function dropFields(pdf: PdfDocument) {
  const root = pdf.getTrailer().get('Root');
  root.delete('AcroForm');
  for (let index = 0; index < pdf.countPages(); index++) {
    const page = pdf.findPage(index);
    const annots = through(page.get('Annots'));
    if (!annots.isArray()) continue;
    const kept = pdf.newArray();
    for (let i = 0; i < annots.length; i++) {
      const item = annots.get(i);
      if (subtypeOf(through(item)) !== 'Widget') kept.push(item);
    }
    page.put('Annots', kept);
  }
}

/** Takes the bookmarks out of the PDF. */
function dropOutline(pdf: PdfDocument) {
  const root = pdf.getTrailer().get('Root');
  root.delete('Outlines');
  const mode = through(root.get('PageMode'));
  if (mode.isName() && mode.asName() === 'UseOutlines') root.delete('PageMode');
}

// Doing the work.

/** The size of each page of the PDF named in `steps`, as seen now, by
 *  page. */
function sourceSizes(pdf: PdfDocument, steps: readonly PageStep[]) {
  const sizes = new Map<number, Size>();
  for (const step of steps) {
    if (step.make === 'blank' || sizes.has(step.page)) continue;
    const page = pdf.loadPage(step.page);
    try {
      sizes.set(step.page, sizeOf(page.getBounds()));
    } finally {
      page.destroy();
    }
  }
  return sizes;
}

/** Writes one part of the plan to `target`, from the PDF opened afresh.
 *  Gives whether the PDF had tags for screen readers, which the new one
 *  doesn't keep. */
async function savePart(
  input: string,
  password: string,
  pages: readonly PlanPage[],
  keep: { outline: boolean; fields: boolean },
  target: string,
  signal: AbortSignal,
): Promise<boolean> {
  const engine = await loadEngine();
  const pdf = await openSource(input, password);
  try {
    const tagged = hasTags(pdf);
    const steps = pageSteps(pages, pdf.countPages());
    if (!steps) throw new WorkFailure(CHANGED);
    const sizes = sourceSizes(pdf, steps);
    const ranges = readLabels(pdf);

    // Every copy is made before any page is turned, so a copy starts as the
    // page was, not as another use of it was turned.
    const order: number[] = [];
    for (const step of steps) {
      if (step.make === 'page') order.push(step.page);
      else if (step.make === 'copy') order.push(copyPage(pdf, step.page));
      else {
        const [width, height] = step.size;
        const blank = pdf.addPage(
          [0, 0, width, height],
          0,
          pdf.newDictionary(),
          '',
        );
        pdf.insertPage(-1, blank);
        order.push(pdf.countPages() - 1);
      }
    }
    steps.forEach((step, at) => {
      if (step.make !== 'blank') turnPage(pdf, order[at], step.turn);
    });
    stopIfCancelled(signal);
    pdf.rearrangePages(order);

    // The labels each page had go with it; a blank page has none.
    if (ranges?.length) {
      const root = pdf.getTrailer().get('Root');
      root.delete('PageLabels');
      const labels = steps.map((step) =>
        step.make === 'blank' ? NO_LABEL : labelAt(ranges, step.page),
      );
      for (const run of labelRuns(labels)) {
        pdf.setPageLabels(
          run.start,
          run.style || engine.PDFDocument.PAGE_LABEL_NONE,
          run.prefix,
          run.first,
        );
      }
    }
    if (!keep.outline) dropOutline(pdf);
    if (!keep.fields) dropFields(pdf);

    const expected = steps.map((step) =>
      step.make === 'blank'
        ? step.size
        : turnedSize(sizes.get(step.page) ?? [0, 0], step.turn),
    );
    stopIfCancelled(signal);
    await writeChecked(
      pdf,
      target,
      (file) => verifySaved(file, { sizes: expected, password }),
      signal,
    );
    return tagged;
  } finally {
    pdf.destroy();
  }
}

/** The file each part of `plan` is saved as, in `dir`: its name made safe
 *  and unique, beside any file already there. */
export async function targets(plan: PagePlan, dir: string): Promise<string[]> {
  const taken = (await readdir(dir).catch(() => [])).map((name) =>
    name.replace(/\.pdf$/i, ''),
  );
  return uniqueNames(
    plan.parts.map((part) => part.name),
    taken,
  ).map((name) => path.join(dir, `${name}.pdf`));
}

export const runPages: JobWork<'pages'> = async (
  job,
  { dir, secrets, signal, progress },
): Promise<PdfJobResult> => {
  // Before anything is made, so a part too big to save is said at once.
  await refuseBigPlan(job.plan, job.inputs, secrets.open ?? []);
  if (job.inputs.length !== 1) {
    return runJoin(job, { dir, secrets, signal, progress });
  }
  stopIfCancelled(signal);
  const password = secrets.open?.[0] ?? '';
  const files = await targets(job.plan, dir);
  const made: string[] = [];
  let tagged = false;
  try {
    for (const [index, part] of job.plan.parts.entries()) {
      stopIfCancelled(signal);
      const lost = await savePart(
        job.inputs[0],
        password,
        part.pages,
        job.keep,
        files[index],
        signal,
      );
      tagged ||= lost;
      made.push(files[index]);
      progress(((index + 1) / job.plan.parts.length) * 100);
    }
    return tagged ? { files: made, note: TAGS_LOST } : { files: made };
  } catch (error) {
    // A job that fails leaves nothing: the parts already made go too.
    await Promise.all(made.map((file) => rm(file, { force: true }))).catch(
      () => {
        // Nothing more can be done here; anything left is in the job's own
        // folder, never beside the person's files.
      },
    );
    throw tooBigInstead(error);
  }
};
