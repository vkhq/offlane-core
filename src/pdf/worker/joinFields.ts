// Form fields, when PDFs are joined. The engine copies pages without their
// fields, so each file's are carried here: every field with a widget on a
// page that was kept, with the fields above it, so a field still fills in
// as it did. Fields are known by name, and two files may both have one
// called "Name": filled in as one, typing in either would fill both, so a
// later file's is renamed ("Name_2"). A signature can't be carried into a
// new file and still be valid, so a signed field is left empty.
//
// No Electron import, so tests load it under plain Node.
import {
  type Carrier,
  type PdfDocument,
  type PdfObject,
  nameOf,
  through,
} from './joinCarry';

/** How many levels of fields are followed up from a widget: a real form's
 *  are a few. */
const MAX_DEPTH = 32;

/** Said when a signed PDF was joined, and its signatures left out. */
export const SIGNATURES_LEFT =
  'Signatures were taken out, as a changed PDF would make them invalid. Their fields are left empty to sign again.';

/** Said when a form made for its own app was joined. */
export const XFA_LEFT =
  'A form made to be filled in with its own app is kept as a plain PDF form.';

/**
 * The name for each top-level field, by file, so no two files share one:
 * the first file to use a name keeps it, and a later file's is given the
 * first of "name_2", "name_3"… that no file uses. A file keeps the same
 * name for each of its fields of that name. Null is a field with no name.
 */
export function fieldNames(
  files: readonly (readonly (string | null)[])[],
): (string | null)[][] {
  const used = new Set<string>();
  for (const names of files) {
    for (const name of names) if (name !== null) used.add(name);
  }
  const owner = new Map<string, number>();
  return files.map((names, file) => {
    const renamed = new Map<string, string>();
    return names.map((name) => {
      if (name === null) return null;
      const first = owner.get(name);
      if (first === undefined) {
        owner.set(name, file);
        return name;
      }
      if (first === file) return name;
      const again = renamed.get(name);
      if (again) return again;
      let n = 2;
      while (used.has(`${name}_${n}`)) n += 1;
      const fresh = `${name}_${n}`;
      used.add(fresh);
      renamed.set(name, fresh);
      return fresh;
    });
  });
}

/** What a field's copy doesn't take from it: what it is under and over is
 *  set again from what was kept, and its page is its new one. */
const NOT_CARRIED = new Set(['Parent', 'Kids', 'P']);

/** What may be resources for drawing fields, merged by name, the first
 *  file's kept where two use one name. */
const RESOURCE_KINDS = [
  'Font',
  'XObject',
  'ColorSpace',
  'Pattern',
  'Shading',
  'ExtGState',
];

/** A top-level field carried, the file it came from, and its name there. */
interface Top {
  file: number;
  copy: PdfObject;
  name: string | null;
}

/** The fields of every file joined, and the form they make. */
export class JoinedForm {
  private readonly tops: Top[] = [];
  private readonly resources = new Map<string, Map<string, PdfObject>>();
  private look: PdfObject | null = null;
  private align: PdfObject | null = null;
  private appearances = false;
  /** Whether a signature was left out. */
  signed = false;
  /** Whether a form made for its own app was met. */
  xfa = false;

  /**
   * Carries the fields of `carrier`'s PDF, the `file`th joined, that hold
   * `widgets`: those on the pages kept, already set aside in `carrier` to
   * be filled in as annotations.
   */
  add(carrier: Carrier, file: number, widgets: readonly number[]) {
    if (widgets.length === 0) return;
    const { out, src } = carrier;
    // What each kept widget or field is under, walking up from each widget
    // in turn, stopping where a walk meets one already walked.
    const kept = new Set<number>();
    const above = new Map<number, number>();
    for (const widget of widgets) {
      if (kept.has(widget)) continue;
      kept.add(widget);
      const walked = new Set([widget]);
      let at = widget;
      for (let depth = 0; depth < MAX_DEPTH; depth++) {
        const parent = src.newIndirect(at).resolve().get('Parent');
        if (!parent.isIndirect()) break;
        const number = parent.asIndirect();
        if (walked.has(number)) break;
        if (!parent.resolve().isDictionary()) break;
        above.set(at, number);
        if (kept.has(number)) break;
        kept.add(number);
        walked.add(number);
        at = number;
      }
    }

    // Fields above widgets get a copy each, set aside first so that one may
    // name another.
    const fields = [...kept].filter((number) => !carrier.made.has(number));
    for (const number of fields) carrier.setAside(number);
    for (const number of fields) {
      const made = carrier.made.get(number);
      if (made)
        carrier.fill(made, src.newIndirect(number).resolve(), NOT_CARRIED);
    }

    // What is under each kept field, in the order its file lists them.
    const under = new Map<number, number[]>();
    for (const [child, parent] of above) {
      const list = under.get(parent) ?? [];
      list.push(child);
      under.set(parent, list);
    }
    for (const [parent, children] of under) {
      const made = carrier.made.get(parent);
      if (!made) continue;
      const kids = through(src.newIndirect(parent).resolve().get('Kids'));
      const order = new Map<number, number>();
      if (kids.isArray()) {
        for (let i = 0; i < kids.length; i++) {
          const kid = kids.get(i);
          if (kid.isIndirect() && !order.has(kid.asIndirect())) {
            order.set(kid.asIndirect(), i);
          }
        }
      }
      children.sort(
        (a, b) => (order.get(a) ?? kids.length) - (order.get(b) ?? kids.length),
      );
      const list = out.newArray();
      for (const child of children) {
        const copy = carrier.made.get(child);
        if (!copy) continue;
        copy.put('Parent', made);
        list.push(copy);
      }
      made.put('Kids', list);
    }

    // A signature's value goes, and with it the picture of it.
    for (const widget of widgets) {
      const chain = [widget];
      for (let at = above.get(widget); at !== undefined; at = above.get(at)) {
        if (chain.includes(at)) break;
        chain.push(at);
      }
      const kind = chain
        .map((number) => nameOf(src.newIndirect(number).resolve().get('FT')))
        .find((name) => name !== '');
      if (kind !== 'Sig') continue;
      for (const number of chain) {
        const copy = carrier.made.get(number);
        if (!copy || copy.get('V').isNull()) continue;
        copy.delete('V');
        this.signed = true;
        carrier.made.get(widget)?.delete('AP');
      }
    }

    for (const number of kept) {
      if (above.has(number)) continue;
      const copy = carrier.made.get(number);
      if (!copy) continue;
      const name = through(src.newIndirect(number).resolve().get('T'));
      this.tops.push({
        file,
        copy,
        name: name.isString() ? name.asString() : null,
      });
    }

    const form = through(src.getTrailer().get('Root', 'AcroForm'));
    if (!form.isDictionary()) return;
    if (!form.get('XFA').isNull()) this.xfa = true;
    const look = through(form.get('DA'));
    if (!this.look && look.isString()) this.look = carrier.carry(look);
    const align = through(form.get('Q'));
    if (!this.align && align.isInteger()) this.align = carrier.carry(align);
    const needs = through(form.get('NeedAppearances'));
    if (needs.isBoolean() && needs.asBoolean()) this.appearances = true;
    const resources = through(form.get('DR'));
    if (!resources.isDictionary()) return;
    for (const kind of RESOURCE_KINDS) {
      const named = through(resources.get(kind));
      if (!named.isDictionary()) continue;
      const merged = this.resources.get(kind) ?? new Map<string, PdfObject>();
      named.forEach((value, key) => {
        if (!merged.has(String(key)))
          merged.set(String(key), carrier.carry(value));
      });
      this.resources.set(kind, merged);
    }
  }

  /** Names the fields so no two files share one, and writes the form into
   *  `out`, if any field was kept. */
  write(out: PdfDocument) {
    if (this.tops.length === 0) return;
    const files = Math.max(...this.tops.map((top) => top.file)) + 1;
    const byFile: (string | null)[][] = Array.from({ length: files }, () => []);
    for (const top of this.tops) byFile[top.file].push(top.name);
    const names = fieldNames(byFile);
    const at = Array.from({ length: files }, () => 0);
    const fields = out.newArray();
    for (const top of this.tops) {
      const name = names[top.file][at[top.file]++];
      if (name !== null && name !== top.name) {
        top.copy.put('T', out.newString(name));
      }
      fields.push(top.copy);
    }
    const form = out.newDictionary();
    form.put('Fields', fields);
    if (this.resources.size > 0) {
      const resources = out.newDictionary();
      for (const [kind, named] of this.resources) {
        const dict = out.newDictionary();
        for (const [key, value] of named) dict.put(key, value);
        resources.put(kind, dict);
      }
      form.put('DR', resources);
    }
    if (this.look) form.put('DA', this.look);
    if (this.align) form.put('Q', this.align);
    if (this.appearances) form.put('NeedAppearances', true);
    out.getTrailer().get('Root').put('AcroForm', out.addObject(form));
  }
}
