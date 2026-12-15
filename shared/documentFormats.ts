// SPDX-License-Identifier: GPL-3.0-or-later
//
// What the Documents toolkit's Office document converter takes and makes,
// as file extensions, for the tools that use it and the pages that show
// their options. Only what the toolkit's build does: it makes no CSV,
// Markdown, HTML or EPUB from a PDF, so none is listed.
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
