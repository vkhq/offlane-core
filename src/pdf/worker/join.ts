// Saves pages from several PDFs as new files, as a page plan says: the
// pages of each file in any order, mixed with each other's, turned, some
// twice, blank pages put in, in one or several parts.
//
// The engine's own way of copying a page from one PDF into another leaves
// behind its links, its form fields and the file's bookmarks, so pages are
// copied here instead (joinCarry.ts), and what the engine would lose is
// carried over by hand: links pointing to their pages' new places
// (joinLinks.ts), bookmarks (joinOutline.ts), form fields (joinFields.ts),
// notes on the page, page labels, attached files, layers, and the first
// file's title and other facts. Files are read one at a time, through a
// stream, and let go of before the next, so any number may be joined.
//
// What can't be kept is said in the job's note: tags for screen readers,
// signatures, and a password one of the files had.
//
// No Electron import, so tests load it under plain Node.
import { rm } from 'node:fs/promises';
import path from 'node:path';

import type { PlanPage } from '../../../shared/pdf/plan';
import type { Turn } from '../../../shared/pdf/types';
import type { PdfJobResult } from '../messages';
import { type JobWork, WorkFailure } from './context';
import { loadEngine } from './engine';
import {
  Carrier,
  type PdfDocument,
  type PdfObject,
  nameOf,
  through,
} from './joinCarry';
import { JoinedForm, SIGNATURES_LEFT, XFA_LEFT } from './joinFields';
import { carryAction, carryLink } from './joinLinks';
import { type Goes, type Mark, readMarks, writeMarks } from './joinOutline';
import {
  type LabelRange,
  type PageLabel,
  labelAt,
  labelRuns,
  quarterTurn,
  readLabels,
  targets,
  turnedSize,
} from './pages';
import { CHANGED, TAGS_LOST, hasTags, openSource } from './source';
import { type Size, sizeOf, verifySaved } from './verify';
import { stopIfCancelled, tooBigInstead, writeChecked } from './write';

/** Said when one of the files joined had a password or limits, which the
 *  new file doesn't. */
export const LOCK_LEFT =
  'One of the PDFs was locked, and the new PDF isn’t. Add a password to it if it needs one.';

// Deciding what is read, and in what order.

/** The files a part's pages come from, each once, in the order their pages
 *  first come. */
export function fileOrder(pages: readonly PlanPage[]): number[] {
  const order: number[] = [];
  const seen = new Set<number>();
  for (const page of pages) {
    if (page[0] !== 'p' || seen.has(page[1])) continue;
    seen.add(page[1]);
    order.push(page[1]);
  }
  return order;
}

/** A label for each page of a part: each page keeps the label it had in
 *  its own file, and a blank page has none. Null if no file has labels, so
 *  the pages are simply numbered. */
export function joinedLabels(
  pages: readonly PlanPage[],
  labels: ReadonlyMap<number, readonly LabelRange[] | null>,
): PageLabel[] | null {
  if (![...labels.values()].some((ranges) => ranges?.length)) return null;
  return pages.map((page) =>
    page[0] === 'b'
      ? { style: '', prefix: '', n: 1 }
      : labelAt(labels.get(page[1]) ?? [], page[2]),
  );
}

/** A name for an attached file not among `taken`: "notes 2.txt" for a
 *  second "notes.txt". */
export function freeName(name: string, taken: ReadonlySet<string>): string {
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ending = dot > 0 ? name.slice(dot) : '';
  let n = 2;
  while (taken.has(`${stem} ${n}${ending}`)) n += 1;
  return `${stem} ${n}${ending}`;
}

/** The title for a file's own bookmark: its name, without ".pdf". */
export function fileTitle(input: string): string {
  return path.basename(input).replace(/\.pdf$/i, '') || 'PDF';
}

// Copying pages and what is on them.

/** What a page may take from the page tree above it, which a copy is given
 *  as its own, as it is put in a tree of its own. */
const INHERITED = ['Resources', 'MediaBox', 'CropBox', 'Rotate'];

/** What a page's copy doesn't take from it: its place in the tree is set
 *  when it is put in; its annotations are carried apart; and the tagged
 *  structure and article threads know only the file it came from. */
const PAGE_NOT_CARRIED = new Set(['Parent', 'Annots', 'StructParents', 'B']);

/** What an annotation's copy doesn't take as it is: its page is the new
 *  one; what it names of other annotations is pointed at their copies;
 *  where a link goes is carried apart; and the tagged structure is not
 *  kept. */
const ANNOTATION_NOT_CARRIED = new Set([
  'P',
  'Parent',
  'Popup',
  'IRT',
  'StructParent',
  'Dest',
  'A',
]);

/** What one annotation names of another. */
const ANNOTATION_LINKS = ['Popup', 'IRT', 'Parent'];

/** The most annotations read from one page. */
const MAX_ANNOTATIONS = 10_000;

/** A copy in `out` of the page at `index` of the carrier's PDF, not yet in
 *  the page tree, turned by `turn` more. */
function copyPage(carrier: Carrier, index: number, turn: Turn): PdfObject {
  const { out, src } = carrier;
  const original = src.findPage(index);
  const copy = out.newDictionary();
  through(original).forEach((value, key) => {
    if (!PAGE_NOT_CARRIED.has(String(key))) {
      copy.put(key, carrier.carry(value));
    }
  });
  for (const key of INHERITED) {
    if (!copy.get(key).isNull()) continue;
    const inherited = original.getInheritable(key);
    if (!inherited.isNull()) copy.put(key, carrier.carry(inherited));
  }
  const own = through(copy.get('Rotate'));
  const turned = quarterTurn((own.isNumber() ? own.asNumber() : 0) + turn);
  if (turned === 0) copy.delete('Rotate');
  else copy.put('Rotate', turned);
  return out.addObject(copy);
}

/** An annotation on a page being copied, and what it becomes. */
interface Planned {
  number: number | null;
  annotation: PdfObject;
  widget: boolean;
  link?: { dest?: PdfObject; action?: PdfObject };
}

/**
 * The annotations of the page at `index` that its copy takes: all but form
 * fields unless `withFields` (a field can be on one page only), pop-ups of
 * fields left out, and links to pages left out.
 */
function annotationsOf(
  carrier: Carrier,
  index: number,
  withFields: boolean,
): Planned[] {
  const list = through(carrier.src.findPage(index).get('Annots'));
  if (!list.isArray()) return [];
  const left = new Set<number>();
  const found: Planned[] = [];
  const count = Math.min(list.length, MAX_ANNOTATIONS);
  for (let i = 0; i < count; i++) {
    const item = list.get(i);
    const annotation = through(item);
    if (!annotation.isDictionary()) continue;
    const number = item.isIndirect() ? item.asIndirect() : null;
    const widget = nameOf(annotation.get('Subtype')) === 'Widget';
    if (widget && !withFields) {
      if (number !== null) left.add(number);
      continue;
    }
    found.push({ number, annotation, widget });
  }
  const planned: Planned[] = [];
  for (const item of found) {
    const parent = item.annotation.get('Parent');
    if (
      nameOf(item.annotation.get('Subtype')) === 'Popup' &&
      parent.isIndirect() &&
      left.has(parent.asIndirect())
    ) {
      continue;
    }
    if (nameOf(item.annotation.get('Subtype')) === 'Link') {
      const { keep, ...link } = carryLink(carrier, item.annotation);
      if (!keep) continue;
      item.link = link;
    }
    planned.push(item);
  }
  return planned;
}

/**
 * Copies `planned` onto `page`, each into the object set aside for it in
 * `copies` by its number, or a new one. What one names of another (its
 * pop-up, what it answers) is pointed at the other's copy, if it has one.
 */
function copyAnnotations(
  carrier: Carrier,
  planned: readonly Planned[],
  page: PdfObject,
  copies: Map<number, PdfObject>,
) {
  if (planned.length === 0) return;
  const { out } = carrier;
  const made = planned.map((item) => {
    if (item.number !== null) {
      const set = copies.get(item.number);
      if (set) return set;
      const fresh = out.addObject(out.newDictionary());
      copies.set(item.number, fresh);
      return fresh;
    }
    return out.addObject(out.newDictionary());
  });
  const list = out.newArray();
  planned.forEach((item, index) => {
    const copy = made[index];
    carrier.fill(copy, item.annotation, ANNOTATION_NOT_CARRIED);
    copy.put('P', page);
    if (item.link?.dest) copy.put('Dest', item.link.dest);
    if (item.link?.action) copy.put('A', item.link.action);
    if (!item.link) {
      const action = item.annotation.get('A');
      const carried = action.isNull() ? null : carryAction(carrier, action);
      if (carried) copy.put('A', carried);
    }
    for (const key of ANNOTATION_LINKS) {
      // A field's place among fields is set with the form.
      if (key === 'Parent' && item.widget) continue;
      const named = item.annotation.get(key);
      const twin = named.isIndirect() ? copies.get(named.asIndirect()) : null;
      if (twin) copy.put(key, twin);
    }
    list.push(copy);
  });
  page.put('Annots', list);
}

// Doing the work.

/** What is gathered from each file of a part as it is read. */
interface Gathered {
  marks: Mark<Goes>[];
  labels: Map<number, LabelRange[] | null>;
  attached: [name: string, spec: PdfObject][];
  layers: {
    groups: PdfObject[];
    base: PdfObject | null;
    order: PdfObject[];
    off: PdfObject[];
  };
  notes: Set<string>;
}

/** Reads the `file`th input and copies its pages in `pages` into `out`, at
 *  their places in `placed`. */
async function joinFile(
  out: PdfDocument,
  input: string,
  password: string,
  file: number,
  first: boolean,
  pages: readonly PlanPage[],
  placed: (PdfObject | null)[],
  sizes: (Size | null)[],
  keep: { outline: boolean; perFile: boolean; fields: boolean },
  form: JoinedForm,
  gathered: Gathered,
  signal: AbortSignal,
) {
  const src = await openSource(input, password);
  try {
    const count = src.countPages();
    const mine: number[] = [];
    pages.forEach((page, at) => {
      if (page[0] === 'p' && page[1] === file) mine.push(at);
    });
    // Where each page of the file is first used: links and bookmarks go
    // there.
    const firstAt = new Map<number, number>();
    for (const at of mine) {
      const page = pages[at][2] as number;
      if (!Number.isInteger(page) || page < 0 || page >= count) {
        throw new WorkFailure(CHANGED);
      }
      if (!firstAt.has(page)) firstAt.set(page, at);
    }
    const carrier = new Carrier(out, src, firstAt.keys(), (page) => {
      const at = firstAt.get(page);
      return at === undefined ? null : placed[at];
    });

    for (const [n, at] of mine.entries()) {
      if (n % 50 === 0) stopIfCancelled(signal);
      const [, , page, turn] = pages[at] as readonly [
        'p',
        number,
        number,
        Turn,
      ];
      placed[at] = copyPage(carrier, page, turn);
      const seen = src.loadPage(page);
      try {
        sizes[at] = turnedSize(sizeOf(seen.getBounds()), turn);
      } finally {
        seen.destroy();
      }
    }

    // Each page's annotations. Those of a page's first use are set aside in
    // the carrier first, so that fields and other annotations can name
    // them; a page used again gets copies of its own, without fields.
    const firstUse = mine.filter(
      (at) => firstAt.get(pages[at][2] as number) === at,
    );
    const planned = new Map<number, Planned[]>();
    for (const at of firstUse) {
      const items = annotationsOf(carrier, pages[at][2] as number, keep.fields);
      planned.set(
        at,
        items.filter((item) => {
          if (item.number === null) return true;
          // An annotation listed twice, here or on another page, stays
          // where it was first.
          if (carrier.made.has(item.number)) return false;
          carrier.setAside(item.number);
          return true;
        }),
      );
    }
    const widgets: number[] = [];
    for (const [n, at] of mine.entries()) {
      if (n % 50 === 0) stopIfCancelled(signal);
      const page = placed[at];
      if (!page) continue;
      const items = planned.get(at);
      if (items) {
        copyAnnotations(carrier, items, page, carrier.made);
        for (const item of items) {
          if (item.widget && item.number !== null) widgets.push(item.number);
        }
      } else {
        const copies = annotationsOf(carrier, pages[at][2] as number, false);
        copyAnnotations(carrier, copies, page, new Map());
      }
    }
    if (keep.fields) form.add(carrier, file, widgets);

    const marks = keep.outline ? readMarks(carrier) : [];
    if (keep.perFile) {
      const dest = out.newArray();
      dest.push(placed[mine[0]]);
      dest.push(out.newName('Fit'));
      gathered.marks.push({
        title: fileTitle(input),
        to: { dest },
        open: true,
        down: marks,
      });
    } else {
      gathered.marks.push(...marks);
    }

    gathered.labels.set(file, readLabels(src));

    const taken = new Set(gathered.attached.map(([name]) => name));
    for (const [name, spec] of Object.entries(src.getEmbeddedFiles())) {
      const free = freeName(name, taken);
      taken.add(free);
      gathered.attached.push([free, carrier.carry(spec)]);
    }

    const root = through(src.getTrailer().get('Root'));
    const layers = through(root.get('OCProperties'));
    if (layers.isDictionary()) {
      const groups = through(layers.get('OCGs'));
      if (groups.isArray()) {
        for (let i = 0; i < groups.length; i++) {
          gathered.layers.groups.push(carrier.carry(groups.get(i)));
        }
      }
      const shown = through(layers.get('D'));
      if (shown.isDictionary()) {
        if (!gathered.layers.base) {
          gathered.layers.base = carrier.carryWithout(
            shown,
            new Set(['Order', 'OFF', 'ON']),
          );
        }
        const order = through(shown.get('Order'));
        if (order.isArray()) {
          for (let i = 0; i < order.length; i++) {
            gathered.layers.order.push(carrier.carry(order.get(i)));
          }
        }
        const off = through(shown.get('OFF'));
        if (off.isArray()) {
          for (let i = 0; i < off.length; i++) {
            gathered.layers.off.push(carrier.carry(off.get(i)));
          }
        }
      }
    }

    if (first) {
      // The joined file's title, author and the like are the first file's.
      const info = src.getTrailer().get('Info');
      if (!info.isNull()) out.getTrailer().put('Info', carrier.carry(info));
      const outRoot = out.getTrailer().get('Root');
      for (const key of [
        'Metadata',
        'Lang',
        'PageLayout',
        'ViewerPreferences',
      ]) {
        const value = root.get(key);
        if (!value.isNull()) outRoot.put(key, carrier.carry(value));
      }
      if (nameOf(root.get('PageMode')) === 'UseOutlines') {
        outRoot.put('PageMode', out.newName('UseOutlines'));
      }
    }

    if (hasTags(src)) gathered.notes.add(TAGS_LOST);
    if (!src.getTrailer().get('Encrypt').isNull())
      gathered.notes.add(LOCK_LEFT);
  } finally {
    src.destroy();
  }
}

/** Writes the layers gathered into `out`, if any file had them. */
function writeLayers(out: PdfDocument, layers: Gathered['layers']) {
  if (layers.groups.length === 0) return;
  const list = (items: PdfObject[]) => {
    const array = out.newArray();
    for (const item of items) array.push(item);
    return array;
  };
  const shown = layers.base ?? out.newDictionary();
  if (layers.order.length > 0) shown.put('Order', list(layers.order));
  if (layers.off.length > 0) shown.put('OFF', list(layers.off));
  const properties = out.newDictionary();
  properties.put('OCGs', list(layers.groups));
  properties.put('D', shown);
  out.getTrailer().get('Root').put('OCProperties', properties);
}

/** Writes one part of the plan to `target`, from the job's inputs. Adds to
 *  `notes` what couldn't be kept. */
async function joinPart(
  inputs: readonly string[],
  passwords: readonly string[],
  pages: readonly PlanPage[],
  keep: { outline: boolean; perFile: boolean; fields: boolean },
  target: string,
  notes: Set<string>,
  signal: AbortSignal,
  progress: (done: number) => void,
) {
  const engine = await loadEngine();
  const out = new engine.PDFDocument();
  try {
    const placed: (PdfObject | null)[] = pages.map(() => null);
    const sizes: (Size | null)[] = pages.map(() => null);
    const form = new JoinedForm();
    const gathered: Gathered = {
      marks: [],
      labels: new Map(),
      attached: [],
      layers: { groups: [], base: null, order: [], off: [] },
      notes,
    };
    const order = fileOrder(pages);
    for (const [n, file] of order.entries()) {
      stopIfCancelled(signal);
      await joinFile(
        out,
        inputs[file],
        passwords[file] ?? '',
        file,
        n === 0,
        pages,
        placed,
        sizes,
        keep,
        form,
        gathered,
        signal,
      );
      progress((n + 1) / order.length);
    }
    stopIfCancelled(signal);

    pages.forEach((page, at) => {
      if (page[0] !== 'b') return;
      const [, width, height] = page;
      placed[at] = out.addPage(
        [0, 0, width, height],
        0,
        out.newDictionary(),
        '',
      );
      sizes[at] = [width, height];
    });
    for (const page of placed) {
      if (page) out.insertPage(-1, page);
    }

    const labels = joinedLabels(pages, gathered.labels);
    if (labels) {
      for (const run of labelRuns(labels)) {
        out.setPageLabels(
          run.start,
          run.style || engine.PDFDocument.PAGE_LABEL_NONE,
          run.prefix,
          run.first,
        );
      }
    }
    writeMarks(out, gathered.marks);
    if (gathered.marks.length === 0) {
      out.getTrailer().get('Root').delete('PageMode');
    }
    form.write(out);
    if (form.signed) notes.add(SIGNATURES_LEFT);
    if (form.xfa) notes.add(XFA_LEFT);
    for (const [name, spec] of gathered.attached) {
      out.insertEmbeddedFile(name, spec);
    }
    writeLayers(out, gathered.layers);

    stopIfCancelled(signal);
    const expected = sizes.map((size) => size ?? ([0, 0] as const));
    await writeChecked(
      out,
      target,
      (file) => verifySaved(file, { sizes: expected, password: '' }),
      signal,
    );
  } finally {
    out.destroy();
  }
}

export const runJoin: JobWork<'pages'> = async (
  job,
  { dir, secrets, signal, progress },
): Promise<PdfJobResult> => {
  stopIfCancelled(signal);
  const files = await targets(job.plan, dir);
  const passwords = secrets.open ?? [];
  const notes = new Set<string>();
  const made: string[] = [];
  const parts = job.plan.parts.length;
  try {
    for (const [index, part] of job.plan.parts.entries()) {
      stopIfCancelled(signal);
      await joinPart(
        job.inputs,
        passwords,
        part.pages,
        job.keep,
        files[index],
        notes,
        signal,
        (done) => progress(((index + done) / parts) * 100),
      );
      made.push(files[index]);
    }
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
  return notes.size > 0
    ? { files: made, note: [...notes].join(' ') }
    : { files: made };
};
