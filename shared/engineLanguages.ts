// SPDX-License-Identifier: GPL-3.0-or-later
// Languages for the downloaded engines that take them one by one:
// Tesseract, with a file for each language it reads, and Mozilla's
// translation engine, with a model for each direction. Which languages
// each offers, which parts one of them is, how the list is ordered and
// searched, and what the sheets say, worked out here as plain logic so
// main and the page agree. Main alone knows what is published and
// installed; the page names a language by its code and is told names,
// sizes and whether each is on this Mac.
//
// No Electron, Node or React imports.

import {
  type DownloadPart,
  type EngineArea,
  type EngineDefinition,
  engineDefinition,
} from './engines';
import { languageLabel, orderChoices } from './helper/reasons';
import { isLanguageCode } from './languages';
import { TESSERACT_LANGUAGES, tesseractCode } from './text/tesseract';
import {
  PIVOT,
  directionOf,
  directionPart,
  partDirection,
  splitDirection,
} from './text/translationRoutes';

/** A downloaded engine whose languages are downloaded one by one, by area
 *  and id; undefined for any other, or one never known. */
export function languageEngine(
  area: unknown,
  id: unknown,
): (EngineDefinition & { parts: readonly string[] }) | undefined {
  if (typeof area !== 'string') return undefined;
  const found = engineDefinition(area as EngineArea, id);
  return found?.kind === 'download' &&
    found.addsLanguages &&
    (found.parts?.length ?? 0) > 0
    ? (found as EngineDefinition & { parts: readonly string[] })
    : undefined;
}

/**
 * Whether an engine has no language of its own until one is chosen
 * (Mozilla's: its program alone translates nothing), so downloading it
 * starts by choosing a language rather than with its own sheet.
 */
export const needsLanguage = (area: unknown, id: unknown): boolean => {
  const engine = languageEngine(area, id);
  return !!engine && engine.parts.length < 2;
};

/** The part holding Tesseract's fast file for the language its code
 *  names. Only the fast files are offered here: they are the ones each
 *  language starts with. */
const tessdataFast = (code: string) => `tessdata-fast-${code}`;

/** Every language code `engineId` could offer, from the ids of the parts
 *  published (`catalog`), in no order; English is left out of Mozilla's,
 *  as every direction goes to or from it. */
function candidates(engineId: string, catalog: readonly string[]): string[] {
  if (engineId === 'tesseract') return Object.values(TESSERACT_LANGUAGES);
  if (engineId !== 'mozilla-translation') return [];
  const found = new Set<string>();
  for (const id of catalog) {
    const direction = partDirection(id);
    const pair = direction ? splitDirection(direction) : null;
    if (!pair || !pair.includes(PIVOT)) continue;
    found.add(pair[0] === PIVOT ? pair[1] : pair[0]);
  }
  return [...found];
}

/**
 * The parts downloading language `code` for engine `engineId` takes, of
 * those `published` says are offered for this Mac: Tesseract's fast file
 * for it; for Mozilla's, the directions to and from English that are
 * published. Null for a code that isn't one of the engine's languages,
 * or none of whose parts is published: a page can't have anything else
 * fetched by naming a language.
 */
export function languageParts(
  engineId: string,
  code: unknown,
  published: (id: string) => boolean,
): string[] | null {
  if (!isLanguageCode(code)) return null;
  if (engineId === 'tesseract') {
    const file = tesseractCode(code);
    return file && published(tessdataFast(file)) ? [tessdataFast(file)] : null;
  }
  if (engineId !== 'mozilla-translation' || code === PIVOT) return null;
  const ids = [directionOf(code, PIVOT), directionOf(PIVOT, code)]
    .filter((direction) => splitDirection(direction) !== null)
    .map(directionPart)
    .filter(published);
  return ids.length > 0 ? ids : null;
}

/** One language an engine offers, as the language sheet lists it. */
export type EngineLanguage = {
  /** The app's code for it, as the Language option holds it: "fr". */
  code: string;
  /** What its files come to, in bytes. */
  bytes: number;
  /** All of its files are on this Mac. */
  downloaded: boolean;
};

/**
 * Every language `engineId` offers for this Mac: each whose parts are
 * published here (`part`), with their size, and whether all are
 * installed. A Tesseract language counts as downloaded with either of its
 * files, as the engine reads whichever is there.
 */
export function engineLanguages(
  engineId: string,
  catalog: readonly string[],
  part: (id: string) => DownloadPart | null,
  installed: (id: string) => boolean,
): EngineLanguage[] {
  return candidates(engineId, catalog).flatMap((code) => {
    const ids = languageParts(engineId, code, (id) => part(id) !== null);
    if (!ids) return [];
    const bytes = ids.reduce((sum, id) => sum + (part(id)?.bytes ?? 0), 0);
    const file = engineId === 'tesseract' ? tesseractCode(code) : null;
    const downloaded = file
      ? installed(tessdataFast(file)) || installed(`tessdata-best-${file}`)
      : ids.every(installed);
    return [{ code, bytes, downloaded }];
  });
}

/** Folded for searching: lower case, and with no accents, so "Malt"
 *  finds "Maltese" and "Maori" finds "Māori". */
const folded = (text: string) =>
  text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/**
 * The languages the sheet lists: the person's own languages first, in
 * their order (`preferred`, the system's), then the rest by name; with a
 * search, only those whose name or code has it.
 */
export function languageRows(
  languages: readonly EngineLanguage[],
  preferred: readonly string[],
  search = '',
): (EngineLanguage & { name: string })[] {
  const query = folded(search.trim());
  const byCode = new Map(languages.map((one) => [one.code, one]));
  return orderChoices([...byCode.keys()], preferred).flatMap((code) => {
    const name = languageLabel(code);
    if (
      query &&
      !folded(name).includes(query) &&
      !folded(code).startsWith(query)
    ) {
      return [];
    }
    return [{ ...byCode.get(code)!, name }];
  });
}

/** What a download of one language is known by among the downloads, beside
 *  the engines': "tesseract/fr". */
export const languageKey = (engineId: string, code: string) =>
  `${engineId}/${code}`;

/** The words that open the language sheet for an engine: "Add Language…",
 *  or for Mozilla's, whose languages each come with two directions, "Add
 *  Languages…". */
export const addWords = (engineId: string) =>
  engineId === 'mozilla-translation' ? 'Add Languages…' : 'Add Language…';

/** The language sheet's title: "Add a Language to Tesseract". */
export const languagesTitle = (engine: Pick<EngineDefinition, 'name'>) =>
  `Add a Language to ${engine.name}`;

/** What the language sheet says above its list. */
export const languagesIntro = (engineId: string) =>
  engineId === 'mozilla-translation'
    ? 'Each language downloads its models to and from English; two other languages are translated through English.'
    : 'Each language is one file, kept on this Mac. Automatic reads English and every language downloaded.';

/** The download sheet's title for one language: "Download French for
 *  Tesseract". */
export const languageSheetTitle = (
  engine: Pick<EngineDefinition, 'name'>,
  language: string,
) => `Download ${languageLabel(language)} for ${engine.name}`;
