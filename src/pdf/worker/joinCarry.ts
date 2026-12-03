// Carries objects from one PDF into another, for joining files. The engine
// can copy an object and all it names into another PDF, but followed
// blindly that would bring along whatever a value happens to name: a link
// names its page, a page names the tree of every page, and so on until the
// whole file is copied, pages left out included. So what can name a page
// (pages, annotations, form fields, destinations) is walked here, and only
// what can't is handed to the engine to copy as it is.
//
// One carrier is made for each input as it is read, so whatever is used
// more than once in that file (a font, a picture) is carried once.
//
// No Electron import, so tests load it under plain Node.
import { WorkFailure } from './context';
import type { EngineDocument } from './engine';
import { UNREADABLE } from './source';

export type PdfDocument = NonNullable<ReturnType<EngineDocument['asPDF']>>;
export type PdfObject = ReturnType<PdfDocument['newDictionary']>;

/** How deep a value written in place may nest before the file is taken as
 *  damaged: a real one's are a few levels at most. */
const MAX_NESTING = 64;

/** What `object` stands for: the object it names if it names one. One that
 *  isn't there is the engine's shared null, which can't be looked through,
 *  so only a reference is. */
export const through = (object: PdfObject): PdfObject =>
  object.isIndirect() ? object.resolve() : object;

/** The name `object` holds, or empty if it holds none. */
export const nameOf = (object: PdfObject): string => {
  const value = through(object);
  return value.isName() ? value.asName() : '';
};

/** Whether `dict` is an annotation: one on a page, which only comes along
 *  with its page. */
const isAnnotation = (dict: PdfObject) =>
  nameOf(dict.get('Type')) === 'Annot' ||
  (!dict.get('Subtype').isNull() && through(dict.get('Rect')).isArray());

/** Whether `dict` is a form field with fields or widgets under it, which
 *  only comes along with its widgets. */
const isField = (dict: PdfObject) =>
  through(dict.get('Kids')).isArray() &&
  (!dict.get('T').isNull() || !dict.get('FT').isNull());

/** Whether `dict` is an action: what a link, bookmark or field does. */
const isAction = (dict: PdfObject) =>
  dict.get('S').isName() &&
  (dict.get('Type').isNull() || nameOf(dict.get('Type')) === 'Action');

const NOTHING: ReadonlySet<string> = new Set();

/** Carries objects from `src` into `out`. */
export class Carrier {
  /** What has been carried, or set aside to be filled in, by the number of
   *  the object it stands for in `src`. */
  readonly made = new Map<number, PdfObject>();
  private readonly graft;
  private readonly pageNumbers = new Map<number, number>();
  private readonly pageCount: number;
  private named: Map<string, PdfObject> | null = null;

  /**
   * `kept` are the places in `src` of the pages that are kept, and
   * `placeOf` gives the page in `out` that each now is. What names a page
   * left out names nothing once carried. Only the kept pages are looked up,
   * as a file may have many more.
   */
  constructor(
    readonly out: PdfDocument,
    readonly src: PdfDocument,
    kept: Iterable<number>,
    readonly placeOf: (page: number) => PdfObject | null,
  ) {
    this.graft = out.newGraftMap();
    this.pageCount = src.countPages();
    for (const index of kept) {
      const page = src.findPage(index);
      if (page.isIndirect()) this.pageNumbers.set(page.asIndirect(), index);
    }
  }

  /** The place in `src` of the kept page `object` names, or null if it
   *  names none that was kept. A page may be named by reference or, in
   *  links that go to another file, by its number. */
  pageOf(object: PdfObject): number | null {
    if (object.isIndirect()) {
      return this.pageNumbers.get(object.asIndirect()) ?? null;
    }
    if (object.isInteger()) {
      const index = object.asNumber();
      return index >= 0 && index < this.pageCount ? index : null;
    }
    return null;
  }

  /** What `name` stands for among the places `src` names, or null. They
   *  are kept two ways: a tree of names, and in older files a dictionary. */
  namedPlace(name: string): PdfObject | null {
    if (!this.named) {
      this.named = new Map();
      try {
        for (const [key, value] of Object.entries(
          this.src.loadNameTree('Dests'),
        )) {
          this.named.set(key, value);
        }
      } catch {
        // A damaged tree names nothing.
      }
      const old = through(this.src.getTrailer().get('Root', 'Dests'));
      if (old.isDictionary()) {
        old.forEach((value, key) => {
          if (!this.named?.has(String(key))) {
            this.named?.set(String(key), value);
          }
        });
      }
    }
    return this.named.get(name) ?? null;
  }

  /** A new, empty dictionary in `out`, set aside to stand for the object
   *  numbered `number` in `src` once it is filled in. */
  setAside(number: number | null): PdfObject {
    const made = this.out.addObject(this.out.newDictionary());
    if (number !== null) this.made.set(number, made);
    return made;
  }

  /**
   * `object`, from `src`, as it is to be in `out`. A page becomes the page
   * it now is, or nothing if it was left out; an annotation or form field
   * not carried already becomes nothing, as it belongs to a page; anything
   * else is copied, once.
   */
  carry(object: PdfObject, depth = 0): PdfObject {
    if (depth > MAX_NESTING) throw new WorkFailure(UNREADABLE);
    if (object.isIndirect()) {
      const number = object.asIndirect();
      const made = this.made.get(number);
      if (made) return made;
      const page = this.pageNumbers.get(number);
      if (page !== undefined) return this.placeOf(page) ?? this.out.newNull();
      const value = object.resolve();
      if (value.isDictionary() && !value.isStream()) {
        const type = nameOf(value.get('Type'));
        if (type === 'Page' || type === 'Pages') return this.out.newNull();
        if (isAnnotation(value) || isField(value)) return this.out.newNull();
        // An action may go to a page, or lead on to one that does, so it
        // is walked rather than copied whole. It is set aside first, as a
        // chain of actions may come back to itself.
        if (isAction(value)) {
          const made = this.setAside(number);
          this.fill(made, value, NOTHING, depth + 1);
          return made;
        }
      }
      return this.graft.graftObject(object);
    }
    if (object.isDictionary()) {
      const copy = this.out.newDictionary();
      object.forEach((value, key) =>
        copy.put(key, this.carry(value, depth + 1)),
      );
      return copy;
    }
    if (object.isArray()) {
      const copy = this.out.newArray();
      for (let i = 0; i < object.length; i++) {
        copy.push(this.carry(object.get(i), depth + 1));
      }
      return copy;
    }
    // Names, numbers and text hold nothing else.
    return this.graft.graftObject(object);
  }

  /** `object` carried as `carry` does, with the keys in `skip` left out of
   *  it if it is a dictionary. */
  carryWithout(object: PdfObject, skip: ReadonlySet<string>): PdfObject {
    const value = through(object);
    if (!value.isDictionary() || value.isStream()) return this.carry(object);
    const copy = this.out.newDictionary();
    value.forEach((item, key) => {
      if (!skip.has(String(key))) copy.put(key, this.carry(item, 1));
    });
    return copy;
  }

  /** Fills `target` with what `source` holds, but for the keys in `skip`. */
  fill(
    target: PdfObject,
    source: PdfObject,
    skip: ReadonlySet<string>,
    depth = 0,
  ) {
    source.forEach((value, key) => {
      if (!skip.has(String(key))) target.put(key, this.carry(value, depth + 1));
    });
  }
}
