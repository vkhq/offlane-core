// SPDX-License-Identifier: GPL-3.0-or-later
// The spreadsheet formats Convert Spreadsheet reads and writes, the most it
// opens, and what it says about them. Read by the tool's options and launch
// (and so by the app's pages) as well as by the core, so it imports no
// Electron, Node or React.

/** Each format the tool writes, by the name its Format option shows, with
 *  the extension its files are saved with. */
export const SHEET_FORMATS = {
  Excel: 'xlsx',
  'Excel 97–2004': 'xls',
  OpenDocument: 'ods',
  CSV: 'csv',
  TSV: 'tsv',
  JSON: 'json',
} as const;

export type SheetFormat = keyof typeof SHEET_FORMATS;

/** The format names in the order the Format option lists them. */
export const SHEET_FORMAT_NAMES = Object.keys(SHEET_FORMATS) as SheetFormat[];

export const isSheetFormat = (value: unknown): value is SheetFormat =>
  typeof value === 'string' && Object.hasOwn(SHEET_FORMATS, value);

/** The formats written as text, one file a sheet; the others are workbooks
 *  that hold every sheet in one file. */
export const TEXT_SHEET_FORMATS: readonly SheetFormat[] = [
  'CSV',
  'TSV',
  'JSON',
];

/**
 * The extensions it reads, each with what its bytes must be. An Excel
 * workbook with macros (xlsm) is read as one without: for its values.
 */
export const SHEET_EXTENSIONS = [
  'xlsx',
  'xlsm',
  'xls',
  'ods',
  'csv',
  'tsv',
  'json',
] as const;

export type SheetExtension = (typeof SHEET_EXTENSIONS)[number];

/** A file's extension, lower-cased, if it is one the tool reads. */
export function sheetExtensionOf(name: string): SheetExtension | null {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
  return (SHEET_EXTENSIONS as readonly string[]).includes(ext)
    ? (ext as SheetExtension)
    : null;
}

/** The extensions a format's own files have, so converting one to itself
 *  isn't offered. A workbook with macros made into one without is a change
 *  of its own, so it is offered. */
export const SAME_FORMAT: Record<SheetFormat, readonly SheetExtension[]> = {
  Excel: ['xlsx'],
  'Excel 97–2004': ['xls'],
  OpenDocument: ['ods'],
  CSV: ['csv'],
  TSV: ['tsv'],
  JSON: ['json'],
};

/**
 * The largest file it opens, in bytes. A workbook's cells take many times
 * their size on disk once read, and the whole file is read at once.
 */
export const MAX_SHEET_BYTES = 50 * 1024 * 1024;

/** The most cells holding a value that one sheet may have. */
export const MAX_SHEET_CELLS = 2_000_000;

/**
 * The most places one sheet may span, its rows times its widest row: what
 * every writer walks, filled or not. A sheet with one stray value far from
 * the rest spans millions of times more than it holds.
 */
export const MAX_SHEET_GRID = 20_000_000;

/** The most sheets a workbook may have. */
export const MAX_SHEETS = 1000;

/** The most rows and columns each workbook format holds in a sheet. */
export const SHEET_SIZES: Partial<
  Record<SheetFormat, { rows: number; columns: number }>
> = {
  Excel: { rows: 1_048_576, columns: 16_384 },
  'Excel 97–2004': { rows: 65_536, columns: 256 },
  OpenDocument: { rows: 1_048_576, columns: 16_384 },
};

/** What the tool says, for the person: never a path or a sheet's name. */
export const SHEET_WORDS = {
  tooBig: `This file is too large to convert. Offlane opens spreadsheets of up to ${MAX_SHEET_BYTES / 1024 / 1024} MB.`,
  tooManyCells: `A sheet in this file is too large to convert. Offlane opens sheets of up to ${(MAX_SHEET_CELLS / 1_000_000).toLocaleString('en-GB')} million cells.`,
  tooManySheets: `This file has too many sheets to convert. Offlane opens workbooks of up to ${MAX_SHEETS.toLocaleString('en-GB')} sheets.`,
  notSheet: 'This file isn’t a spreadsheet Offlane can read.',
  damaged: 'This spreadsheet is damaged and can’t be read.',
  locked:
    'This spreadsheet has a password. Open it, save it without one, then try again.',
  badJson:
    'This JSON can’t be made into a sheet. It needs a list of rows, as objects or lists of values.',
  notText: 'This file isn’t text Offlane can read.',
  unknownFormat: 'Offlane can’t make spreadsheets in that format.',
  /** Values only: said with every result. */
  valuesOnly:
    'Only values are kept: charts, pictures, styles and formulas’ workings are left out.',
  /** Said once, when a result written as text holds a date. */
  isoDates: 'Dates are written in ISO 8601, such as 2024-03-01.',
  macros: 'Its macros were left out and never ran.',
  emptyLeft: 'Sheets with nothing in them were left out.',
} as const;

/** A column's name as a spreadsheet shows it, from 0: A, Z, AA, XFD. */
export function columnName(index: number): string {
  let name = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  }
  return name;
}

/**
 * Why a sheet spans too far to convert, or null: `rows` rows, the widest
 * `columns` wide. `alone` is whether it is the file's only sheet, so the
 * person knows which is meant without its name being said.
 */
export function tooFarWords(
  rows: number,
  columns: number,
  alone: boolean,
): string | null {
  if (rows * columns <= MAX_SHEET_GRID) return null;
  const which = alone ? 'This sheet' : 'A sheet in this file';
  return `${which} reaches to row ${rows.toLocaleString('en-GB')} and column ${columnName(columns - 1)}, too far to convert. Delete the empty rows and columns past its data, then try again.`;
}

/** Why a sheet doesn't fit the format it is to be written in, or null. */
export function tooBigFor(
  format: SheetFormat,
  rows: number,
  columns: number,
): string | null {
  const size = SHEET_SIZES[format];
  if (!size || (rows <= size.rows && columns <= size.columns)) return null;
  return `A sheet in this file is too large for ${format}, which holds up to ${size.rows.toLocaleString('en-GB')} rows and ${size.columns.toLocaleString('en-GB')} columns.`;
}
