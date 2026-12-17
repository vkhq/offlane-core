// SPDX-License-Identifier: GPL-3.0-or-later
//
// What the Documents toolkit's Office document converter takes and makes,
// as file extensions, for the tools that use it and the pages that show
// their options. Only what the toolkit's build does: it makes no CSV,
// Markdown, HTML or EPUB from a PDF, so none is listed. Then the same for
// the downloaded document converter.
//
// No Electron, Node or React import: both processes use this file.

/** Files made into a PDF: Word, PowerPoint, Excel, OpenDocument, RTF,
 *  plain text and CSV. */
export const OFFICE_TO_PDF_EXTENSIONS = [
  'docx',
  'dotx',
  'doc',
  'rtf',
  'odt',
  'txt',
  'csv',
  'pptx',
  'ppt',
  'odp',
  'xlsx',
  'xls',
  'ods',
] as const;

export type OfficeToPdfExtension = (typeof OFFICE_TO_PDF_EXTENSIONS)[number];

/** What a PDF can be made into: a document, a presentation or a
 *  spreadsheet, in Office's formats or OpenDocument's, or RTF. */
export const PDF_TO_OFFICE_FORMATS = [
  'docx',
  'odt',
  'rtf',
  'pptx',
  'odp',
  'xlsx',
  'ods',
] as const;

export type PdfToOfficeFormat = (typeof PDF_TO_OFFICE_FORMATS)[number];

/**
 * The PDF/A levels an archival copy can be made at. A level ending in "a"
 * needs a PDF that says how its text is laid out (a tagged one); for any
 * other, the "b" level of the same part is made instead.
 */
export const PDFA_LEVELS = [
  '1a',
  '1b',
  '2a',
  '2b',
  '2u',
  '3a',
  '3b',
  '3u',
  '4',
] as const;

export type PdfaLevel = (typeof PDFA_LEVELS)[number];

export const isOfficeToPdfExtension = (
  value: unknown,
): value is OfficeToPdfExtension =>
  OFFICE_TO_PDF_EXTENSIONS.includes(value as OfficeToPdfExtension);

export const isPdfToOfficeFormat = (
  value: unknown,
): value is PdfToOfficeFormat =>
  PDF_TO_OFFICE_FORMATS.includes(value as PdfToOfficeFormat);

export const isPdfaLevel = (value: unknown): value is PdfaLevel =>
  PDFA_LEVELS.includes(value as PdfaLevel);

// The document converter, downloaded in Settings › Engines: it turns
// documents into each other, rather than into PDFs. Pictures stay inside
// the formats that hold them (Word, OpenDocument, RTF and EPUB); for HTML
// and Markdown they are put in a folder beside the file; plain text has
// none. A file is read as the kind its extension names; ".htm" and
// ".markdown" are read as HTML and Markdown.

/** Documents the document converter reads, by extension. */
export const DOCUMENT_CONVERT_FROM = [
  'docx',
  'odt',
  'rtf',
  'html',
  'md',
  'epub',
  'txt',
  'ipynb',
  'rst',
  'org',
  'tex',
] as const;

export type DocumentConvertFrom = (typeof DOCUMENT_CONVERT_FROM)[number];

/** Documents the document converter makes, by extension. */
export const DOCUMENT_CONVERT_TO = [
  'docx',
  'odt',
  'rtf',
  'html',
  'md',
  'epub',
  'txt',
] as const;

export type DocumentConvertTo = (typeof DOCUMENT_CONVERT_TO)[number];

/** The kinds made with their pictures in a folder beside them. */
export const PICTURES_BESIDE: readonly DocumentConvertTo[] = ['html', 'md'];

export const isDocumentConvertFrom = (
  value: unknown,
): value is DocumentConvertFrom =>
  DOCUMENT_CONVERT_FROM.includes(value as DocumentConvertFrom);

export const isDocumentConvertTo = (
  value: unknown,
): value is DocumentConvertTo =>
  DOCUMENT_CONVERT_TO.includes(value as DocumentConvertTo);

/** Extensions that name a kind the document converter reads by another
 *  name: an older web page's, and Markdown's long one. */
const DOCUMENT_CONVERT_ALIASES: Readonly<Record<string, DocumentConvertFrom>> =
  { htm: 'html', markdown: 'md' };

/** The kind the document converter reads a file named `name` as, by its
 *  extension in any case; null for one it doesn't read. */
export function documentConvertKind(name: string): DocumentConvertFrom | null {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot < name.lastIndexOf('/')) return null;
  const extension = name.slice(dot + 1).toLowerCase();
  if (isDocumentConvertFrom(extension)) return extension;
  return Object.hasOwn(DOCUMENT_CONVERT_ALIASES, extension)
    ? DOCUMENT_CONVERT_ALIASES[extension]
    : null;
}
