// Where links and bookmarks go, when PDFs are joined. A place in a PDF names
// its page by the page's own object, which the engine doesn't carry into
// the joined file, so each one is read here, found among the pages that
// were kept, and written again to point at that page's new place. A place
// on a page left out goes nowhere, so what leads to it is dropped. Places
// given by name are looked up and written out in full, as the names
// themselves aren't kept. Links to the web, an email address or another
// file are carried as they are.
//
// No Electron import, so tests load it under plain Node.
import { type Carrier, type PdfObject, nameOf, through } from './joinCarry';

/** How many names may lead on to another before a place is taken as going
 *  nowhere: a real file's lead straight to a place. */
const MAX_HOPS = 8;

/** A place in the PDF being read: a page, and how it is shown there (fit,
 *  or a point and zoom), as the PDF writes it after the page. */
export interface Place {
  page: number;
  view: PdfObject[];
}

/**
 * The place in `carrier`'s PDF that `value` names, or null if it names
 * none there: a list of a page and its view, a name looked up among the
 * PDF's named places, or a dictionary holding either.
 */
export function placeIn(
  carrier: Carrier,
  value: PdfObject,
  hops = 0,
): Place | null {
  if (hops > MAX_HOPS) return null;
  const place = through(value);
  if (place.isString() || place.isName()) {
    const name = place.isString() ? place.asString() : place.asName();
    const named = carrier.namedPlace(name);
    return named ? placeIn(carrier, named, hops + 1) : null;
  }
  if (place.isDictionary()) return placeIn(carrier, place.get('D'), hops + 1);
  if (!place.isArray() || place.length === 0) return null;
  const page = carrier.pageOf(place.get(0));
  if (page === null) return null;
  const view: PdfObject[] = [];
  for (let i = 1; i < place.length && i < 6; i++) view.push(place.get(i));
  return { page, view };
}

/** `place` written for the joined PDF, or null if its page was left out. */
export function placeOut(carrier: Carrier, place: Place): PdfObject | null {
  const page = carrier.placeOf(place.page);
  if (!page) return null;
  const written = carrier.out.newArray();
  written.push(page);
  for (const part of place.view) written.push(carrier.carry(part));
  if (place.view.length === 0) written.push(carrier.out.newName('Fit'));
  return written;
}

/** The place `value` names, written for the joined PDF, or null if it goes
 *  nowhere there. */
export function carryPlace(
  carrier: Carrier,
  value: PdfObject,
): PdfObject | null {
  const place = placeIn(carrier, value);
  return place ? placeOut(carrier, place) : null;
}

/** What an action's copy doesn't take as it is: where it goes is carried
 *  apart. Those it leads on to are carried as any action is, walked, so
 *  one that goes to a page left out goes nowhere. */
const NOT_CARRIED = new Set(['D']);

/**
 * `action` carried into the joined PDF, or null if it goes to a place in
 * the same file that isn't there any more. Any other action (a web link, a
 * file, a named step such as Next Page) is carried as it is.
 */
export function carryAction(
  carrier: Carrier,
  action: PdfObject,
): PdfObject | null {
  const dict = through(action);
  if (!dict.isDictionary()) return null;
  const carried = carrier.carryWithout(dict, NOT_CARRIED);
  if (nameOf(dict.get('S')) !== 'GoTo') {
    const goes = dict.get('D');
    if (!goes.isNull()) carried.put('D', carrier.carry(goes));
    return carried;
  }
  const place = carryPlace(carrier, dict.get('D'));
  if (!place) return null;
  carried.put('D', place);
  return carried;
}

/**
 * What a link annotation leads to, carried: `keep` is false if it led to a
 * place that isn't in the joined PDF, so the link goes with it; otherwise
 * `dest` or `action` is what it now leads to (neither, if it led nowhere
 * before).
 */
export function carryLink(
  carrier: Carrier,
  link: PdfObject,
): { keep: boolean; dest?: PdfObject; action?: PdfObject } {
  const dest = link.get('Dest');
  if (!dest.isNull()) {
    const place = carryPlace(carrier, dest);
    return place ? { keep: true, dest: place } : { keep: false };
  }
  const action = link.get('A');
  if (!action.isNull()) {
    const carried = carryAction(carrier, action);
    return carried ? { keep: true, action: carried } : { keep: false };
  }
  return { keep: true };
}
