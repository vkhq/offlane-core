// SPDX-License-Identifier: GPL-3.0-or-later
// A PDF's own text as a document of words alone: a page of HTML or an EPUB
// book, from the Markdown that layout gives of its pages (headings by the
// size of their text, lines joined into paragraphs). Convert PDF makes
// these itself, as the Office document converter makes neither, so
// pictures and where things sat on the page are left out, and its run
// says so.
//
// Nothing in the PDF is taken as markup: HTML in its text is shown as
// text, its Markdown was escaped when it was laid out, and characters a
// page of XML can't hold are dropped, so the book's pages stay well formed.
//
// No Electron import.

import { randomUUID } from 'node:crypto';

import MarkdownIt from 'markdown-it';

import { zip } from '../diagnostics/zip';

/** Characters XML can't hold: controls other than tab and line breaks,
 *  the two non-characters at the end of the first plane, and halves of a
 *  pair that have lost their other half. */
const NOT_XML =
  // oxlint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** `text` without the characters a page of XML can't hold. */
export const xmlSafe = (text: string) => text.replace(NOT_XML, '');

/** `text` as XML and HTML show it, every character meant. */
export function escapeXml(text: string): string {
  return xmlSafe(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** The Markdown `source` as the body of a page, written as XHTML so a
 *  book's pages can hold it too. HTML in it is shown as text. What is
 *  made is cleaned again, as Markdown turns a reference such as "&#12;"
 *  into the character it names, which XML can't hold. */
function bodyOf(source: string): string {
  const reader = new MarkdownIt('default', {
    html: false,
    linkify: false,
    typographer: false,
    xhtmlOut: true,
  });
  const env = {};
  return xmlSafe(
    reader.renderer.render(
      reader.parse(xmlSafe(source), env),
      reader.options,
      env,
    ),
  );
}

/** How the words are set: plainly, in the reader's own font. */
const STYLE = `body { max-width: 42em; margin: 2em auto; padding: 0 1em; font-family: -apple-system, system-ui, sans-serif; line-height: 1.5; }
h1, h2 { line-height: 1.25; }
`;

/** What may run in the page: nothing, and nothing embedded. */
const POLICY = "default-src 'none'; style-src 'unsafe-inline'";

/** A name for the document, as its title: never empty. */
const titleOf = (title: string) => xmlSafe(title).trim() || 'Document';

/** A whole page of HTML holding the Markdown `source`, titled `title`. */
export function htmlDocument(source: string, title: string): string {
  return [
    '<!doctype html>',
    '<html>',
    '<head>',
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${POLICY}">`,
    `<title>${escapeXml(titleOf(title))}</title>`,
    `<style>${STYLE}</style>`,
    '</head>',
    '<body>',
    bodyOf(source),
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/** A page of the book, as EPUB 3 has them: XHTML. */
function bookPage(title: string, body: string): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<!DOCTYPE html>',
    '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">',
    '<head>',
    `<title>${escapeXml(title)}</title>`,
    '<link rel="stylesheet" type="text/css" href="style.css" />',
    '</head>',
    '<body>',
    body,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/**
 * An EPUB 3 book holding the Markdown `source` as its one chapter, titled
 * `title` and dated `at`. Its language isn't known, so it says so; it has
 * an identifier of its own, as every book must.
 */
export function epubDocument(source: string, title: string, at: Date): Buffer {
  const name = titleOf(title);
  const modified = at.toISOString().replace(/\.\d+Z$/, 'Z');
  const container = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">',
    '<rootfiles>',
    '<rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>',
    '</rootfiles>',
    '</container>',
    '',
  ].join('\n');
  const opf = [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id">',
    '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">',
    `<dc:identifier id="book-id">urn:uuid:${randomUUID()}</dc:identifier>`,
    `<dc:title>${escapeXml(name)}</dc:title>`,
    '<dc:language>und</dc:language>',
    `<meta property="dcterms:modified">${modified}</meta>`,
    '</metadata>',
    '<manifest>',
    '<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>',
    '<item id="text" href="text.xhtml" media-type="application/xhtml+xml"/>',
    '<item id="style" href="style.css" media-type="text/css"/>',
    '</manifest>',
    '<spine>',
    '<itemref idref="text"/>',
    '</spine>',
    '</package>',
    '',
  ].join('\n');
  const nav = bookPage(
    name,
    `<nav epub:type="toc"><ol><li><a href="text.xhtml">${escapeXml(name)}</a></li></ol></nav>`,
  );
  const text = bookPage(name, bodyOf(source));
  return zip(
    [
      // First, and stored as it is, so a reader knows the book at once.
      {
        name: 'mimetype',
        data: Buffer.from('application/epub+zip'),
        stored: true,
      },
      { name: 'META-INF/container.xml', data: Buffer.from(container) },
      { name: 'OEBPS/content.opf', data: Buffer.from(opf) },
      { name: 'OEBPS/nav.xhtml', data: Buffer.from(nav) },
      { name: 'OEBPS/text.xhtml', data: Buffer.from(text) },
      { name: 'OEBPS/style.css', data: Buffer.from(STYLE) },
    ],
    at,
  );
}
