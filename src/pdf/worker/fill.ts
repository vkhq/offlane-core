// Fills in a PDF's form fields for the `place` job: the text typed, ticks,
// radio buttons, choices and lists, as the person left them on the screen.
//
// Fields are found by their full name, read as the screen was told it (see
// fields.ts), and every place a field is shown is drawn again with its new
// value, so the copy shows it in any app. A value is checked against the
// field it is for as it is in the PDF, as a page may be hostile and the
// file may have changed: a field that isn't there, or a value of the wrong
// kind or not among a list's choices, fails the job, and nothing is saved.
// Read-only fields are left as they are, whatever is asked.
//
// JavaScript in the PDF stays off, so no script checks, formats or works
// out anything from what is filled in.
//
// No Electron import, so tests load it under plain Node.
import { readFile } from 'node:fs/promises';

import type { FieldValue } from '../../../shared/pdf/jobs';
import {
  type FieldKind,
  MAX_CHOICE,
  MAX_FIELD_NAME,
} from '../../../shared/pdf/text';
import { WorkFailure } from './context';
import { type EngineDocument, openPdf } from './engine';
import { KINDS, type Widget, chosen, cleaned, fact, onState } from './fields';
import { CHANGED } from './source';
import { stopIfCancelled } from './write';

type PdfDocument = NonNullable<ReturnType<EngineDocument['asPDF']>>;

/** Said when a copy, opened again, doesn't hold what was filled in. */
export const FIELDS_NOT_KEPT =
  'The fields filled in weren’t kept as they were typed, so the copy wasn’t saved. Try again.';

/** What a field holds once filled in, as the PDF keeps it: the text; a
 *  tick's on or off; the name of the radio button that is on, or '' for
 *  none; a choice's value; a list's values. */
export type Stored =
  | { kind: 'text' | 'choice'; value: string }
  | { kind: 'tick'; value: boolean }
  | { kind: 'radio'; value: string }
  | { kind: 'list'; value: string[] };

/** The name a widget's field is told by. */
const nameOf = (widget: Widget) =>
  cleaned(
    fact(() => widget.getName(), ''),
    MAX_FIELD_NAME,
  );

const kindOf = (widget: Widget): FieldKind | undefined =>
  KINDS[fact(() => widget.getFieldType(), '')];

/** Whether a tick or radio button is on. */
const isOn = (widget: Widget) => {
  const value = fact(() => widget.getValue(), '');
  return value !== '' && value !== 'Off';
};

/** A radio button's name for on, as it is told. */
const optionOf = (widget: Widget) => {
  const on = onState(widget);
  return on === null ? null : cleaned(on, MAX_CHOICE);
};

/** A choice or list's choices as they are shown, and as the PDF keeps
 *  them, side by side. */
function choicesOf(widget: Widget): { shown: string[]; kept: string[] } {
  const shown = fact(() => widget.getOptions(false), []).map((one) =>
    cleaned(String(one), MAX_CHOICE),
  );
  const kept = fact(() => widget.getOptions(true), []).map(String);
  return { shown, kept: kept.length === shown.length ? kept : shown };
}

/** The value the PDF keeps for a choice shown as `text`, if it offers it. */
function keptChoice(widget: Widget, text: string): string | null {
  const { shown, kept } = choicesOf(widget);
  const at = shown.indexOf(text);
  return at < 0 ? null : kept[at];
}

/** Each widget on each page, with its field's name, a page at a time. */
function* widgets(
  pdf: PdfDocument,
  signal: AbortSignal,
): Generator<{ widget: Widget; name: string }> {
  const count = pdf.countPages();
  for (let index = 0; index < count; index++) {
    if (index % 50 === 0) stopIfCancelled(signal);
    const page = pdf.loadPage(index);
    try {
      const all = fact(
        () => ('getWidgets' in page ? page.getWidgets() : []),
        [],
      );
      for (const widget of all) {
        yield { widget, name: nameOf(widget) };
      }
    } finally {
      page.destroy();
    }
  }
}

/**
 * Fills in one place of a field, and gives what it should hold. `stored`
 * is what an earlier place of the same field was given, so each place of
 * a field holds the same.
 */
function fillOne(
  pdf: PdfDocument,
  widget: Widget,
  kind: FieldKind,
  value: FieldValue['value'],
  stored: Stored | undefined,
): Stored {
  switch (kind) {
    case 'text': {
      if (typeof value !== 'string') throw new WorkFailure(CHANGED);
      const most = fact(() => widget.getMaxLen(), 0);
      const letters = [...value];
      const text =
        Number.isInteger(most) && most > 0 && letters.length > most
          ? letters.slice(0, most).join('')
          : value;
      if (fact(() => widget.getValue(), '') !== text) {
        widget.setTextValue(text);
      }
      return { kind, value: text };
    }
    case 'choice': {
      if (typeof value !== 'string') throw new WorkFailure(CHANGED);
      const typed = (fact(() => widget.getFieldFlags(), 0) & (1 << 18)) !== 0;
      const kept =
        stored?.kind === 'choice'
          ? stored.value
          : value === ''
            ? ''
            : (keptChoice(widget, value) ??
              (typed || value === fact(() => widget.getValue(), '')
                ? value
                : null));
      if (kept === null) throw new WorkFailure(CHANGED);
      if (fact(() => widget.getValue(), '') !== kept) {
        widget.setChoiceValue(kept);
      }
      return { kind, value: kept };
    }
    case 'tick': {
      if (typeof value !== 'boolean') throw new WorkFailure(CHANGED);
      if (isOn(widget) !== value) widget.toggle();
      return { kind, value };
    }
    case 'radio': {
      if (typeof value !== 'string') throw new WorkFailure(CHANGED);
      const option = optionOf(widget);
      // The field's value is its buttons' together: the one asked for is
      // turned on, which turns the others off; '' turns off the one on.
      if (value !== '' && option === value && !isOn(widget)) widget.toggle();
      if (value === '' && option !== null && isOn(widget)) {
        const now = fact(() => widget.getValue(), '');
        if (now === onState(widget)) widget.toggle();
      }
      return { kind, value };
    }
    case 'list': {
      if (!Array.isArray(value)) throw new WorkFailure(CHANGED);
      const several = (fact(() => widget.getFieldFlags(), 0) & (1 << 21)) !== 0;
      if (!several && value.length > 1) throw new WorkFailure(CHANGED);
      const { shown, kept } = choicesOf(widget);
      const was = chosen(widget);
      const values =
        stored?.kind === 'list'
          ? stored.value
          : value.map((text) => {
              const at = shown.indexOf(text);
              if (at >= 0) return kept[at];
              // A value the PDF held already stays as it was.
              if (was.includes(text)) return text;
              throw new WorkFailure(CHANGED);
            });
      if (stored === undefined) setList(pdf, widget, values, kept);
      return { kind, value: values };
    }
    default:
      throw new WorkFailure(CHANGED);
  }
}

/** How far up its parents a widget is followed to its field: a file could
 *  make the chain go round. */
const MOST_PARENTS = 32;

/** The dictionary that is a widget's field, which holds its value: the
 *  widget itself, or the nearest parent with a name. */
function fieldObject(widget: Widget) {
  let object = widget.getObject();
  for (let depth = 0; depth < MOST_PARENTS; depth++) {
    if (!object.get('T').isNull()) return object;
    const parent = object.get('Parent');
    if (!parent.isDictionary()) break;
    object = parent;
  }
  return widget.getObject();
}

/** Sets what a list has chosen: its values, and their places among its
 *  choices, which some apps read instead. */
function setList(
  pdf: PdfDocument,
  widget: Widget,
  values: readonly string[],
  kept: readonly string[],
) {
  const field = fieldObject(widget);
  if (values.length === 0) {
    field.delete('V');
    field.delete('I');
    return;
  }
  // Made as strings, never left to be read as names.
  const strings = values.map((value) => pdf.newString(value));
  if (strings.length === 1) field.put('V', strings[0]);
  else {
    const list = pdf.newArray();
    for (const one of strings) list.push(one);
    field.put('V', list);
  }
  const places = pdf.newArray();
  for (const at of values
    .map((value) => kept.indexOf(value))
    .filter((at) => at >= 0)
    .sort((a, b) => a - b)) {
    places.push(pdf.newInteger(at));
  }
  field.put('I', places);
}

/**
 * Fills in `fields` in `pdf`, and gives what each should hold, by name.
 * Every name must be a field in the PDF that can be filled in.
 */
export function fillFields(
  pdf: PdfDocument,
  fields: readonly FieldValue[],
  signal: AbortSignal,
): Map<string, Stored> {
  const stored = new Map<string, Stored>();
  if (fields.length === 0) return stored;
  const wanted = new Map(fields.map((field) => [field.name, field.value]));
  const found = new Set<string>();
  // Radio buttons whose option was one asked for: a value none of them
  // gives is no value the field can hold.
  const options = new Set<string>();
  for (const { widget, name } of widgets(pdf, signal)) {
    if (!wanted.has(name)) continue;
    found.add(name);
    if (optionOf(widget) === wanted.get(name)) options.add(name);
    const kind = kindOf(widget);
    // Left as it is: a read-only field, and a signature field, which is
    // signed by placing a signature on it.
    if (kind === undefined || kind === 'signature') continue;
    if (fact(() => widget.isReadOnly(), true)) continue;
    const had = stored.get(name);
    if (had && had.kind !== kind) throw new WorkFailure(CHANGED);
    const now = fillOne(pdf, widget, kind, wanted.get(name)!, had);
    stored.set(name, now);
    widget.update();
  }
  if (found.size !== wanted.size) throw new WorkFailure(CHANGED);
  for (const [name, now] of stored) {
    if (now.kind === 'radio' && now.value !== '' && !options.has(name)) {
      throw new WorkFailure(CHANGED);
    }
  }
  return stored;
}

/** What a place of a field holds, as `stored` says it. */
function holds(widget: Widget, stored: Stored): boolean {
  switch (stored.kind) {
    case 'text':
    case 'choice':
      return fact(() => widget.getValue(), null) === stored.value;
    case 'tick':
      return isOn(widget) === stored.value;
    case 'radio': {
      const now = fact(() => widget.getValue(), '');
      return stored.value === ''
        ? now === '' || now === 'Off'
        : cleaned(now, MAX_CHOICE) === stored.value;
    }
    case 'list': {
      const now = chosen(widget);
      return (
        now.length === stored.value.length &&
        now.every((one, i) => one === stored.value[i])
      );
    }
  }
}

/** Throws unless every field in `stored` holds, in the saved `pdf`, what
 *  it was given. */
export function checkFilled(
  pdf: PdfDocument,
  stored: ReadonlyMap<string, Stored>,
) {
  if (stored.size === 0) return;
  const seen = new Set<string>();
  // Never cancelled part way: a check either passes or fails.
  for (const { widget, name } of widgets(pdf, new AbortController().signal)) {
    const want = stored.get(name);
    if (!want) continue;
    if (!holds(widget, want)) throw new WorkFailure(FIELDS_NOT_KEPT);
    seen.add(name);
  }
  if (seen.size !== stored.size) throw new WorkFailure(FIELDS_NOT_KEPT);
}

/** Opens the saved `file` afresh, with `password` if it has one, and
 *  checks it holds what was filled in. */
export async function checkFilledIn(
  file: string,
  password: string,
  stored: ReadonlyMap<string, Stored>,
): Promise<void> {
  if (stored.size === 0) return;
  const document = await openPdf(await readFile(file));
  try {
    if (document.needsPassword() && !document.authenticatePassword(password)) {
      throw new WorkFailure(FIELDS_NOT_KEPT);
    }
    const pdf = document.asPDF();
    if (!pdf) throw new WorkFailure(FIELDS_NOT_KEPT);
    checkFilled(pdf, stored);
  } finally {
    document.destroy();
  }
}
