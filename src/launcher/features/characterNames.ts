// SPDX-License-Identifier: GPL-3.0-or-later
// Reads Character Finder's names for a language other than English from
// the file the build puts beside the core. English is in the core itself;
// the rest, forty languages of which a Mac uses one or two, are read when
// the grid is first opened. No Electron import.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { CHARACTER_LANGUAGES } from '../../../shared/launcher/characters/data/languages';

/** The folder beside the built core that the build copies the names into. */
export const BUILT_CHARACTERS = 'characters';

/** Where the names are while the code runs from source, from this file. */
const SOURCE = path.join(
  '..',
  '..',
  '..',
  'shared',
  'launcher',
  'characters',
  'data',
);

/** The languages there is a file for besides English, which is bundled. */
export const NAMES_FILES: readonly string[] = CHARACTER_LANGUAGES.map(
  ({ language }) => language,
).filter((language) => language !== 'en');

/** The folder the names are in: beside the built core, or, running from
 *  source, where they are kept. Null if it isn't there. */
export function characterNamesFolder(from: string = __dirname): string | null {
  for (const folder of [
    path.join(from, BUILT_CHARACTERS),
    path.join(from, SOURCE),
  ]) {
    if (existsSync(path.join(folder, `${NAMES_FILES[0]}.json`))) return folder;
  }
  return null;
}

/**
 * The names for a language, as its file holds them, or null: for a
 * language there is no file for (so nothing but a listed name is ever made
 * into a path), and for a file that is missing or can't be read. Whether
 * it fits the characters is for whoever uses it to check.
 */
export function readCharacterNames(
  language: string,
  folder: string | null = characterNamesFolder(),
): unknown {
  if (folder === null || !NAMES_FILES.includes(language)) return null;
  try {
    return JSON.parse(
      readFileSync(path.join(folder, `${language}.json`), 'utf8'),
    );
  } catch {
    return null;
  }
}
