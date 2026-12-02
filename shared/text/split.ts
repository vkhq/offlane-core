// A document's text in parts: the words a person wrote, to be translated or
// summarized, and everything around them that must come back as it was:
// the blank lines between paragraphs, Markdown's markup, and a subtitle
// file's numbers and times.
//
// Every split gives parts that, joined in order, are the text it was given,
// to the character. So a tool can change the words of each text part and
// join them again, and nothing else in the file moves. A text part never
// starts or ends with white space (that is kept around it), is never empty,
// and two parts of the same kind never sit side by side.
//
// No Electron, Node or React imports, so every side loads it.

/** One part of a document: words (`text`), or what is kept as it is. */
export interface TextPart {
  kind: 'keep' | 'text';
  text: string;
}

/** Builds a list of parts, joining a part to the last when it is of the
 *  same kind, and keeping the white space around words apart from them. */
class Parts {
  readonly list: TextPart[] = [];

  keep(text: string) {
    this.add('keep', text);
  }

  /** Words, with the white space before and after them kept apart. */
  words(text: string) {
    const start = text.length - text.trimStart().length;
    const end = text.trimEnd().length;
    if (end <= start) {
      this.keep(text);
      return;
    }
    this.keep(text.slice(0, start));
    this.add('text', text.slice(start, end));
    this.keep(text.slice(end));
  }

  private add(kind: TextPart['kind'], text: string) {
    if (text === '') return;
    const last = this.list[this.list.length - 1];
    if (last?.kind === kind) last.text += text;
    else this.list.push({ kind, text });
  }
}

/** `text` as its lines, each with the line break that ends it (the last
 *  has none). */
function linesOf(text: string): string[] {
  const lines = text.split('\n').map((line) => `${line}\n`);
  const last = lines.length - 1;
  lines[last] = lines[last].slice(0, -1);
  if (lines[last] === '') lines.pop();
  return lines;
}

const isBlank = (line: string) => line.trim() === '';

/** A line without the line break that ends it, for patterns that look at
 *  the whole line. */
const bare = (line: string) => (line.endsWith('\n') ? line.slice(0, -1) : line);

// ---------------------------------------------------------------------------
// Plain text

/** Plain text in parts: each paragraph, as lines between blank lines, is
 *  one text part, its own line breaks kept within it. */
export function splitPlain(text: string): TextPart[] {
  const parts = new Parts();
  let paragraph = '';
  const flush = () => {
    parts.words(paragraph);
    paragraph = '';
  };
  for (const line of linesOf(text)) {
    if (isBlank(line)) {
      flush();
      parts.keep(line);
    } else {
      paragraph += line;
    }
  }
  flush();
  return parts.list;
}

/** The paragraphs of plain text, in order, each without the white space
 *  around it. */
export const paragraphs = (text: string): string[] =>
  splitPlain(text)
    .filter((part) => part.kind === 'text')
    .map((part) => part.text);

// ---------------------------------------------------------------------------
// Subtitles

/** Blocks that hold no cue in a WebVTT file: its header, notes, styles and
 *  regions. */
const vttBlock = /^(?:﻿)?(?:WEBVTT|NOTE|STYLE|REGION)(?:[ \t]|$)/;

/**
 * An SRT or WebVTT file in parts: each cue's words are one text part, its
 * lines kept within it, and everything else (numbers, identifiers, times
 * with their settings, the header, notes, styles, and any block that isn't
 * a cue) is kept as it is.
 */
export function splitCues(text: string): TextPart[] {
  const parts = new Parts();
  const lines = linesOf(text);
  let at = 0;
  while (at < lines.length) {
    if (isBlank(lines[at])) {
      parts.keep(lines[at++]);
      continue;
    }
    // A block runs to the next blank line.
    let end = at;
    while (end < lines.length && !isBlank(lines[end])) end += 1;
    const block = lines.slice(at, end);
    at = end;
    // The time line is the first or, after a number or identifier, the
    // second; a block with neither is not a cue.
    const time = block.findIndex((line) => line.includes('-->'));
    if (vttBlock.test(block[0]) || time < 0 || time > 1) {
      parts.keep(block.join(''));
      continue;
    }
    parts.keep(block.slice(0, time + 1).join(''));
    parts.words(block.slice(time + 1).join(''));
  }
  return parts.list;
}

// ---------------------------------------------------------------------------
// Markdown

/** A fence that opens or closes code: three or more backticks or tildes,
 *  indented at most three spaces. */
const fencePattern = /^ {0,3}(`{3,}|~{3,})/;
/** A line across the page: three or more of one of - * _, spaced or not. */
const breakPattern = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
/** The line under a heading written over it. */
const underlinePattern = /^ {0,3}(?:=+|-+)[ \t]*$/;
/** A link's target given on a line of its own: [name]: address "title". */
const definitionPattern = /^ {0,3}\[[^\]]+\]:[ \t]*\S/;
/** A block of HTML, or a comment. */
const htmlPattern = /^ {0,3}<(?:!--|\/?[A-Za-z][A-Za-z0-9-]*(?:[\s/>]|$))/;
/** A table's row under its head: pipes, dashes and colons. */
const tableRulePattern =
  /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
/**
 * What starts a line before its words: indentation, quote marks, a list's
 * bullet or number with a task's box, or a heading's hashes.
 */
const prefixPattern =
  /^[ \t]*(?:>[ \t]?)*[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?(?:#{1,6}(?:[ \t]+|$))?/;
/** A heading's closing hashes, which are markup too. */
const closingHashes = /[ \t]+#+[ \t]*$/;

const isBreak = (line: string) => breakPattern.test(bare(line));
const isUnderline = (line: string) => underlinePattern.test(bare(line));
const isTableRule = (line: string) =>
  line.includes('-') && tableRulePattern.test(bare(line));
const isHtml = (line: string) => htmlPattern.test(bare(line));

/** Whether a line starts a list item. */
const isItem = (line: string) =>
  /^[ \t]*(?:>[ \t]?)*[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/.test(line);

/** The line's prefix (see `prefixPattern`). */
const prefixOf = (line: string) => prefixPattern.exec(bare(line))?.[0] ?? '';

/** Whether a line can carry on the paragraph above it: words with no
 *  markup of their own in front. */
function continues(line: string): boolean {
  if (isBlank(line)) return false;
  if (fencePattern.test(line) || isBreak(line)) return false;
  if (isUnderline(line) || isHtml(line)) return false;
  if (line.includes('|') && isTableRule(line)) return false;
  return prefixOf(line).trim() === '';
}

/** A table row in parts: its pipes and the space beside them kept, each
 *  cell's words a text part. */
function tableRow(parts: Parts, line: string) {
  const end = line.endsWith('\n') ? line.length - 1 : line.length;
  // A pipe written as \| is part of a cell's words.
  let cell = '';
  for (let i = 0; i < end; i += 1) {
    const char = line[i];
    if (char === '\\' && line[i + 1] === '|') {
      cell += '\\|';
      i += 1;
    } else if (char === '|') {
      parts.words(cell);
      parts.keep('|');
      cell = '';
    } else {
      cell += char;
    }
  }
  parts.words(cell);
  parts.keep(line.slice(end));
}

/** One line of words with its markup: the prefix and a heading's closing
 *  hashes kept, the rest words. */
function markedLine(parts: Parts, line: string) {
  const prefix = prefixOf(line);
  parts.keep(prefix);
  let rest = line.slice(prefix.length);
  const ending = rest.endsWith('\n') ? '\n' : '';
  rest = rest.slice(0, rest.length - ending.length);
  if (/#/.test(prefix)) {
    const closing = closingHashes.exec(rest);
    if (closing) {
      parts.words(rest.slice(0, closing.index));
      parts.keep(closing[0] + ending);
      return;
    }
  }
  parts.words(rest);
  parts.keep(ending);
}

/**
 * A Markdown document in parts. Kept as they are: front matter, fenced and
 * indented code, HTML blocks, lines across the page, the lines under
 * headings, link definitions, table rules and pipes, and each line's
 * markup in front of its words (indentation, quote marks, bullets and
 * numbers, task boxes, heading hashes). The words of a paragraph, heading,
 * list item or table cell are text parts; a paragraph's lines are one part.
 *
 * Markup within the words (emphasis, links, inline code) stays in its text
 * part: `protectedSpans` says which of it must come back unchanged.
 */
export function splitMarkdown(text: string): TextPart[] {
  const parts = new Parts();
  const lines = linesOf(text);
  let at = 0;

  // Front matter: a block between two lines of three dashes, first thing.
  if (/^---[ \t]*$/.test(lines[0]?.trimEnd() ?? '')) {
    const close = lines.findIndex(
      (line, i) => i > 0 && /^(?:---|\.\.\.)[ \t]*$/.test(line.trimEnd()),
    );
    if (close > 0) {
      parts.keep(lines.slice(0, close + 1).join(''));
      at = close + 1;
    }
  }

  let afterBlank = true;
  let inList = false;
  while (at < lines.length) {
    const line = lines[at];

    if (isBlank(line)) {
      parts.keep(line);
      at += 1;
      afterBlank = true;
      continue;
    }

    // Fenced code, to its closing fence of the same kind, or the end.
    const fence = fencePattern.exec(line);
    if (fence) {
      const mark = fence[1];
      let end = at + 1;
      while (end < lines.length) {
        const closing = fencePattern.exec(lines[end]);
        if (
          closing &&
          closing[1][0] === mark[0] &&
          closing[1].length >= mark.length &&
          lines[end].trim() === closing[1]
        ) {
          break;
        }
        end += 1;
      }
      parts.keep(lines.slice(at, end + 1).join(''));
      at = end + 1;
      afterBlank = false;
      continue;
    }

    // Indented code: after a blank line, not inside a list.
    if (afterBlank && !inList && /^(?: {4}|\t)/.test(line)) {
      let end = at;
      while (
        end < lines.length &&
        (/^(?: {4}|\t)/.test(lines[end]) || isBlank(lines[end]))
      ) {
        end += 1;
      }
      // Blank lines after the code belong to what follows.
      while (end > at && isBlank(lines[end - 1])) end -= 1;
      parts.keep(lines.slice(at, end).join(''));
      at = end;
      afterBlank = false;
      continue;
    }

    // HTML, to the next blank line; a comment, to its end.
    if (isHtml(line)) {
      let end = at;
      if (/^ {0,3}<!--/.test(line)) {
        while (end < lines.length && !lines[end].includes('-->')) end += 1;
        end += 1;
      } else {
        while (end < lines.length && !isBlank(lines[end])) end += 1;
      }
      parts.keep(lines.slice(at, end).join(''));
      at = end;
      afterBlank = false;
      continue;
    }

    if (
      isBreak(line) ||
      definitionPattern.test(line) ||
      (!afterBlank && isUnderline(line))
    ) {
      parts.keep(line);
      at += 1;
      afterBlank = false;
      continue;
    }

    // A table: a row of cells over a rule, and the rows under it.
    if (
      line.includes('|') &&
      at + 1 < lines.length &&
      isTableRule(lines[at + 1])
    ) {
      tableRow(parts, line);
      parts.keep(lines[at + 1]);
      at += 2;
      while (
        at < lines.length &&
        !isBlank(lines[at]) &&
        lines[at].includes('|')
      ) {
        tableRow(parts, lines[at]);
        at += 1;
      }
      afterBlank = false;
      continue;
    }

    // A line of words, with the lines that carry it on.
    if (isItem(line)) inList = true;
    else if (afterBlank && !/^[ \t]/.test(line)) inList = false;
    const heading = /#/.test(prefixOf(line));
    let end = at + 1;
    if (!heading) {
      while (end < lines.length && continues(lines[end])) end += 1;
    }
    // The first line's markup is kept; the lines after it carry on its
    // words, so their indentation goes with them.
    const prefix = prefixOf(line);
    if (end === at + 1) {
      markedLine(parts, line);
    } else {
      parts.keep(prefix);
      parts.words(lines.slice(at, end).join('').slice(prefix.length));
    }
    at = end;
    afterBlank = false;
  }
  return parts.list;
}

// ---------------------------------------------------------------------------
// What stays as it is within words

/** Where in a text part something starts and ends, `end` not included. */
export interface Span {
  start: number;
  end: number;
}

/**
 * What starts with "<" and is kept: an address (<https://…>, <name@host>),
 * a comment, an HTML tag, a subtitle's tag (<i>, <v Speaker>, <c.yellow>)
 * or a karaoke time (<00:01.500>).
 */
const tagPattern =
  /^<(?:[a-z][a-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@]+@[^\s<>]+|!--[\s\S]*?--|\/?[A-Za-z][A-Za-z0-9-]*(?:[.\s][^<>]*)?|(?:\d{1,3}:)?\d{1,2}:\d{1,2}\.\d{1,3})>/i;

/**
 * The places in `words` (a text part of Markdown or a subtitle cue) that
 * must come back exactly as they are: inline code, a link's target and
 * title after its words, a reference after a link's words, an address in
 * angle brackets, an address written out, an HTML tag or entity, and a
 * subtitle's {\an8}-style override. In order, never overlapping.
 */
export function protectedSpans(words: string): Span[] {
  const spans: Span[] = [];
  let at = 0;
  const push = (start: number, end: number) => {
    if (end > start) spans.push({ start, end });
  };
  while (at < words.length) {
    const char = words[at];
    const rest = words.slice(at);

    // Inline code: a run of backticks, to the next run of the same length.
    if (char === '`') {
      const run = /^`+/.exec(rest)![0];
      const close = findRun(words, run, at + run.length);
      if (close >= 0) {
        push(at, close + run.length);
        at = close + run.length;
        continue;
      }
      at += run.length;
      continue;
    }

    // A link's or picture's target, after its words: ](address "title").
    if (char === ']' && words[at + 1] === '(') {
      const close = closingParen(words, at + 1);
      if (close >= 0) {
        push(at, close + 1);
        at = close + 1;
        continue;
      }
    }
    // A reference after a link's words: ][name].
    if (char === ']' && words[at + 1] === '[') {
      const close = words.indexOf(']', at + 2);
      if (close >= 0) {
        push(at, close + 1);
        at = close + 1;
        continue;
      }
    }

    // An address in angle brackets, or an HTML tag or comment.
    if (char === '<') {
      const tag = tagPattern.exec(rest);
      if (tag) {
        push(at, at + tag[0].length);
        at += tag[0].length;
        continue;
      }
    }

    // An HTML entity: &amp; &#233; &#xE9;.
    if (char === '&') {
      const entity =
        /^&(?:[A-Za-z][A-Za-z0-9]{1,31}|#\d{1,7}|#x[0-9A-Fa-f]{1,6});/.exec(
          rest,
        );
      if (entity) {
        push(at, at + entity[0].length);
        at += entity[0].length;
        continue;
      }
    }

    // A subtitle override, as {\an8} or {\i1}.
    if (char === '{' && words[at + 1] === '\\') {
      const close = words.indexOf('}', at);
      if (close >= 0) {
        push(at, close + 1);
        at = close + 1;
        continue;
      }
    }

    // An address written out, to the first space, without the full stop
    // or bracket a sentence puts after it.
    if (/[hw]/i.test(char) && (at === 0 || /[\s(["']/.test(words[at - 1]))) {
      const address = /^(?:https?:\/\/|www\.)[^\s<>]+/i.exec(rest);
      if (address) {
        const found = address[0].replace(/[.,;:!?'")\]]+$/, '');
        push(at, at + found.length);
        at += found.length;
        continue;
      }
    }

    at += 1;
  }
  return spans;
}

/** Where the next run of exactly `run`'s backticks starts, from `from`;
 *  -1 if there is none. */
function findRun(text: string, run: string, from: number): number {
  let at = text.indexOf(run, from);
  while (at >= 0) {
    const before = text[at - 1];
    const after = text[at + run.length];
    if (before !== '`' && after !== '`') return at;
    // Past this longer run.
    let end = at;
    while (text[end] === '`') end += 1;
    at = text.indexOf(run, end);
  }
  return -1;
}

/** Where the bracket that closes the one at `open` is, brackets within it
 *  counted and a quoted title passed over; -1 if it isn't closed. */
function closingParen(text: string, open: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < text.length; i += 1) {
    const char = text[i];
    if (char === '\\') {
      i += 1;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (
      (char === '"' || char === "'") &&
      depth === 1 &&
      /\s/.test(text[i - 1] ?? '')
    ) {
      quote = char;
      continue;
    }
    if (char === '\n') return -1;
    if (char === '(') depth += 1;
    else if (char === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// ---------------------------------------------------------------------------
// By kind

/** How a document's text is split, by the kind of text it is. */
export function splitText(
  text: string,
  kind: 'plain' | 'markdown' | 'srt' | 'vtt',
): TextPart[] {
  switch (kind) {
    case 'markdown':
      return splitMarkdown(text);
    case 'srt':
    case 'vtt':
      return splitCues(text);
    case 'plain':
      return splitPlain(text);
  }
}

/** The parts joined again: the text they were split from. */
export const joinParts = (parts: readonly TextPart[]): string =>
  parts.map((part) => part.text).join('');
