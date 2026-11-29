// Text as the launcher compares it. Its own module, so ranking and frecency
// can both use it without importing each other. No Electron, Node or React
// imports, since main, the launcher page and the unit tests all load it.

/**
 * Text as it is compared: lower case, accents stripped (so "resume" finds
 * "Résumé"), trimmed, with runs of spaces collapsed to one.
 */
export function normalize(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
}
