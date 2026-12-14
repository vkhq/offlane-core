// SPDX-License-Identifier: GPL-3.0-or-later
// Regular expressions written with characters outside ASCII, the way the
// core's own are, for a test to build into a bundle and run from there.

/** Each one, with the text it is tried on. */
export const CASES: readonly [RegExp, string][] = [
  [/it’s/, 'it’s here'],
  [/[“”"]/g, '“quoted” and "plain"'],
  [/(\d+)\s*[x×]\s*(\d+)/u, '1920 × 1080'],
  [/\s*(?:…|\.\.\.)$/, 'Open…'],
  [/^[\p{L}’]+$/u, 'don’t'],
  // Escaped, which only means the character itself.
  // oxlint-disable-next-line no-useless-escape
  [/a\’b/, 'a’b'],
  // Beyond the first plane: one character with the flag, two units without.
  [/^😀$/u, '😀'],
  [/^😀$/, '😀'],
  [/^.$/u, '😀'],
  [/[😀]/u, 'x😀'],
  // Half of the pair, as a class without the flag means.
  // oxlint-disable-next-line no-misleading-character-class
  [/[😀]/, 'x😀'],
];

/** What each case finds. */
export const found = (): (string[] | null)[] =>
  CASES.map(([pattern, text]) => {
    pattern.lastIndex = 0;
    return pattern.global
      ? text.match(pattern)
      : (pattern.exec(text)?.slice() ?? null);
  });

/** Where this line's call to `found` is, for the source map to be checked
 *  against. */
export const afterOne = () => [/×/.test('×'), found()];
