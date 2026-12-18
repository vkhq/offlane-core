// SPDX-License-Identifier: GPL-3.0-or-later
// Finds the files a page of HTML uses, and copies those that are beside it
// into the job's folder, where the printer may load them (../print.ts lets
// a page load nothing outside that folder). What is copied keeps its place
// relative to the page, so the page needn't be changed to find it.
//
// The page is anyone's, so finding is only reading: tags, attributes and
// style sheets are looked through once from start to end, never with a
// pattern that could go back over what it read, and nothing found is
// trusted further than being a name to look for. A file is copied only
// when its type fits what named it (a picture for a picture, a style sheet
// for a style sheet), by its name and by the file any link leads to; it is
// a file, really inside the page's folder through any link; and it fits in
// what a PDF job may write. The type rule keeps a page from printing any
// other file in its folder, such as a diary beside it named as a frame.
// Nothing is brought from a hidden folder or file, or from a Library
// folder, or that has more than one name on the disk, as an AI app's own
// files are never taken from there: a page in a folder it was given must
// not reach past those rules by naming what is beside it. Anything on the
// web, or not found, is left out and counted, for the person to be told.
//
// No Electron import, so tests load it under plain Node.
import { constants, createWriteStream } from 'node:fs';
import { mkdir, open, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { CANCELLED } from '../messages';

/** What a page uses a file as. */
export type LinkKind = 'picture' | 'style' | 'font' | 'frame' | 'other';

/** A file a page or style sheet names, as it is written there. */
export interface Link {
  url: string;
  kind: LinkKind;
}

/** What is found in a page: the files it names, and the address its
 *  `<base>` gives names to be read from, if it has one. */
export interface PageScan {
  links: Link[];
  base: string | null;
}

/** The most files copied for one page. */
export const MAX_LINKED_FILES = 5_000;

/** The most names looked for on the disk for one page: a page naming
 *  more files than any real one has is not looked through for ever. */
const MAX_LOOKUPS = 4 * MAX_LINKED_FILES;

/** The most of a style sheet or frame that is read to find what it
 *  names: far more than any real one. */
const MAX_SCAN_BYTES = 16 * 1024 * 1024;

/** How deep frames inside frames are followed. */
const MAX_FRAME_DEPTH = 3;

/** The extensions of pictures a browser shows. */
export const PICTURE_EXTENSIONS = new Set([
  '.apng',
  '.avif',
  '.bmp',
  '.gif',
  '.ico',
  '.jpeg',
  '.jpg',
  '.png',
  '.svg',
  '.webp',
]);

/** The extensions of a page that may be shown in a frame. */
const PAGE_EXTENSIONS = new Set(['.html', '.htm', '.xhtml']);

/** The extensions of the fonts a browser uses. */
export const FONT_EXTENSIONS = new Set([
  '.otf',
  '.ttc',
  '.ttf',
  '.woff',
  '.woff2',
]);

/**
 * Whether a file with `extension` is of a type its use on the page fits:
 * a picture as a picture, a style sheet as one, a font as a font, a
 * drawing an SVG `<use>` takes as SVG, and a frame as a page or a picture.
 * A file of any other type is never copied, whatever names it, so a page
 * can't print the other files that happen to sit beside it, a diary or a
 * tax return, into the PDF unseen.
 */
export function fits(kind: LinkKind, extension: string): boolean {
  switch (kind) {
    case 'picture':
      return PICTURE_EXTENSIONS.has(extension);
    case 'style':
      return extension === '.css';
    case 'font':
      return FONT_EXTENSIONS.has(extension);
    case 'other':
      return extension === '.svg';
    case 'frame':
      return (
        PAGE_EXTENSIONS.has(extension) || PICTURE_EXTENSIONS.has(extension)
      );
  }
}

const NAMED: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** Whether `char` is a space between words in HTML and CSS. */
const isSpace = (char: string) =>
  char === ' ' ||
  char === '\n' ||
  char === '\t' ||
  char === '\r' ||
  char === '\f';

/** `text` with the character references an attribute may hold read. */
export function decodeEntities(text: string): string {
  if (!text.includes('&')) return text;
  return text.replace(
    /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z]{2,6}));?/g,
    (whole, decimal?: string, hex?: string, name?: string) => {
      if (name !== undefined) return NAMED[name.toLowerCase()] ?? whole;
      const code = Number.parseInt(decimal ?? hex ?? '', decimal ? 10 : 16);
      return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
        ? String.fromCodePoint(code)
        : '�';
    },
  );
}

/** `css` with its comments taken out, in one pass. */
function withoutComments(css: string): string {
  if (!css.includes('/*')) return css;
  let kept = '';
  let at = 0;
  for (;;) {
    const open = css.indexOf('/*', at);
    if (open === -1) return kept + css.slice(at);
    kept += css.slice(at, open);
    const close = css.indexOf('*/', open + 2);
    if (close === -1) return kept;
    at = close + 2;
  }
}

/** Where a name may start in a style sheet. Each is plain words, so
 *  finding them reads the text once. */
const CSS_MARK = /@import\b|@font-face\b|url\(/gi;

/**
 * The name written at `at` in a style sheet, quoted or not, and where it
 * ends; a quote left open takes the rest of the text, which is then all
 * read.
 */
function cssName(text: string, at: number): { name: string; end: number } {
  let start = at;
  while (start < text.length && isSpace(text[start])) start++;
  const quote = text[start];
  if (quote === '"' || quote === "'") {
    const close = text.indexOf(quote, start + 1);
    if (close === -1) return { name: text.slice(start + 1), end: text.length };
    return { name: text.slice(start + 1, close), end: close + 1 };
  }
  let end = start;
  while (
    end < text.length &&
    !isSpace(text[end]) &&
    text[end] !== ')' &&
    text[end] !== ';' &&
    text[end] !== '"' &&
    text[end] !== "'"
  ) {
    end++;
  }
  return { name: text.slice(start, end), end };
}

/**
 * The files a style sheet names: those it imports, as style; those inside
 * an `@font-face`, as fonts; the rest as pictures, which is what anything
 * else in a style sheet is drawn as.
 */
export function scanCss(css: string): Link[] {
  const text = withoutComments(css);
  const links: Link[] = [];
  /** Where the `@font-face` being read ends. */
  let fontsEnd = -1;
  // The next `{` and `}` found, kept: each `@font-face` comes after the
  // last, so a brace found for one is the answer for the next until it is
  // passed, and one not found is never there. Looked for afresh each time,
  // a sheet of `@font-face` with no brace would be read once for each.
  let nextOpen = -2;
  let nextClose = -2;
  const marks = new RegExp(CSS_MARK);
  for (;;) {
    const mark = marks.exec(text);
    if (!mark) break;
    const at = mark.index;
    const word = mark[0].toLowerCase();
    if (word === '@font-face') {
      if (nextOpen !== -1 && nextOpen < at) nextOpen = text.indexOf('{', at);
      const opening = nextOpen;
      if (opening !== -1 && nextClose !== -1 && nextClose < opening) {
        nextClose = text.indexOf('}', opening);
      }
      fontsEnd = opening === -1 ? -1 : nextClose;
      if (opening !== -1 && fontsEnd === -1) fontsEnd = text.length;
      continue;
    }
    let from = at + mark[0].length;
    const imported = word === '@import';
    if (imported) {
      // `@import url(...)` or `@import "..."`.
      let look = from;
      while (look < text.length && isSpace(text[look])) look++;
      if (text.slice(look, look + 4).toLowerCase() === 'url(') from = look + 4;
    }
    const { name, end } = cssName(text, from);
    marks.lastIndex = Math.max(end, from);
    const url = name.trim();
    if (!url) continue;
    const kind: LinkKind = imported
      ? 'style'
      : at < fontsEnd
        ? 'font'
        : 'picture';
    links.push({ url, kind });
  }
  return links;
}

/** The parts of a `srcset`: each picture's name, before its size. */
function srcsetUrls(value: string): string[] {
  return value
    .split(/,\s+|,(?=\S)/)
    .map((part) => part.trim().split(/\s+/)[0] ?? '')
    .filter((url) => url.length > 0);
}

/** Tags whose text is not HTML: read past to their end. */
const RAW_TEXT = new Set(['script', 'style', 'textarea', 'title', 'xmp']);

/** A tag's name, read from just after its `<`. */
const TAG_NAME = /[a-zA-Z][^\s/>]*/y;

/**
 * Reads the attributes of a tag from `start`, just after its name, to its
 * `>`: their names in lower case and their values as written, references
 * read. Gives where the tag ends, after its `>` or at the end of the page.
 */
function readAttributes(
  html: string,
  start: number,
): { attributes: Map<string, string>; end: number } {
  const attributes = new Map<string, string>();
  const length = html.length;
  let at = start;
  for (;;) {
    while (at < length && (isSpace(html[at]) || html[at] === '/')) at++;
    if (at >= length) return { attributes, end: length };
    if (html[at] === '>') return { attributes, end: at + 1 };
    const nameStart = at;
    // A name may start with `=`, so it always takes at least one
    // character and the reading moves on.
    while (
      at < length &&
      !isSpace(html[at]) &&
      html[at] !== '>' &&
      html[at] !== '/' &&
      (html[at] !== '=' || at === nameStart)
    ) {
      at++;
    }
    const name = html.slice(nameStart, at).toLowerCase();
    let value = '';
    let look = at;
    while (look < length && isSpace(html[look])) look++;
    if (html[look] === '=') {
      look++;
      while (look < length && isSpace(html[look])) look++;
      const quote = html[look];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, look + 1);
        const valueEnd = close === -1 ? length : close;
        value = html.slice(look + 1, valueEnd);
        at = close === -1 ? length : close + 1;
      } else {
        const valueStart = look;
        while (look < length && !isSpace(html[look]) && html[look] !== '>') {
          look++;
        }
        value = html.slice(valueStart, look);
        at = look;
      }
    }
    if (name && !attributes.has(name)) {
      attributes.set(name, decodeEntities(value));
    }
  }
}

/** Where the raw text of a `name` tag opened before `from` ends: at its
 *  closing tag, in any case, or the end of the page. */
function rawTextEnd(html: string, name: string, from: number): number {
  let at = from;
  for (;;) {
    const close = html.indexOf('</', at);
    if (close === -1) return html.length;
    if (html.slice(close + 2, close + 2 + name.length).toLowerCase() === name) {
      return close;
    }
    at = close + 2;
  }
}

/** What a tag's attributes name, by the tag. */
function tagLinks(
  tag: string,
  attributes: ReadonlyMap<string, string>,
  links: Link[],
) {
  const add = (name: string, kind: LinkKind) => {
    const value = attributes.get(name)?.trim();
    if (value) links.push({ url: value, kind });
  };
  const addSet = (name: string) => {
    const value = attributes.get(name);
    if (!value) return;
    for (const url of srcsetUrls(value)) links.push({ url, kind: 'picture' });
  };
  switch (tag) {
    case 'img':
      add('src', 'picture');
      addSet('srcset');
      break;
    case 'source':
      // A picture's other sizes; a sound's or a film's sources are never
      // printed.
      addSet('srcset');
      break;
    case 'input':
      if (attributes.get('type')?.trim().toLowerCase() === 'image') {
        add('src', 'picture');
      }
      break;
    case 'image':
      add('href', 'picture');
      add('xlink:href', 'picture');
      break;
    case 'use':
      add('href', 'other');
      add('xlink:href', 'other');
      break;
    case 'video':
      add('poster', 'picture');
      break;
    case 'link': {
      const rel = (attributes.get('rel') ?? '').toLowerCase().split(/\s+/);
      if (rel.includes('stylesheet')) add('href', 'style');
      break;
    }
    case 'iframe':
    case 'frame':
    case 'embed':
      add('src', 'frame');
      break;
    case 'object':
      add('data', 'frame');
      break;
    case 'body':
    case 'table':
    case 'thead':
    case 'tbody':
    case 'tfoot':
    case 'tr':
    case 'td':
    case 'th':
      add('background', 'picture');
      break;
    default:
      break;
  }
  const style = attributes.get('style');
  if (style) links.push(...scanCss(style));
}

/**
 * The files a page of HTML names that are shown when it is printed:
 * pictures, style sheets and what they name, and frames. Scripts are never
 * run, so neither they nor what they name are looked at.
 */
export function scanHtml(html: string): PageScan {
  const links: Link[] = [];
  let base: string | null = null;
  const length = html.length;
  let at = 0;
  for (;;) {
    const lt = html.indexOf('<', at);
    if (lt === -1) break;
    if (html.startsWith('<!--', lt)) {
      const close = html.indexOf('-->', lt + 4);
      at = close === -1 ? length : close + 3;
      continue;
    }
    TAG_NAME.lastIndex = lt + 1;
    const named = TAG_NAME.exec(html);
    if (!named) {
      at = lt + 1;
      continue;
    }
    const tag = named[0].toLowerCase();
    const { attributes, end } = readAttributes(html, lt + 1 + named[0].length);
    at = end;
    if (tag === 'base' && base === null) {
      const href = attributes.get('href')?.trim();
      if (href) base = href;
    } else {
      tagLinks(tag, attributes, links);
    }
    if (RAW_TEXT.has(tag)) {
      const close = rawTextEnd(html, tag, at);
      if (tag === 'style') links.push(...scanCss(html.slice(at, close)));
      at = close;
    }
  }
  return { links, base };
}

/**
 * The attributes of each `<img>` in a piece of HTML, in its order, read as
 * scanHtml reads a page's tags: comments and the text of tags that hold no
 * HTML are passed over.
 */
export function imgTags(html: string): ReadonlyMap<string, string>[] {
  const found: ReadonlyMap<string, string>[] = [];
  const length = html.length;
  let at = 0;
  for (;;) {
    const lt = html.indexOf('<', at);
    if (lt === -1) break;
    if (html.startsWith('<!--', lt)) {
      const close = html.indexOf('-->', lt + 4);
      at = close === -1 ? length : close + 3;
      continue;
    }
    TAG_NAME.lastIndex = lt + 1;
    const named = TAG_NAME.exec(html);
    if (!named) {
      at = lt + 1;
      continue;
    }
    const tag = named[0].toLowerCase();
    const { attributes, end } = readAttributes(html, lt + 1 + named[0].length);
    at = end;
    if (tag === 'img') found.push(attributes);
    if (RAW_TEXT.has(tag)) at = rawTextEnd(html, tag, at);
  }
  return found;
}

/** What became of the files a page names: of each kind, whether any were
 *  on the web, or not found beside the page; and how many bytes were
 *  copied. */
export interface Brought {
  remote: Set<LinkKind>;
  missing: Set<LinkKind>;
  bytes: number;
}

export interface BringOptions {
  /** The page's own folder, as it was given: only files inside it are
   *  copied. */
  root: string;
  /** The job's folder, where each is copied to the same place relative to
   *  the page. */
  into: string;
  /** Where the page itself is in `into`: never written over. */
  page: string;
  /** The kinds copied: everything a page shows, or only pictures. */
  only?: ReadonlySet<LinkKind>;
  /** The most bytes that may be copied. */
  room: number;
  signal: AbortSignal;
}

/** One page or style sheet to look through, and the file its names are
 *  read from. */
type ToScan = {
  text: string;
  from: string;
  as: 'page' | 'css';
  depth: number;
};

/** The schemes of the web. */
const WEB = new Set(['http:', 'https:', 'ftp:', 'ws:', 'wss:']);

/** Text read from a copied file, for its names: as UTF-8, which every name
 *  a page uses on the Mac's disk is. */
async function scanText(file: string): Promise<string | null> {
  try {
    const bytes = await readFile(file);
    return bytes.length > MAX_SCAN_BYTES ? null : bytes.toString('utf8');
  } catch {
    return null;
  }
}

/**
 * Whether `relative`, a path inside the page's folder, is a place a file
 * may be brought from: none of its parts hidden (a dot file or folder, as
 * keys and settings are kept in), and none a Library folder, where apps
 * keep their own data, Offlane's among them.
 */
export function bringable(relative: string): boolean {
  return relative
    .split(path.sep)
    .every(
      (part) =>
        part !== '' &&
        !part.startsWith('.') &&
        part.toLowerCase() !== 'library',
    );
}

/**
 * Copies `source`, which must be a regular file, to `target`, a new file.
 * Through its descriptor, so what is copied is what was checked, and
 * without waiting on something that only looks like a file.
 */
async function copyOne(
  source: string,
  target: string,
  room: number,
  signal: AbortSignal,
): Promise<number | null> {
  const handle = await open(
    source,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const facts = await handle.stat();
    // A file with another name somewhere else could be one from a place no
    // page may bring from, whatever this name says.
    if (!facts.isFile() || facts.nlink !== 1 || facts.size > room) {
      return null;
    }
    if (facts.size === 0) {
      await writeFile(target, '', { flag: 'wx', mode: 0o600 });
      return 0;
    }
    await pipeline(
      handle.createReadStream({ autoClose: false, end: facts.size - 1 }),
      createWriteStream(target, { flags: 'wx', mode: 0o600 }),
      { signal },
    );
    return facts.size;
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Copies into the job's folder the files the page `text`, read from the
 * file `from`, names that are beside it, and the files those name in turn,
 * as `options` say. Says which kinds were on the web or not found.
 */
export async function bringLinked(
  text: string,
  from: string,
  options: BringOptions,
): Promise<Brought> {
  const { root, into, page, only, signal } = options;
  const brought: Brought = { remote: new Set(), missing: new Set(), bytes: 0 };
  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch {
    return brought;
  }
  const seen = new Set<string>([path.relative(into, page)]);
  const queue: ToScan[] = [{ text, from, as: 'page', depth: 0 }];
  let copied = 0;
  let looked = 0;
  let first = true;
  while (queue.length > 0) {
    const scan = queue.shift()!;
    let base: URL;
    let links: Link[];
    try {
      base = pathToFileURL(scan.from);
    } catch {
      continue;
    }
    if (scan.as === 'css') {
      links = scanCss(scan.text);
    } else {
      const found = scanHtml(scan.text);
      links = found.links;
      // Only the page's own `<base>` counts here; a frame's is its own,
      // and frames are read from where they are.
      if (first && found.base !== null) {
        try {
          base = new URL(found.base, base);
        } catch {
          // A base that can't be read is ignored, as a browser ignores it.
        }
      }
    }
    first = false;
    for (const link of links) {
      if (signal.aborted) throw new Error(CANCELLED);
      if (only && !only.has(link.kind)) continue;
      let url: URL;
      try {
        url = new URL(link.url, base);
      } catch {
        continue;
      }
      if (WEB.has(url.protocol) || (url.protocol === 'file:' && url.host)) {
        brought.remote.add(link.kind);
        continue;
      }
      // Written into the page, or nothing to load at all.
      if (url.protocol !== 'file:') continue;
      let lexical: string;
      try {
        lexical = fileURLToPath(url);
      } catch {
        brought.missing.add(link.kind);
        continue;
      }
      const relative = path.relative(root, lexical);
      if (
        relative === '' ||
        relative === '..' ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative) ||
        !bringable(relative)
      ) {
        brought.missing.add(link.kind);
        continue;
      }
      const extension = path.extname(relative).toLowerCase();
      // Judged before it is counted as seen, so a name that didn't fit one
      // use is still brought for another it fits.
      if (!fits(link.kind, extension)) {
        brought.missing.add(link.kind);
        continue;
      }
      if (seen.has(relative)) continue;
      seen.add(relative);
      if (copied >= MAX_LINKED_FILES || looked >= MAX_LOOKUPS) {
        brought.missing.add(link.kind);
        continue;
      }
      looked += 1;
      const target = path.join(into, relative);
      let size: number | null = null;
      try {
        const real = await realpath(lexical);
        // The file a link leads to must fit too, or a link named as a
        // picture or a page could bring any other file beside it.
        if (
          real.startsWith(realRoot + path.sep) &&
          bringable(path.relative(realRoot, real)) &&
          fits(link.kind, path.extname(real).toLowerCase())
        ) {
          await mkdir(path.dirname(target), { recursive: true });
          size = await copyOne(
            real,
            target,
            options.room - brought.bytes,
            signal,
          );
        }
      } catch (error) {
        if (signal.aborted) throw new Error(CANCELLED);
        // The same file by another name, as the Mac's disk tells names
        // apart without their case: already here.
        if ((error as NodeJS.ErrnoException | null)?.code === 'EEXIST') {
          continue;
        }
        // Not there, not to be read, or its place taken by another of the
        // page's files: left out like any other.
      }
      if (size === null) {
        brought.missing.add(link.kind);
        continue;
      }
      copied += 1;
      brought.bytes += size;
      // What a copied style sheet or frame names is looked for in turn,
      // from the copy, so it is what will be printed.
      const nextDepth = scan.depth + 1;
      if (extension === '.css' && link.kind === 'style') {
        const css = await scanText(target);
        if (css !== null) {
          queue.push({ text: css, from: lexical, as: 'css', depth: nextDepth });
        }
      } else if (
        link.kind === 'frame' &&
        PAGE_EXTENSIONS.has(extension) &&
        nextDepth <= MAX_FRAME_DEPTH
      ) {
        const html = await scanText(target);
        if (html !== null) {
          queue.push({
            text: html,
            from: lexical,
            as: 'page',
            depth: nextDepth,
          });
        }
      }
    }
  }
  return brought;
}
