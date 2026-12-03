// Filling in a PDF's form: which of its fields can be filled in, the order
// Tab goes through them, what each holds now and what was typed or chosen,
// which needed ones are still empty, and what a save sends. Pure, so the
// page, the handler and the tests all load it.
//
// A field shown in several places (on several pages, or a radio button for
// each of its choices) is one field here, by its full name: filling in one
// place fills in all of them, as it does in the PDF.
//
// No Electron, Node, React or engine imports.
import type { FieldValue } from './jobs';
import {
  type FieldKind,
  type FormField,
  MAX_CHOICE,
  MAX_CHOICES,
  MAX_FIELDS,
  MAX_FIELD_NAME,
  MAX_FIELD_VALUE,
} from './text';

/** The kinds of field that can be filled in here: a signature field is
 *  signed by placing a signature on it instead. */
export type FillKind = Exclude<FieldKind, 'signature'>;

/** A value as a field of each kind holds it: text and choices their text,
 *  a tick whether it is ticked, radio buttons the choice that is on ('' for
 *  none), and a list what is chosen. */
export type FillValue = string | boolean | string[];

/** One field that can be filled in, with each place it is shown. */
export interface FormEntry {
  name: string;
  kind: FillKind;
  /** Where it is shown, in the order Tab goes through them. */
  places: FormField[];
  /** What it holds in the PDF as it was opened. */
  start: FillValue;
  /** What it is called for a person. */
  title: string;
  needed: boolean;
  calculated: boolean;
  choices: string[];
  several: boolean;
  typed: boolean;
  multiline: boolean;
  maxLength: number | null;
}

/** What has been filled in, by field name: only those changed. */
export type Filled = Readonly<Record<string, FillValue>>;

/** Said in the panel when a form is XFA, which only its own app fills. */
export const XFA_FORM = 'This form needs its own app to be filled in.';

/** Said in the panel when fields are worked out by scripts, which never
 *  run here. */
export const CALCULATED =
  'Totals and other fields worked out from others aren’t filled in for you, as scripts in PDFs are turned off. Type them in yourself.';

const KINDS: readonly FieldKind[] = ['text', 'tick', 'radio', 'choice', 'list'];
const isFillKind = (kind: FieldKind): kind is FillKind => KINDS.includes(kind);

/**
 * A field's name as a person reads it: its label if the form gives one, or
 * the last part of its full name without the numbers some apps add
 * ("form1[0].Page1[0].Surname[0]" → "Surname").
 */
export function titleOf(field: Pick<FormField, 'name' | 'label'>): string {
  if (field.label) return field.label;
  const last = field.name.split('.').filter(Boolean).at(-1) ?? field.name;
  const plain = last
    .replace(/\[\d+\]$/u, '')
    .replace(/[_]+/gu, ' ')
    .trim();
  return plain || field.name || 'Field';
}

/** How near two tops are, as a share of the shorter box's height, to be in
 *  one row. */
const SAME_ROW = 0.5;

/** Places in the order a person reads them: by page, then in rows from the
 *  top, then from the left. */
export function inTabOrder(fields: readonly FormField[]): FormField[] {
  return [...fields].sort((a, b) => {
    if (a.page !== b.page) return a.page - b.page;
    const near = Math.min(a.box[3], b.box[3]) * SAME_ROW;
    if (Math.abs(a.box[1] - b.box[1]) > near) return a.box[1] - b.box[1];
    return a.box[0] - b.box[0];
  });
}

/** What a field holds in the PDF, from its places. */
function startOf(kind: FillKind, places: readonly FormField[]): FillValue {
  const first = places[0];
  switch (kind) {
    case 'text':
    case 'choice':
      return typeof first.value === 'string' ? first.value : '';
    case 'tick':
      return places.some((place) => place.value === true);
    case 'radio':
      return places.find((place) => place.value === true)?.option ?? '';
    case 'list':
      return Array.isArray(first.value) ? [...first.value] : [];
  }
}

/**
 * The fields that can be filled in, in Tab order. Read-only fields, which
 * are left as they are, and signature fields aren't among them; nor are
 * places whose kind differs from the first place of their name, as a
 * well-made PDF never has.
 */
export function formEntries(fields: readonly FormField[]): FormEntry[] {
  const byName = new Map<string, FormField[]>();
  for (const field of inTabOrder(fields)) {
    if (field.readOnly || !isFillKind(field.kind) || field.name === '') {
      continue;
    }
    const places = byName.get(field.name);
    if (!places) byName.set(field.name, [field]);
    else if (places[0].kind === field.kind) places.push(field);
  }
  return [...byName.values()].map((places) => {
    const first = places[0];
    const kind = first.kind as FillKind;
    return {
      name: first.name,
      kind,
      places,
      start: startOf(kind, places),
      title: titleOf(places.find((place) => place.label) ?? first),
      needed: places.some((place) => place.needed),
      calculated: places.some((place) => place.calculated === true),
      choices: first.choices,
      several: first.several === true,
      typed: first.typed === true,
      multiline: first.multiline,
      maxLength: first.maxLength,
    };
  });
}

/** Whether two values are the same. */
export function sameValue(a: FillValue, b: FillValue): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((one, i) => one === b[i]);
  }
  return a === b;
}

/** What a field holds now: as filled in, or as it was. */
export const valueOf = (entry: FormEntry, filled: Filled): FillValue =>
  Object.hasOwn(filled, entry.name) ? filled[entry.name] : entry.start;

/** Whether a value fits a field: its kind's type, its length, and for a
 *  list or a fixed choice, among what it offers. */
export function fits(entry: FormEntry, value: unknown): value is FillValue {
  switch (entry.kind) {
    case 'text':
      // A field's most is in letters, as the PDF counts them; the rest
      // is held to the length the reader tells.
      return (
        typeof value === 'string' &&
        value.length <= MAX_FIELD_VALUE &&
        (entry.maxLength === null || [...value].length <= entry.maxLength)
      );
    case 'choice':
      return (
        typeof value === 'string' &&
        value.length <= MAX_FIELD_VALUE &&
        (entry.typed ||
          value === '' ||
          value === entry.start ||
          entry.choices.includes(value))
      );
    case 'tick':
      return typeof value === 'boolean';
    case 'radio':
      return (
        typeof value === 'string' &&
        (value === '' || entry.places.some((place) => place.option === value))
      );
    case 'list':
      return (
        Array.isArray(value) &&
        value.length <= (entry.several ? MAX_CHOICES : 1) &&
        new Set(value).size === value.length &&
        value.every(
          (one) =>
            typeof one === 'string' &&
            (entry.choices.includes(one) ||
              (Array.isArray(entry.start) && entry.start.includes(one))),
        )
      );
  }
}

/** Text as a field takes it: cut to the most it holds. */
export function fitText(entry: FormEntry, text: string): string {
  if (text.length <= MAX_FIELD_VALUE && entry.maxLength === null) return text;
  const most = entry.maxLength ?? Infinity;
  let kept = '';
  let count = 0;
  // Whole letters, never half of one, up to the field's most and the
  // longest a value is told.
  for (const letter of text) {
    if (count >= most || kept.length + letter.length > MAX_FIELD_VALUE) break;
    kept += letter;
    count++;
  }
  return kept;
}

/**
 * `filled` with `entry` holding `value`. A value back to what the PDF holds
 * is no longer a change, so it isn't sent; one that doesn't fit the field
 * changes nothing.
 */
export function withValue(
  filled: Filled,
  entry: FormEntry,
  value: FillValue,
): Filled {
  const next =
    typeof value === 'string' && entry.kind === 'text'
      ? fitText(entry, value)
      : value;
  if (!fits(entry, next)) return filled;
  const had = Object.hasOwn(filled, entry.name);
  if (sameValue(next, entry.start)) {
    if (!had) return filled;
    const { [entry.name]: _gone, ...rest } = filled;
    return rest;
  }
  if (had && sameValue(filled[entry.name], next)) return filled;
  return {
    ...filled,
    [entry.name]: Array.isArray(next) ? [...next] : next,
  };
}

/** Whether a field holds nothing: no text, not ticked, nothing chosen. */
export function isEmpty(value: FillValue): boolean {
  if (typeof value === 'string') return value.trim() === '';
  if (Array.isArray(value)) return value.length === 0;
  return !value;
}

/** The needed fields that are still empty, in Tab order. */
export const neededEmpty = (
  entries: readonly FormEntry[],
  filled: Filled,
): FormEntry[] =>
  entries.filter((entry) => entry.needed && isEmpty(valueOf(entry, filled)));

/** What a run sends: each field changed, in Tab order. */
export const filledList = (
  entries: readonly FormEntry[],
  filled: Filled,
): FieldValue[] =>
  entries.flatMap((entry) =>
    Object.hasOwn(filled, entry.name)
      ? [{ name: entry.name, value: filled[entry.name] }]
      : [],
  );

/** How many fields are filled in. */
export const filledCount = (entries: readonly FormEntry[], filled: Filled) =>
  filledList(entries, filled).length;

/**
 * What was filled in before, as the tab kept it, against the fields there
 * are: only names they have, with values that fit them.
 */
export function keptFilled(
  saved: unknown,
  entries: readonly FormEntry[],
): Filled {
  if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) {
    return {};
  }
  let filled: Filled = {};
  for (const entry of entries) {
    if (!Object.hasOwn(saved, entry.name)) continue;
    const value = (saved as Record<string, unknown>)[entry.name];
    if (fits(entry, value)) filled = withValue(filled, entry, value);
  }
  return filled;
}

// What a run sends, and the handler's check of it. The page may be hostile:
// only names and values a screen makes get through. The worker checks each
// against the PDF's own fields again.

/** What a run sends of what is filled in, as a short text: '' for none. */
export const fillWork = (list: readonly FieldValue[]) =>
  list.length === 0 ? '' : JSON.stringify(list);

function readValue(raw: unknown): FillValue | null {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'string') {
    return raw.length <= MAX_FIELD_VALUE ? raw : null;
  }
  if (Array.isArray(raw) && raw.length <= MAX_CHOICES) {
    const chosen: string[] = [];
    for (const one of raw as unknown[]) {
      if (typeof one !== 'string' || one.length > MAX_CHOICE) return null;
      chosen.push(one);
    }
    return chosen;
  }
  return null;
}

/**
 * What a run was sent of what is filled in, checked whole: one that isn't
 * what a screen makes, a name twice, or more than a form holds, and none
 * are read. '' is none filled in.
 */
export function readFilled(text: unknown): FieldValue[] | null {
  if (text === '') return [];
  if (typeof text !== 'string') return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(raw) || raw.length > MAX_FIELDS) return null;
  const names = new Set<string>();
  const list: FieldValue[] = [];
  for (const item of raw as unknown[]) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      return null;
    }
    const { name, value } = item as Record<string, unknown>;
    if (typeof name !== 'string' || name === '') return null;
    if (name.length > MAX_FIELD_NAME || names.has(name)) return null;
    const checked = readValue(value);
    if (checked === null) return null;
    names.add(name);
    list.push({ name, value: checked });
  }
  return list;
}

// Going through the fields with Tab.

/** A place's key: its field's name and where it is, as two places of one
 *  field are told apart. */
export const placeKey = (place: Pick<FormField, 'name' | 'page' | 'box'>) =>
  `${place.page}:${place.box.map((side) => Math.round(side * 100)).join(',')}:${place.name}`;

/**
 * The place Tab goes to from `from`, or ⇧Tab when `back`: the next in Tab
 * order. Each radio button is a stop of its own, as its choices may be far
 * apart on the page. Null past either end, where Tab leaves the form.
 */
export function nextPlace(
  order: readonly FormField[],
  from: string,
  back: boolean,
): FormField | null {
  const at = order.findIndex((place) => placeKey(place) === from);
  if (at < 0) return null;
  return order[at + (back ? -1 : 1)] ?? null;
}
