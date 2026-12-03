// Reads a PDF's form fields: what each is, where, and what it holds.
//
// Fields are read from each page's widgets, so each is told with the page
// it is on and its box as the page is seen. A PDF with no form is answered
// at once, without going through its pages. Push buttons, which hold
// nothing and would run a script, and fields hidden from view are left out.
//
// No Electron import.
import {
  type FieldKind,
  type FormField,
  MAX_CHOICE,
  MAX_CHOICES,
  MAX_FIELDS,
  MAX_FIELD_NAME,
  MAX_FIELD_VALUE,
  told,
} from '../../../shared/pdf/text';
import { CANCELLED } from '../messages';
import { type AskWork, WorkFailure } from './context';
import type { Engine } from './engine';
import { heldDocument } from './open';

/** How many pages are read between letting messages through. */
const PAGES_BETWEEN_BREATHS = 50;
/** An annotation's flags for hidden, and for not shown on screen. */
const HIDDEN = 2;
const NO_VIEW = 32;
/** The largest place on a page, as a page's side may be: a field whose box
 *  reaches past it, as a damaged one's can, is on no page. */
const MAX_PLACE = 14_400 * 75_000;

const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

export type Widget = InstanceType<Engine['PDFWidget']>;

/** The engine's kinds of field, as they are told. */
export const KINDS: Record<string, FieldKind> = {
  text: 'text',
  checkbox: 'tick',
  radiobutton: 'radio',
  combobox: 'choice',
  listbox: 'list',
  signature: 'signature',
};

/** A fact about a widget, or `fallback` if reading it fails. */
export function fact<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/** A name or choice as it is told: no hidden characters, not too long. */
export const cleaned = (text: string, most: number) =>
  told(text).slice(0, most);

/** The value a radio button gives its field when on: the name of its
 *  drawing for "on", whichever is not "Off". */
export function onState(widget: Widget): string | null {
  return fact(() => {
    let found: string | null = null;
    widget
      .getObject()
      .get('AP', 'N')
      .forEach((_value, key) => {
        if (found === null && typeof key === 'string' && key !== 'Off')
          found = key;
      });
    return found;
  }, null);
}

/** What is chosen in a list, which may be several. */
export function chosen(widget: Widget): string[] {
  return fact(() => {
    const value = widget.getObject().getInheritable('V');
    const all: string[] = [];
    if (value.isArray()) {
      for (let i = 0; i < value.length && all.length < MAX_CHOICES; i++) {
        const one = value.get(i);
        if (one.isString()) all.push(one.asString().slice(0, MAX_CHOICE));
      }
    } else if (value.isString()) {
      all.push(value.asString().slice(0, MAX_CHOICE));
    }
    return all;
  }, []);
}

/** A choice's flags: it takes typed text; a list takes several. */
const CHOICE_TYPED = 1 << 18;
const LIST_SEVERAL = 1 << 21;
/** How far up its parents a field is followed: a file could make the chain
 *  go round. */
const MOST_PARENTS = 32;

type PdfObject = ReturnType<Widget['getObject']>;

/** The object numbers of the fields a form says are worked out, in its
 *  calculation order. */
function calculatedIn(form: PdfObject | undefined): Set<number> {
  return fact(() => {
    const numbers = new Set<number>();
    const order = form?.get('CO');
    if (!order?.isArray()) return numbers;
    for (let i = 0; i < order.length && i < MAX_FIELDS; i++) {
      const one = order.get(i);
      if (one.isIndirect()) numbers.add(one.asIndirect());
    }
    return numbers;
  }, new Set<number>());
}

/**
 * Whether a widget's field is worked out by a script: it has a calculation
 * of its own, or the form's calculation order names it or a parent of it.
 */
function isCalculated(widget: Widget, order: ReadonlySet<number>): boolean {
  return fact(() => {
    let object: PdfObject = widget.getObject();
    for (let depth = 0; depth < MOST_PARENTS; depth++) {
      if (object.isIndirect() && order.has(object.asIndirect())) return true;
      const actions = object.get('AA');
      if (actions.isDictionary() && !actions.get('C').isNull()) return true;
      const parent = object.get('Parent');
      if (!parent.isDictionary()) return false;
      object = parent;
    }
    return false;
  }, false);
}

/** A widget as a field on page `page`, whose box starts at `x0`, `y0`; or
 *  null for one that isn't told. */
function fieldOf(
  widget: Widget,
  page: number,
  x0: number,
  y0: number,
  order: ReadonlySet<number>,
): FormField | null {
  const kind = KINDS[fact(() => widget.getFieldType(), '')];
  if (!kind) return null;
  const flags = fact(() => widget.getFlags(), 0);
  if (flags & (HIDDEN | NO_VIEW)) return null;
  const [left, top, right, bottom] = fact(
    () => widget.getBounds(),
    [0, 0, 0, 0],
  );
  const box: [number, number, number, number] = [
    left - x0,
    top - y0,
    right - left,
    bottom - top,
  ];
  if (
    !box.every(
      (side) => Number.isFinite(side) && Math.abs(side) <= MAX_PLACE,
    ) ||
    right < left ||
    bottom < top
  ) {
    return null;
  }
  const name = cleaned(
    fact(() => widget.getName(), ''),
    MAX_FIELD_NAME,
  );
  const text = fact(() => widget.getValue(), '');
  const option = kind === 'radio' ? onState(widget) : null;
  let value: FormField['value'];
  switch (kind) {
    case 'text':
    case 'choice':
      value = text.slice(0, MAX_FIELD_VALUE);
      break;
    case 'tick':
      value = text !== '' && text !== 'Off';
      break;
    case 'radio':
      value = option !== null && text === option;
      break;
    case 'list':
      value = chosen(widget);
      break;
    case 'signature':
      value = fact(
        () => widget.getObject().getInheritable('V').isDictionary(),
        false,
      );
      break;
  }
  const fieldFlags = fact(() => widget.getFieldFlags(), 0);
  const maxLength = kind === 'text' ? fact(() => widget.getMaxLen(), 0) : 0;
  const label = cleaned(
    fact(() => widget.getLabel(), ''),
    MAX_FIELD_NAME,
  ).trim();
  return {
    name,
    kind,
    page,
    box,
    value,
    choices:
      kind === 'choice' || kind === 'list'
        ? fact(() => widget.getOptions(), [])
            .slice(0, MAX_CHOICES)
            .map((one) => cleaned(String(one), MAX_CHOICE))
        : [],
    option: option === null ? null : cleaned(option, MAX_CHOICE),
    readOnly: fact(() => widget.isReadOnly(), false),
    // Bit 2 of a field's flags: it must be filled in.
    needed: (fieldFlags & 2) !== 0,
    multiline: kind === 'text' && fact(() => widget.isMultiline(), false),
    maxLength:
      Number.isInteger(maxLength) && maxLength > 0 && maxLength <= 1_000_000
        ? maxLength
        : null,
    // Said only when they are so, and the label only when it says more
    // than the name.
    ...(label !== '' && label !== name && { label }),
    ...(kind !== 'signature' &&
      isCalculated(widget, order) && { calculated: true }),
    ...(kind === 'list' &&
      (fieldFlags & LIST_SEVERAL) !== 0 && { several: true }),
    ...(kind === 'choice' &&
      (fieldFlags & CHOICE_TYPED) !== 0 && { typed: true }),
  };
}

export const answerFields: AskWork<'fields'> = async (ask, { signal }) => {
  const document = await heldDocument(ask.doc);
  const pdf = document.asPDF();
  const form = fact(() => pdf?.getTrailer().get('Root', 'AcroForm'), undefined);
  const hasForm = fact(() => {
    const list = form?.get('Fields');
    return Boolean(list?.isArray() && list.length > 0);
  }, false);
  if (!hasForm) return [];
  const order = calculatedIn(form);
  const fields: FormField[] = [];
  const count = document.countPages();
  for (let index = 0; index < count && fields.length < MAX_FIELDS; index++) {
    if (index % PAGES_BETWEEN_BREATHS === PAGES_BETWEEN_BREATHS - 1) {
      await breathe();
    }
    if (signal.aborted) throw new WorkFailure(CANCELLED);
    let page;
    try {
      page = document.loadPage(index);
    } catch {
      continue;
    }
    try {
      if (!('getWidgets' in page)) continue;
      const [x0, y0] = fact(() => page.getBounds(), [0, 0, 0, 0]);
      for (const widget of fact(() => page.getWidgets(), [])) {
        if (fields.length >= MAX_FIELDS) break;
        const field = fieldOf(widget, index, x0, y0, order);
        if (field) fields.push(field);
      }
    } finally {
      page.destroy();
    }
  }
  return fields;
};
