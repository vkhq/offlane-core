// SPDX-License-Identifier: GPL-3.0-or-later
// Which of Mozilla's translation models a translation needs. Mozilla
// publishes one model per direction, nearly all to or from English, so two
// languages with no model between them go through English: French to
// German is French → English, then English → German. Worked out here, from
// the directions there are, so what is offered, what a download would
// fetch and what a run uses agree. No Electron, Node or React imports.
import type { LanguageStatus } from '../helper/protocol';

/** The language translations go through when no model joins two others. */
export const PIVOT = 'en';

/** A direction, as its models are published: "fr-en", "en-zh-Hant". */
export type Direction = string;

/** What a direction's part is called in the published list. */
export const directionPart = (direction: Direction) =>
  `translation-${direction}`;

/** The direction a part id names, if it names one. */
export function partDirection(id: string): Direction | null {
  if (!id.startsWith('translation-')) return null;
  const direction = id.slice('translation-'.length);
  return splitDirection(direction) ? direction : null;
}

/** The two languages of a direction: "zh-Hant-en" → ["zh-Hant", "en"].
 *  A language is two or three letters, with a script after it where
 *  Mozilla names one; null for anything else. */
export function splitDirection(
  direction: Direction,
): [from: string, to: string] | null {
  const found =
    /^([a-z]{2,3}(?:-[A-Z][a-z]{3})?)-([a-z]{2,3}(?:-[A-Z][a-z]{3})?)$/.exec(
      direction,
    );
  return found && found[1] !== found[2] ? [found[1], found[2]] : null;
}

/** The direction from `from` to `to`. */
export const directionOf = (from: string, to: string): Direction =>
  `${from}-${to}`;

/**
 * The directions translating from `from` to `to` takes, of those `has`
 * says there are: the one between them, else through English; null if
 * neither way is there. A language to itself takes none.
 */
export function routeOf(
  from: string,
  to: string,
  has: (direction: Direction) => boolean,
): Direction[] | null {
  if (from === to) return [];
  const direct = directionOf(from, to);
  if (has(direct)) return [direct];
  if (from === PIVOT || to === PIVOT) return null;
  const first = directionOf(from, PIVOT);
  const second = directionOf(PIVOT, to);
  return has(first) && has(second) ? [first, second] : null;
}

/**
 * Whether `from` can be translated to `to`: with models on this Mac
 * (`installed`), with models that can be downloaded (`published`), or not
 * at all. As the Mac's own engine answers the same question.
 */
export function routeStatus(
  from: string,
  to: string,
  installed: (direction: Direction) => boolean,
  published: (direction: Direction) => boolean,
): LanguageStatus {
  if (routeOf(from, to, installed)) return 'installed';
  return routeOf(from, to, published) ? 'downloadable' : 'unsupported';
}

/**
 * What translating from `from` to `to` would download, as part ids, in
 * order: the directions its route takes that aren't on this Mac. The
 * route is the one with the fewest missing, a direct model first: French
 * → German, with no model between them, downloads French → English and
 * English → German, or only one of those if the other is already here.
 * Null if no route can be made of what is published.
 */
export function routeDownload(
  from: string,
  to: string,
  installed: (direction: Direction) => boolean,
  published: (direction: Direction) => boolean,
): string[] | null {
  const available = (direction: Direction) =>
    installed(direction) || published(direction);
  const direct = directionOf(from, to);
  const routes: Direction[][] = [];
  if (available(direct)) routes.push([direct]);
  if (from !== PIVOT && to !== PIVOT) {
    const through = [directionOf(from, PIVOT), directionOf(PIVOT, to)];
    if (through.every(available)) routes.push(through);
  }
  if (routes.length === 0) return null;
  const missing = routes.map((route) =>
    route.filter((direction) => !installed(direction)),
  );
  const fewest = missing.reduce((best, one) =>
    one.length < best.length ? one : best,
  );
  return fewest.map(directionPart);
}

/** Every language the directions in `directions` translate from or to,
 *  each once, in the order first met. */
export function languagesOf(directions: readonly Direction[]): string[] {
  const found = new Set<string>();
  for (const direction of directions) {
    const pair = splitDirection(direction);
    if (!pair) continue;
    found.add(pair[0]);
    found.add(pair[1]);
  }
  return [...found];
}

/** The languages text can be translated from, with the directions in
 *  `directions`: each one a route from it starts with. */
export function sourcesOf(directions: readonly Direction[]): string[] {
  const has = new Set(directions);
  const languages = languagesOf(directions);
  return languages.filter((from) =>
    languages.some(
      (to) => to !== from && routeOf(from, to, (one) => has.has(one)),
    ),
  );
}
