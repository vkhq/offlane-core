// SPDX-License-Identifier: GPL-3.0-or-later
// Are These the Same: whether two files hold the same bytes, and, where both
// are text and not too long, which lines differ, as `diff` would show them.
// The lines that differ are found by the longest run the two have in
// common, line by line. No Electron, Node or React imports.

/** The most lines each text may have for its lines to be compared. */
export const MAX_DIFF_LINES = 2000;
/** The largest file read as text. */
export const MAX_TEXT_BYTES = 1024 * 1024;
/** Lines shown around each change, and the most text shown. */
export const CONTEXT_LINES = 2;
export const MAX_DIFF_SHOWN = 20_000;

/** Whether bytes read as text: UTF-8, with no NUL in it. */
export function textOf(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** One line of a comparison: in both, only in the first, only in the
 *  second. */
export type DiffLine = { in: 'both' | 'first' | 'second'; text: string };

/** A text's lines, without the last line break. */
const linesOf = (text: string) => text.replace(/\r?\n$/, '').split(/\r?\n/);

/**
 * Every line of the two texts, in order, each marked as in both or in one,
 * from the longest run of lines they have in common. Null where either has
 * more than MAX_DIFF_LINES lines.
 */
export function diffLines(first: string, second: string): DiffLine[] | null {
  const a = linesOf(first);
  const b = linesOf(second);
  if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES) return null;
  const width = b.length + 1;
  // How many lines, from here on, the two have in common at most.
  const common = new Uint16Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      common[i * width + j] =
        a[i] === b[j]
          ? common[(i + 1) * width + j + 1] + 1
          : Math.max(common[(i + 1) * width + j], common[i * width + j + 1]);
    }
  }
  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      lines.push({ in: 'both', text: a[i] });
      i += 1;
      j += 1;
    } else if (
      i < a.length &&
      (j === b.length ||
        common[(i + 1) * width + j] >= common[i * width + j + 1])
    ) {
      // What the first had goes before what the second has instead.
      lines.push({ in: 'first', text: a[i] });
      i += 1;
    } else {
      lines.push({ in: 'second', text: b[j] });
      j += 1;
    }
  }
  return lines;
}

/**
 * The lines that differ as they are shown: "-" for the first file's, "+"
 * for the second's, with a few lines around each change, "…" where lines
 * are left out, and no more than MAX_DIFF_SHOWN in all.
 */
export function diffText(lines: readonly DiffLine[]): string {
  const near = new Set<number>();
  for (const [at, line] of lines.entries()) {
    if (line.in === 'both') continue;
    for (let k = at - CONTEXT_LINES; k <= at + CONTEXT_LINES; k += 1)
      near.add(k);
  }
  const shown: string[] = [];
  let skipped = false;
  for (const [at, line] of lines.entries()) {
    if (!near.has(at)) {
      skipped = true;
      continue;
    }
    if (skipped && shown.length > 0) shown.push('…');
    skipped = false;
    const mark = line.in === 'first' ? '-' : line.in === 'second' ? '+' : ' ';
    shown.push(`${mark} ${line.text}`);
  }
  const text = shown.join('\n');
  return text.length > MAX_DIFF_SHOWN
    ? `${text.slice(0, MAX_DIFF_SHOWN)}\n…`
    : text;
}

/** How many lines each has that the other doesn't. */
export function diffCounts(lines: readonly DiffLine[]): {
  first: number;
  second: number;
} {
  return {
    first: lines.filter((line) => line.in === 'first').length,
    second: lines.filter((line) => line.in === 'second').length,
  };
}
