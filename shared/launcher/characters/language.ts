// SPDX-License-Identifier: GPL-3.0-or-later
// Which files of names Character Finder loads for a Mac: English always,
// then the Mac's own language when there is a file for it, a regional file
// after the one it is written against. No Electron, Node or React imports.
import { CHARACTER_LANGUAGES } from './data/languages';

const PARENTS = new Map<string, string | null>(
  CHARACTER_LANGUAGES.map((one) => [one.language, one.parent]),
);

/** Where Spanish is Spain's, and where English is America's: everywhere
 *  else Unicode's data takes Latin American Spanish and world English. */
const SPAIN = new Set(['ES', 'EA', 'IC', 'GQ', 'PH']);
const AMERICAN = new Set([
  'US',
  'CA',
  'PH',
  'PR',
  'GU',
  'VI',
  'AS',
  'MH',
  'MP',
]);

function scriptOf(tag: string): string | undefined {
  return new Intl.Locale(tag).maximize().script;
}

/** The file for a language as macOS names it ("es-AR", "zh-TW", "nb-NO"),
 *  or null when there is none. */
function fileFor(tag: string): string | null {
  let locale: Intl.Locale;
  try {
    locale = new Intl.Locale(tag).maximize();
  } catch {
    return null;
  }
  // Unicode's data files Norwegian Bokmål as plain Norwegian.
  const language = locale.language === 'nb' ? 'no' : locale.language;
  const { script, region } = locale;
  const tries = [`${language}-${script}-${region}`, `${language}-${script}`];
  if (region) {
    tries.push(`${language}-${region}`);
    if (language === 'es' && !SPAIN.has(region)) tries.push('es-419');
    if (language === 'en' && !AMERICAN.has(region)) tries.push('en-GB');
    if (language === 'pt' && region !== 'BR') tries.push('pt-PT');
  }
  const found = tries.find((one) => PARENTS.has(one));
  if (found) return found;
  // The plain file is for the language's usual writing only: Traditional
  // Chinese must not be given Simplified names.
  if (!PARENTS.has(language) || scriptOf(language) !== script) return null;
  return language;
}

/**
 * The files to load, in the order `characterSet` takes them, for the
 * languages the Mac prefers (the first is the one it is set to):
 * ["en"], ["en", "de"], ["en", "es", "es-419", "es-MX"].
 */
export function characterLanguages(preferred: readonly unknown[]): string[] {
  const first = preferred[0];
  const files: string[] = [];
  let file = typeof first === 'string' ? fileFor(first) : null;
  while (file) {
    files.unshift(file);
    file = PARENTS.get(file) ?? null;
  }
  return files[0] === 'en' ? files : ['en', ...files];
}
