// SPDX-License-Identifier: GPL-3.0-or-later
// Formatted snippets: text written with a few marks (**bold**, *italic*,
// `code`, [a link](https://…), "- " for a list), made into what the
// clipboard holds for an app that takes formatting (HTML and RTF) and plain
// text for one that doesn't. Only these marks are read, so a snippet never
// carries markup from anywhere else. No Electron, Node or React imports.

/** How a snippet's text is read: as it is, or with marks for formatting. */
export const SNIPPET_FORMATS = ['plain', 'markdown'] as const;
export type SnippetFormat = (typeof SNIPPET_FORMATS)[number];

export const isSnippetFormat = (value: unknown): value is SnippetFormat =>
  SNIPPET_FORMATS.includes(value as SnippetFormat);

/** How the letters of an expansion are changed to follow how its keyword
 *  was typed: left as they are, the first one made a capital, or all. */
export type LetterCase = 'as-is' | 'capital' | 'upper';

/** A stretch of text with one style. */
interface Run {
  text: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  link?: string;
}

/** A paragraph, or one item of a list; its lines are kept. */
interface Block {
  item: boolean;
  lines: Run[][];
}

/** What a formatted snippet comes to. */
export interface Rendered {
  text: string;
  html: string;
  rtf: string;
  /** Where the cursor goes in `text`, if it was marked. */
  cursorOffset?: number;
}

/** Marks the cursor's place while the text is read; it can't be typed. */
const CURSOR = '\uE000';

/** The characters a mark is made of: one with a backslash before it is
 *  only itself. */
const MARKS = /[\\`*_[\]()<>#-]/g;

/** Puts a backslash before each mark, so text filled in is never read as
 *  formatting. */
export const escapeMarks = (text: string): string =>
  text.replace(MARKS, (mark) => `\\${mark}`);

/** One mark, as it follows a backslash. */
const ESCAPED = /^[\\`*_[\]()<>#-]$/;

/** Links that may be followed: never a script or a file. */
const SAFE_LINK = /^(?:https?:\/\/|mailto:)[^\s<>"]+$/i;

/** The inline marks of one line, as runs. */
function inline(line: string): Run[] {
  const runs: Run[] = [];
  let bold = false;
  let italic = false;
  let text = '';
  const flush = () => {
    if (!text) return;
    runs.push({
      text,
      ...(bold && { bold: true }),
      ...(italic && { italic: true }),
    });
    text = '';
  };
  let i = 0;
  while (i < line.length) {
    const c = line[i];
    if (c === '\\' && i + 1 < line.length && ESCAPED.test(line[i + 1])) {
      text += line[i + 1];
      i += 2;
      continue;
    }
    if (c === '`') {
      const end = line.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        runs.push({ text: line.slice(i + 1, end), code: true });
        i = end + 1;
        continue;
      }
    }
    if (c === '[') {
      const link = /^\[([^\]\n]+)\]\(([^)\s]+)\)/.exec(line.slice(i));
      if (link && SAFE_LINK.test(link[2])) {
        flush();
        for (const run of inline(link[1])) {
          runs.push({
            ...run,
            ...(bold && { bold: true }),
            ...(italic && { italic: true }),
            link: link[2],
          });
        }
        i += link[0].length;
        continue;
      }
    }
    if (c === '*' && line[i + 1] === '*') {
      flush();
      bold = !bold;
      i += 2;
      continue;
    }
    // An underscore between two letters is part of a word (snake_case).
    const inWord =
      c === '_' && /\w/.test(line[i - 1] ?? '') && /\w/.test(line[i + 1] ?? '');
    if (c === '*' || (c === '_' && !inWord)) {
      flush();
      italic = !italic;
      i += 1;
      continue;
    }
    text += c;
    i += 1;
  }
  flush();
  return runs;
}

/** The text in paragraphs and list items. */
function blocks(source: string): Block[] {
  const out: Block[] = [];
  let open: Block | null = null;
  for (const line of source.replace(/\r\n?/g, '\n').split('\n')) {
    const item = /^[-*] (.*)$/.exec(line);
    if (item) {
      open = { item: true, lines: [inline(item[1])] };
      out.push(open);
    } else if (line.trim() === '') {
      open = null;
    } else if (open && !open.item) {
      open.lines.push(inline(line));
    } else {
      open = { item: false, lines: [inline(line)] };
      out.push(open);
    }
  }
  return out;
}

/** Changes the letters of every run, links' targets left as they are. */
function withCase(all: Block[], letters: LetterCase): Block[] {
  if (letters === 'as-is') return all;
  let first = true;
  const change = (text: string): string => {
    if (letters === 'upper') return text.toLocaleUpperCase();
    if (!first) return text;
    return text.replace(/\p{L}/u, (letter) => {
      first = false;
      return letter.toLocaleUpperCase();
    });
  };
  return all.map((block) => ({
    ...block,
    lines: block.lines.map((runs) =>
      runs.map((run) => ({ ...run, text: change(run.text) })),
    ),
  }));
}

const plainOf = (all: Block[]): string =>
  all
    .map((block, index) => {
      const text = block.lines
        .map((runs) => runs.map((run) => run.text).join(''))
        .join('\n');
      const gap =
        index === 0 ? '' : block.item && all[index - 1].item ? '\n' : '\n\n';
      return `${gap}${block.item ? `• ${text}` : text}`;
    })
    .join('');

const escapeHtml = (text: string): string =>
  text.replace(
    /[&<>"']/g,
    (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        c
      ] ?? c,
  );

function htmlRun(run: Run): string {
  let html = escapeHtml(run.text);
  if (run.code) html = `<code>${html}</code>`;
  if (run.italic) html = `<em>${html}</em>`;
  if (run.bold) html = `<strong>${html}</strong>`;
  if (run.link) html = `<a href="${escapeHtml(run.link)}">${html}</a>`;
  return html;
}

function htmlOf(all: Block[]): string {
  let html = '';
  let list = false;
  for (const block of all) {
    const inner = block.lines
      .map((runs) => runs.map(htmlRun).join(''))
      .join('<br>');
    if (block.item && !list) html += '<ul>';
    if (!block.item && list) html += '</ul>';
    list = block.item;
    html += block.item ? `<li>${inner}</li>` : `<p>${inner}</p>`;
  }
  if (list) html += '</ul>';
  return `<meta charset="utf-8">${html}`;
}

/** Text as RTF writes it: its own marks escaped, and anything past ASCII
 *  as a Unicode escape, each half of a pair on its own. */
function escapeRtf(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    const char = text[i];
    if (char === '\\' || char === '{' || char === '}') out += `\\${char}`;
    else if (char === '\t') out += '\\tab ';
    else if (c < 0x20) continue;
    else if (c < 0x80) out += char;
    else out += `\\u${c > 0x7fff ? c - 0x10000 : c}?`;
  }
  return out;
}

function rtfRun(run: Run): string {
  let rtf = escapeRtf(run.text);
  if (run.code) rtf = `{\\f1 ${rtf}}`;
  if (run.italic) rtf = `{\\i ${rtf}}`;
  if (run.bold) rtf = `{\\b ${rtf}}`;
  if (run.link) {
    const target = run.link.replace(/["\\{}]/g, '');
    rtf = `{\\field{\\*\\fldinst{HYPERLINK "${target}"}}{\\fldrslt{\\ul ${rtf}}}}`;
  }
  return rtf;
}

function rtfOf(all: Block[]): string {
  const body = all
    .map((block, index) => {
      const inner = block.lines
        .map((runs) => runs.map(rtfRun).join(''))
        .join('\\line ');
      const gap =
        index === 0
          ? ''
          : block.item && all[index - 1].item
            ? '\\par '
            : '\\par\\par ';
      return `${gap}${block.item ? `\\u8226? ${inner}` : inner}`;
    })
    .join('');
  return `{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Helvetica;}{\\f1 Menlo;}}\\f0\\fs24 ${body}}`;
}

/** The runs with the cursor's mark taken out, once its place is known. */
function withoutCursor(all: Block[]): Block[] {
  return all.map((block) => ({
    ...block,
    lines: block.lines.map((runs) =>
      runs
        .map((run) => ({ ...run, text: run.text.replaceAll(CURSOR, '') }))
        .filter((run) => run.text !== ''),
    ),
  }));
}

/**
 * A formatted snippet, already filled in, as plain text, HTML and RTF, its
 * letters changed as asked. `cursorOffset` is where {cursor} was in
 * `source`; it comes back as the place in the plain text.
 */
export function renderMarks(
  source: string,
  letters: LetterCase = 'as-is',
  cursorOffset?: number,
): Rendered {
  // Its mark can't be typed, so any there is taken out first.
  const before = (
    cursorOffset === undefined ? '' : source.slice(0, cursorOffset)
  ).replaceAll(CURSOR, '');
  const after = (
    cursorOffset === undefined ? source : source.slice(cursorOffset)
  ).replaceAll(CURSOR, '');
  const marked =
    cursorOffset === undefined ? after : `${before}${CURSOR}${after}`;
  const read = withCase(blocks(marked), letters);
  const withMark = plainOf(read);
  const found = withMark.indexOf(CURSOR);
  const clean = withoutCursor(read);
  return {
    text: plainOf(clean),
    html: htmlOf(clean),
    rtf: rtfOf(clean),
    ...(found >= 0 && { cursorOffset: found }),
  };
}

/**
 * Plain text with its letters changed as asked, and where the cursor then
 * is: a letter can grow as it is made a capital ("ß" is "SS").
 */
export function changeCase(
  text: string,
  letters: LetterCase,
  cursorOffset?: number,
): { text: string; cursorOffset?: number } {
  const at = cursorOffset ?? text.length;
  let before = text.slice(0, at);
  let after = text.slice(at);
  if (letters === 'upper') {
    before = before.toLocaleUpperCase();
    after = after.toLocaleUpperCase();
  } else if (letters === 'capital') {
    const capital = (part: string) =>
      part.replace(/\p{L}/u, (letter) => letter.toLocaleUpperCase());
    if (/\p{L}/u.test(before)) before = capital(before);
    else after = capital(after);
  }
  return {
    text: before + after,
    ...(cursorOffset !== undefined && { cursorOffset: before.length }),
  };
}
