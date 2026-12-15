// SPDX-License-Identifier: GPL-3.0-or-later
// The files Offlane can make into a PDF with nothing to download, told by
// their names: Markdown and HTML pages, which are printed, and books,
// comics and other documents the PDF engine opens itself.
//
// No Electron, Node, React or engine imports, so the page, main, the worker
// and the unit tests all load it.

/** The kinds of document the PDF engine lays out or draws itself. */
export type BookFormat =
  | 'epub'
  | 'mobi'
  | 'fb2'
  | 'cbz'
  | 'cbt'
  | 'xps'
  | 'oxps';

/** Every book format, in the order they are listed above. */
export const BOOK_FORMATS: readonly BookFormat[] = [
  'epub',
  'mobi',
  'fb2',
  'cbz',
  'cbt',
  'xps',
  'oxps',
];

/** How a file is made into a PDF: written as a page and printed, or
 *  opened by the engine. */
export type ConvertKind =
  | { kind: 'markdown' }
  | { kind: 'html' }
  | { kind: 'book'; format: BookFormat };

const byExtension: Readonly<Record<string, ConvertKind>> = {
  md: { kind: 'markdown' },
  markdown: { kind: 'markdown' },
  html: { kind: 'html' },
  htm: { kind: 'html' },
  ...Object.fromEntries(
    BOOK_FORMATS.map((format) => [format, { kind: 'book', format }]),
  ),
};

/** The extensions, without their dot, of every file that can be made into
 *  a PDF here. */
export const CONVERT_EXTENSIONS: readonly string[] = Object.keys(byExtension);

/** How the file called `name` is made into a PDF, by its extension; null
 *  for a file that can't be here. */
export function convertKindOf(name: string): ConvertKind | null {
  const dot = name.lastIndexOf('.');
  if (dot === -1 || name.lastIndexOf('/') > dot) return null;
  const extension = name.slice(dot + 1).toLowerCase();
  return Object.hasOwn(byExtension, extension) ? byExtension[extension] : null;
}
