// SPDX-License-Identifier: GPL-3.0-or-later
// The work of the spreadsheet worker: reading a workbook, a CSV, a TSV or a
// JSON file into its sheets' values, and writing them in another of those
// formats. It runs in a process of its own (see worker.ts), so a file that
// takes all its memory takes only that process with it; nothing else loads
// the converter.
//
// Only values are read. Formulas give the value last worked out for them,
// never run again; a workbook's macros are never run, and charts, pictures
// and styles are left behind. A date is told by its cell's number format and
// kept as its parts, never as a JavaScript Date, so it is the same date
// whatever the Mac's time zone.
//
// No Electron import: tests run it in their own process.
import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type CellObject,
  type WorkBook,
  type WorkSheet,
  read,
  SSF,
  utils,
  write,
} from 'xlsx';

import {
  MAX_SHEET_BYTES,
  MAX_SHEET_CELLS,
  MAX_SHEETS,
  SHEET_FORMATS,
  SHEET_WORDS,
  type SheetExtension,
  type SheetFormat,
  TEXT_SHEET_FORMATS,
  sheetExtensionOf,
  tooBigFor,
  tooFarWords,
} from '../../shared/sheets/formats';
import type { SheetJob, SheetResult } from './messages';

/** A failure the person is told of in these words. */
export class SheetError extends Error {}

/** A date as a cell held it: its ISO 8601 text, and the day number Excel
 *  counts it by (from 1900, as Excel does by default). */
export type SheetDate = {
  kind: 'date' | 'datetime' | 'time';
  iso: string;
  serial: number;
};

/** One cell's value. An error is one a formula gave, as its text
 *  ("#DIV/0!"). */
export type SheetValue =
  | string
  | number
  | boolean
  | { date: SheetDate }
  | { error: string }
  | null;

/** A sheet's values by row, then column, from A1. */
export type Sheet = { name: string; rows: SheetValue[][] };

export type Book = {
  sheets: Sheet[];
  /** It was a workbook, which may have held what isn't kept. */
  workbook: boolean;
  /** It held macros, which were left out. */
  macros: boolean;
};

/** One past the most rows any sheet is read to: past it, a sheet is too
 *  large whatever its cells hold. */
const ROW_CAP = MAX_SHEET_CELLS + 1;

/** The error values a workbook can hold, as Excel numbers them. */
const ERROR_CODES: Record<string, number> = {
  '#NULL!': 0x00,
  '#DIV/0!': 0x07,
  '#VALUE!': 0x0f,
  '#REF!': 0x17,
  '#NAME?': 0x1d,
  '#NUM!': 0x24,
  '#N/A': 0x2a,
  '#GETTING_DATA': 0x2b,
};
const ERROR_TEXT = new Map(
  Object.entries(ERROR_CODES).map(([text, code]) => [code, text]),
);

const DAY_MS = 86_400_000;
/** Day 0 of Excel's 1900 count, as it counts from 1 March 1900 on. */
const EXCEL_EPOCH = Date.UTC(1899, 11, 30);
/** The days between Excel's two counts: from 1900, and from 1904. */
const DAYS_1904 = 1462;

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

/**
 * A date from its parts, with the day number Excel counts it by. Excel
 * counts a 29 February 1900 that never was, so a date before 1 March 1900
 * is a day lower than the days since its day 0.
 */
export function dateOf(
  kind: SheetDate['kind'],
  [y, m, d]: readonly [number, number, number],
  seconds: number,
): SheetDate {
  const time = `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
  const day = `${pad(y, 4)}-${pad(m)}-${pad(d)}`;
  const days = (Date.UTC(y, m - 1, d) - EXCEL_EPOCH) / DAY_MS;
  const serial =
    kind === 'time'
      ? seconds / 86_400
      : days - (days < 61 ? 1 : 0) + seconds / 86_400;
  return {
    kind,
    iso: kind === 'time' ? time : kind === 'date' ? day : `${day}T${time}`,
    serial,
  };
}

/** A number format with the parts in quotes, brackets and after a `\` taken
 *  out, so only what it shows is left. */
const shownParts = (format: string) =>
  format.replace(/"[^"]*"|\[[^\]]*\]|\\./g, '').toLowerCase();

/**
 * The date a number in a cell formatted as a date stands for, to the
 * second, or null where it isn't one: a negative number, or a length of
 * time ("[h]:mm") rather than a moment.
 */
export function serialDate(
  serial: number,
  format: string,
  date1904: boolean,
): SheetDate | null {
  if (!Number.isFinite(serial) || serial < 0) return null;
  if (/\[(h+|m+|s+)\]/i.test(format)) return null;
  let days = Math.floor(serial);
  let seconds = Math.round((serial - days) * 86_400);
  if (seconds >= 86_400) {
    days += 1;
    seconds = 0;
  }
  const shown = shownParts(format);
  const hasTime = /[hs]/.test(shown) || /am\/pm|a\/p/.test(shown);
  const hasDay = /[dy]/.test(shown) || /mmm/.test(shown);
  if (!hasDay && hasTime && days === 0 && !date1904) {
    return dateOf('time', [1899, 12, 30], seconds);
  }
  const parts = SSF.parse_date_code(days, { date1904 });
  if (!parts || parts.y < 1 || parts.m < 1 || parts.d < 1) return null;
  const kind = seconds === 0 && !hasTime ? 'date' : 'datetime';
  const date = dateOf(kind, [parts.y, parts.m, parts.d], seconds);
  // Kept as the cell had it, in Excel's 1900 count: 29 February 1900 has no
  // day of its own anywhere else.
  return { ...date, serial: date1904 ? serial + DAYS_1904 : serial };
}

const ISO_DATE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/;
const ISO_TIME = /^(\d{2}):(\d{2}):(\d{2})$/;

/** A date written in ISO 8601 ("2024-03-01", "2024-03-01T14:30:00",
 *  "14:30:00"), or null for any other text. */
export function isoDate(text: string): SheetDate | null {
  const time = ISO_TIME.exec(text);
  if (time) {
    const [h, m, s] = time.slice(1).map(Number);
    if (h > 23 || m > 59 || s > 59) return null;
    return dateOf('time', [1899, 12, 30], h * 3600 + m * 60 + s);
  }
  const found = ISO_DATE.exec(text);
  if (!found) return null;
  const [y, mo, d] = found.slice(1, 4).map(Number);
  const [h, mi, s] = found.slice(4, 7).map((part) => Number(part ?? 0));
  const real = new Date(Date.UTC(y, mo - 1, d));
  if (
    y < 1 ||
    real.getUTCFullYear() !== y ||
    real.getUTCMonth() !== mo - 1 ||
    real.getUTCDate() !== d ||
    h > 23 ||
    mi > 59 ||
    s > 59
  ) {
    return null;
  }
  return found[4] === undefined
    ? dateOf('date', [y, mo, d], 0)
    : dateOf('datetime', [y, mo, d], h * 3600 + mi * 60 + s);
}

/** A plain number as text, with no more digits than a sheet keeps (15),
 *  so "007" and a long card number stay text. */
const NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d{1,3})?$/;

/**
 * What a field of a CSV or TSV holds: a number, TRUE or FALSE, a date in
 * ISO 8601, or text. Nothing else is guessed at, so "1/2/2024", which
 * reads as two dates, stays the text it was.
 */
export function typedText(text: string): SheetValue {
  if (text === '') return null;
  if (NUMBER.test(text)) {
    const digits = text
      .replace(/[eE].*$/, '')
      .replace(/[-.]/g, '')
      .replace(/^0+/, '');
    const number = Number(text);
    if (digits.length <= 15 && Number.isFinite(number)) return number;
    return text;
  }
  if (text === 'TRUE') return true;
  if (text === 'FALSE') return false;
  const date = isoDate(text);
  return date ? { date } : text;
}

/** One cell as a value. */
function cellValue(
  cell: CellObject | undefined | null,
  date1904: boolean,
): SheetValue {
  if (!cell) return null;
  switch (cell.t) {
    case 's':
      return cell.v === undefined || cell.v === '' ? null : String(cell.v);
    case 'b':
      return Boolean(cell.v);
    case 'e': {
      const code = Number(cell.v);
      return { error: ERROR_TEXT.get(code) ?? cell.w ?? '#VALUE!' };
    }
    case 'n': {
      const number = Number(cell.v);
      if (typeof cell.z === 'string' && SSF.is_date(cell.z)) {
        const date = serialDate(number, cell.z, date1904);
        if (date) return { date };
      }
      return number;
    }
    case 'd': {
      // A date the converter made a Date of itself, from text in the file:
      // read back in the time zone it was made in, as given.
      const made = cell.v instanceof Date ? cell.v : new Date(String(cell.v));
      if (Number.isNaN(made.getTime())) return null;
      return {
        date: dateOf(
          'datetime',
          [made.getUTCFullYear(), made.getUTCMonth() + 1, made.getUTCDate()],
          made.getUTCHours() * 3600 +
            made.getUTCMinutes() * 60 +
            made.getUTCSeconds(),
        ),
      };
    }
    default:
      return null;
  }
}

/** A sheet's values, from its cells; throws past the most it opens. */
function sheetValues(
  sheet: WorkSheet,
  name: string,
  date1904: boolean,
  typeText: boolean,
): Sheet {
  // Cut short at ROW_CAP rows. A workbook keeps the size it would have had
  // apart; a CSV or TSV doesn't, and its range is all that shows it reached
  // that far, blank lines included, so values past them aren't lost unsaid.
  for (const ref of [sheet['!fullref'], sheet['!ref']]) {
    if (ref && utils.decode_range(ref).e.r + 1 >= ROW_CAP) {
      throw new SheetError(SHEET_WORDS.tooManyCells);
    }
  }
  const data = (sheet['!data'] ?? []) as (
    | (CellObject | null | undefined)[]
    | null
    | undefined
  )[];
  const rows: SheetValue[][] = [];
  let cells = 0;
  for (const [r, row] of data.entries()) {
    if (!row) continue;
    const values: SheetValue[] = [];
    // Only the places a cell is in: a row with one value far across is
    // thousands of empty places, and walking each of them, row after row,
    // took minutes before the sheet could be refused for its span.
    for (const key of Object.keys(row)) {
      const c = Number(key);
      const cell = row[c];
      let value = cellValue(cell, date1904);
      if (typeText && typeof value === 'string') value = typedText(value);
      if (value === null) continue;
      values[c] = value;
      cells += 1;
    }
    if (cells > MAX_SHEET_CELLS) {
      throw new SheetError(SHEET_WORDS.tooManyCells);
    }
    if (values.length > 0) rows[r] = values;
  }
  return { name, rows };
}

/** Whether `bytes` start with `start`. */
const startsWith = (bytes: Uint8Array, start: readonly number[]) =>
  start.every((byte, at) => bytes[at] === byte);

/** A Zip archive: an Excel or OpenDocument workbook. */
const ZIP = [0x50, 0x4b, 0x03, 0x04];
/** A compound file: an Excel 97–2004 workbook, or one of today's locked
 *  with a password. */
const COMPOUND = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

/**
 * Text in UTF-8, or UTF-16 with its mark; else in the encoding Excel
 * writes CSV in on a Mac set to a Western language. A file holding NUL
 * bytes is no text at all.
 */
export function decodeText(bytes: Uint8Array): string {
  if (startsWith(bytes, [0xff, 0xfe])) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  if (startsWith(bytes, [0xfe, 0xff])) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  }
  if (bytes.includes(0)) throw new SheetError(SHEET_WORDS.notText);
  const body = startsWith(bytes, [0xef, 0xbb, 0xbf])
    ? bytes.subarray(3)
    : bytes;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    return new TextDecoder('windows-1252').decode(body);
  }
}

/** The separators a CSV may use, most likely first where as many of each
 *  are found, as the converter weighs them. */
const SEPARATORS = [',', '\t', ';', '|'] as const;

/**
 * The separator a CSV's first 1024 characters use most, outside quotes, as
 * the converter would guess it: a comma where none is found.
 */
export function guessSeparator(text: string): string {
  const counts = new Map<string, number>();
  let quoted = false;
  for (const char of text.slice(0, 1024)) {
    if (char === '"') quoted = !quoted;
    else if (!quoted && SEPARATORS.includes(char as never)) {
      counts.set(char, (counts.get(char) ?? 0) + 1);
    }
  }
  let best = ',';
  for (const separator of SEPARATORS) {
    if ((counts.get(separator) ?? 0) > (counts.get(best) ?? 0)) {
      best = separator;
    }
  }
  return best;
}

/**
 * A CSV's or TSV's text as the converter is to read it: led by a line
 * naming its separator, as Excel writes one, unless it has one already.
 * The converter otherwise tells what text is by how it starts, so a CSV
 * whose first column is "TABLE_NAME", or that starts with a tag or with
 * "1" and blank lines, was read as another format and came out empty.
 */
export function asDelimited(text: string, ext: 'csv' | 'tsv'): string {
  if (text.startsWith('sep=')) return text;
  return `sep=${ext === 'tsv' ? '\t' : guessSeparator(text)}\n${text}`;
}

/** The converter's own reading of a workbook or a CSV, with nothing but
 *  values asked of it, and macros taken only to be told of and let go. */
function readWith(data: Buffer | string, options: Record<string, unknown>) {
  try {
    return read(data, {
      dense: true,
      cellDates: false,
      cellNF: true,
      cellFormula: false,
      cellHTML: false,
      cellStyles: false,
      cellText: false,
      bookVBA: true,
      sheetRows: ROW_CAP,
      WTF: false,
      ...options,
    } as Parameters<typeof read>[1]);
  } catch (error) {
    if (error instanceof SheetError) throw error;
    const said = error instanceof Error ? error.message : '';
    throw new SheetError(
      /password|encrypt/i.test(said) ? SHEET_WORDS.locked : SHEET_WORDS.damaged,
    );
  }
}

/** A workbook's sheets, in order. */
function bookSheets(book: WorkBook, typeText: boolean): Sheet[] {
  const names = book.SheetNames ?? [];
  if (names.length > MAX_SHEETS) {
    throw new SheetError(SHEET_WORDS.tooManySheets);
  }
  const date1904 = Boolean(book.Workbook?.WBProps?.date1904);
  return names.map((name) =>
    sheetValues(book.Sheets[name] ?? {}, name, date1904, typeText),
  );
}

/** A JSON value as a cell: text, a number, TRUE or FALSE, a date in ISO
 *  8601, or, for a list or an object, its JSON. */
function jsonCell(value: unknown): SheetValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (value === '') return null;
    const date = isoDate(value);
    return date ? { date } : value;
  }
  return JSON.stringify(value);
}

/** The rows of one sheet from a JSON list: objects become rows under a
 *  header of every key, in the order first met; lists become rows as they
 *  are; anything else is a row of one cell. */
function jsonRows(list: unknown[]): SheetValue[][] {
  const objects = list.every(
    (item) => typeof item === 'object' && item !== null && !Array.isArray(item),
  );
  let cells = 0;
  const count = (row: SheetValue[]) => {
    cells += row.length;
    if (cells > MAX_SHEET_CELLS) {
      throw new SheetError(SHEET_WORDS.tooManyCells);
    }
    return row;
  };
  if (objects && list.length > 0) {
    const keys = new Map<string, number>();
    for (const item of list) {
      for (const key of Object.keys(item as object)) {
        if (!keys.has(key)) keys.set(key, keys.size);
      }
    }
    const header = count([...keys.keys()]);
    return [
      header,
      ...list.map((item) => {
        const row: SheetValue[] = [];
        for (const [key, value] of Object.entries(item as object)) {
          row[keys.get(key)!] = jsonCell(value);
        }
        return count(row);
      }),
    ];
  }
  return list.map((item) =>
    count(Array.isArray(item) ? item.map(jsonCell) : [jsonCell(item)]),
  );
}

/**
 * A JSON file's sheets: a list of rows is one sheet, named `name`; an
 * object whose every value is a list of rows is a sheet for each.
 */
export function jsonSheets(text: string, name: string): Sheet[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SheetError(SHEET_WORDS.badJson);
  }
  if (Array.isArray(parsed)) return [{ name, rows: jsonRows(parsed) }];
  if (typeof parsed === 'object' && parsed !== null) {
    const entries = Object.entries(parsed);
    if (entries.length > MAX_SHEETS) {
      throw new SheetError(SHEET_WORDS.tooManySheets);
    }
    if (
      entries.length > 0 &&
      entries.every(([, rows]) => Array.isArray(rows))
    ) {
      return entries.map(([key, rows]) => ({
        name: key,
        rows: jsonRows(rows as unknown[]),
      }));
    }
  }
  throw new SheetError(SHEET_WORDS.badJson);
}

/**
 * Reads a spreadsheet's bytes, as its extension says it is, into its
 * sheets' values. A workbook's bytes must be one, so a file that isn't, or
 * is damaged, is said to be so rather than read as text. A sheet that
 * spans too far for the writers to walk is refused here, at once, rather
 * than once a writer has spent minutes on its empty places.
 */
export function readBook(
  bytes: Buffer,
  ext: SheetExtension,
  name: string,
): Book {
  const book = readSheets(bytes, ext, name);
  for (const sheet of book.sheets) {
    const problem = tooFarWords(
      sheet.rows.length,
      widthOf(sheet),
      book.sheets.length === 1,
    );
    if (problem) throw new SheetError(problem);
  }
  return book;
}

/** A spreadsheet's sheets, as `readBook` reads them, before they are
 *  checked. */
function readSheets(bytes: Buffer, ext: SheetExtension, name: string): Book {
  if (bytes.length > MAX_SHEET_BYTES) throw new SheetError(SHEET_WORDS.tooBig);
  switch (ext) {
    case 'xlsx':
    case 'xlsm':
    case 'ods': {
      if (startsWith(bytes, COMPOUND)) throw new SheetError(SHEET_WORDS.locked);
      if (!startsWith(bytes, ZIP)) throw new SheetError(SHEET_WORDS.notSheet);
      return fromWorkbook(readWith(bytes, { type: 'buffer' }), ext === 'ods');
    }
    case 'xls': {
      // Excel 97–2004's own, or the XML and web pages older Excel also
      // saved under that name.
      const head = startsWith(bytes, [0xef, 0xbb, 0xbf])
        ? bytes.subarray(3, 512)
        : bytes.subarray(0, 512);
      const text = head.toString('latin1').trimStart();
      if (!startsWith(bytes, COMPOUND) && !text.startsWith('<')) {
        throw new SheetError(SHEET_WORDS.notSheet);
      }
      return fromWorkbook(readWith(bytes, { type: 'buffer' }));
    }
    case 'csv':
    case 'tsv': {
      const book = readWith(asDelimited(decodeText(bytes), ext), {
        type: 'string',
        raw: true,
        ...(ext === 'tsv' && { FS: '\t' }),
      });
      const [sheet] = bookSheets(book, true);
      return {
        sheets: [{ name, rows: sheet?.rows ?? [] }],
        workbook: false,
        macros: false,
      };
    }
    case 'json':
      return {
        sheets: jsonSheets(decodeText(bytes), name),
        workbook: false,
        macros: false,
      };
  }
}

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/** Text with XML's escapes turned back into what they stand for. */
export const unescapeXml = (text: string) =>
  text.replace(
    /&(amp|lt|gt|quot|apos|#\d{1,7}|#x[0-9a-f]{1,6});/gi,
    (all, name: string) => {
      if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? all;
      const code =
        name[1] === 'x' || name[1] === 'X'
          ? Number.parseInt(name.slice(2), 16)
          : Number(name.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
    },
  );

/** A workbook's sheets, and whether it held macros. The converter reads
 *  an OpenDocument sheet's name as the file escapes it ("&quot;"), so it
 *  is turned back into its own. */
function fromWorkbook(book: WorkBook, ods = false): Book {
  const macros = Boolean((book as { vbaraw?: unknown }).vbaraw);
  // Let go of at once: it is never run, nor written anywhere.
  delete (book as { vbaraw?: unknown }).vbaraw;
  const sheets = bookSheets(book, false);
  if (ods) for (const sheet of sheets) sheet.name = unescapeXml(sheet.name);
  return { sheets, workbook: true, macros };
}

/** Whether a sheet has no values at all. */
const isEmpty = (sheet: Sheet) =>
  sheet.rows.every((row) => !row || row.length === 0);

/** A number as text, as short as says it exactly. */
const numberText = (n: number) => (Object.is(n, -0) ? '0' : String(n));

/** A value as text, for CSV, TSV and JSON's keys. */
function valueText(value: SheetValue): string {
  if (value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return numberText(value);
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if ('date' in value) return value.date.iso;
  return value.error;
}

/** Whether a sheet holds a date. */
const hasDate = (sheet: Sheet) =>
  sheet.rows.some((row) =>
    row?.some(
      (value) => typeof value === 'object' && value !== null && 'date' in value,
    ),
  );

/** How wide a sheet is: its longest row. */
const widthOf = (sheet: Sheet) =>
  sheet.rows.reduce((most, row) => Math.max(most, row?.length ?? 0), 0);

/** The mark that starts text in UTF-8, by its code, as it can't be seen. */
const BOM = String.fromCodePoint(0xfeff);

/** One field of a CSV or TSV, quoted where it holds the separator, a quote
 *  or a line break. */
function field(text: string, separator: string): string {
  return text.includes(separator) || /["\r\n]/.test(text)
    ? `"${text.replace(/"/g, '""')}"`
    : text;
}

/**
 * A sheet as CSV or TSV, every row as wide as the widest. Written in UTF-8
 * with its mark, which Excel needs to read anything but plain English
 * right.
 */
export function delimited(sheet: Sheet, separator: ',' | '\t'): string {
  const width = widthOf(sheet);
  const lines: string[] = [];
  for (let r = 0; r < sheet.rows.length; r++) {
    const row = sheet.rows[r] ?? [];
    const fields: string[] = [];
    for (let c = 0; c < width; c++) {
      fields.push(field(valueText(row[c] ?? null), separator));
    }
    lines.push(fields.join(separator));
  }
  return `${BOM}${lines.join('\n')}${lines.length > 0 ? '\n' : ''}`;
}

/** A JSON value from a cell: a date as its ISO 8601 text, an error as
 *  its own. */
function jsonValue(value: SheetValue): unknown {
  if (value === null || typeof value !== 'object') return value;
  return 'date' in value ? value.date.iso : value.error;
}

/**
 * A sheet as JSON. One whose first row is all names, over rows of values,
 * is a list of objects keyed by those names (each made unique, an empty
 * one named by its column); any other is a list of rows.
 */
export function jsonOf(sheet: Sheet): string {
  const width = widthOf(sheet);
  const rows = Array.from({ length: sheet.rows.length }, (_, r) =>
    Array.from({ length: width }, (_, c) => sheet.rows[r]?.[c] ?? null),
  );
  const [first, ...rest] = rows;
  const named =
    first !== undefined &&
    rest.length > 0 &&
    first.every((value) => typeof value === 'string');
  if (!named) {
    return `${JSON.stringify(
      rows.map((row) => row.map(jsonValue)),
      null,
      2,
    )}\n`;
  }
  const seen = new Set<string>();
  const keys = first.map((value, c) => {
    const base = typeof value === 'string' && value ? value : `Column ${c + 1}`;
    let key = base;
    for (let n = 2; seen.has(key); n++) key = `${base} ${n}`;
    seen.add(key);
    return key;
  });
  // From entries, so a key such as "__proto__" is a key like any other.
  const objects = rest.map((row) =>
    Object.fromEntries(keys.map((key, c) => [key, jsonValue(row[c])])),
  );
  return `${JSON.stringify(objects, null, 2)}\n`;
}

/** A sheet's name as a workbook takes it: at most 31 characters, none of
 *  []:*?/\, not starting or ending with ', and unique, as case goes. */
export function workbookNames(names: readonly string[]): string[] {
  const taken = new Set<string>();
  return names.map((name, at) => {
    let base = name
      .replace(/[[\]:*?/\\\p{Cc}]/gu, '-')
      .replace(/^'+|'+$/g, '')
      .trim()
      .slice(0, 31);
    if (!base || base.toLowerCase() === 'history') base = `Sheet${at + 1}`;
    let chosen = base;
    for (let n = 2; taken.has(chosen.toLowerCase()); n++) {
      const end = ` (${n})`;
      chosen = base.slice(0, 31 - end.length) + end;
    }
    taken.add(chosen.toLowerCase());
    return chosen;
  });
}

/** Number formats a date is written with, in a workbook. Quoted, as the
 *  OpenDocument writer reads only letters as parts of one. */
const DATE_FORMATS: Record<SheetDate['kind'], string> = {
  date: 'yyyy"-"mm"-"dd',
  datetime: 'yyyy"-"mm"-"dd" "hh":"mm":"ss',
  time: 'hh":"mm":"ss',
};

/** A value as a workbook's cell in `format`. */
function cellOf(value: SheetValue, format: SheetFormat): CellObject | null {
  if (value === null) return null;
  if (typeof value === 'string') return { t: 's', v: value };
  if (typeof value === 'number') return { t: 'n', v: value };
  if (typeof value === 'boolean') return { t: 'b', v: value };
  if ('error' in value) {
    const code = ERROR_CODES[value.error];
    return code === undefined || format === 'OpenDocument'
      ? { t: 's', v: value.error }
      : { t: 'e', v: code };
  }
  const { date } = value;
  const z = DATE_FORMATS[date.kind];
  // A day before Excel's first can't be a date there: kept as its text.
  if (date.kind !== 'time' && date.serial < 1) return { t: 's', v: date.iso };
  if (format === 'OpenDocument' && date.kind !== 'time') {
    return { t: 'd', v: date.iso, z };
  }
  return { t: 'n', v: date.serial, z };
}

/** A sheet as a workbook's sheet in `format`. */
function worksheetOf(sheet: Sheet, format: SheetFormat): WorkSheet {
  const width = widthOf(sheet);
  const height = sheet.rows.length;
  const problem = tooBigFor(format, height, width);
  if (problem) throw new SheetError(problem);
  // An empty cell is a hole in its row, never null, which the writers
  // would read as a cell.
  const data: CellObject[][] = [];
  for (let r = 0; r < height; r++) {
    const cells: CellObject[] = [];
    for (const [c, value] of (sheet.rows[r] ?? []).entries()) {
      const cell = cellOf(value ?? null, format);
      if (cell) cells[c] = cell;
    }
    data[r] = cells;
  }
  const sheetOut: WorkSheet = { '!data': data } as WorkSheet;
  if (height > 0 && width > 0) {
    sheetOut['!ref'] = utils.encode_range({
      s: { r: 0, c: 0 },
      e: { r: height - 1, c: width - 1 },
    });
  }
  return sheetOut;
}

/** The longest text Excel and OpenDocument hold in a cell. */
const MAX_CELL_TEXT = 32_767;

/** Every sheet as one workbook in `format`. */
export function workbookOf(sheets: readonly Sheet[], format: SheetFormat) {
  const book = utils.book_new();
  const names = workbookNames(sheets.map(({ name }) => name));
  for (const [at, sheet] of sheets.entries()) {
    for (const row of sheet.rows) {
      if (row?.some((v) => typeof v === 'string' && v.length > MAX_CELL_TEXT)) {
        throw new SheetError(
          `A cell in this file holds more text than ${format} allows.`,
        );
      }
    }
    utils.book_append_sheet(book, worksheetOf(sheet, format), names[at]);
  }
  const bookType =
    format === 'Excel' ? 'xlsx' : format === 'OpenDocument' ? 'ods' : 'biff8';
  return write(book, { type: 'buffer', bookType, compression: true }) as Buffer;
}

/** What one job makes, before it is written: each file's bytes, and the
 *  sheet it holds. */
export type Made = { bytes: Buffer | string; sheet: string | null }[];

/**
 * A book in `format`: one workbook with every sheet, or, as text, a file
 * for each sheet that has anything in it (the first, if none has), and the
 * notes said with them.
 */
export function makeBook(
  book: Book,
  format: SheetFormat,
): { made: Made; notes: string[] } {
  const notes: string[] = [];
  if (book.workbook) notes.push(SHEET_WORDS.valuesOnly);
  if (book.macros) notes.push(SHEET_WORDS.macros);
  if (!TEXT_SHEET_FORMATS.includes(format)) {
    const sheets =
      book.sheets.length > 0 ? book.sheets : [{ name: 'Sheet1', rows: [] }];
    return {
      made: [{ bytes: workbookOf(sheets, format), sheet: null }],
      notes,
    };
  }
  const full = book.sheets.filter((sheet) => !isEmpty(sheet));
  if (full.length < book.sheets.length && full.length > 0) {
    notes.push(SHEET_WORDS.emptyLeft);
  }
  const kept = full.length > 0 ? full : book.sheets.slice(0, 1);
  if (kept.some(hasDate)) notes.push(SHEET_WORDS.isoDates);
  const made = kept.map((sheet) => ({
    bytes:
      format === 'JSON'
        ? jsonOf(sheet)
        : delimited(sheet, format === 'TSV' ? '\t' : ','),
    // A single file is named after the file it came from.
    sheet: kept.length > 1 ? sheet.name : null,
  }));
  return {
    made: made.length > 0 ? made : [{ bytes: '', sheet: null }],
    notes,
  };
}

/** Reads at most `limit` bytes of `file`, and says whether there was more. */
async function readAtMost(file: string, limit: number) {
  // Not waiting for a writer, as reading a named pipe would.
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const facts = await handle.stat();
    if (!facts.isFile()) throw new SheetError(SHEET_WORDS.notSheet);
    const { size } = facts;
    if (size > limit) throw new SheetError(SHEET_WORDS.tooBig);
    const bytes = Buffer.alloc(size);
    let at = 0;
    while (at < size) {
      const { bytesRead } = await handle.read(bytes, at, size - at, at);
      if (bytesRead === 0) break;
      at += bytesRead;
    }
    // A file that grew while it was read is past what was checked.
    const more = await handle.read(Buffer.alloc(1), 0, 1, at);
    if (more.bytesRead > 0) throw new SheetError(SHEET_WORDS.tooBig);
    return bytes.subarray(0, at);
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Converts the job's file into `job.to`, writing what it makes in
 * `job.dir` as sheet-1.csv, sheet-2.csv…, which the core names after the
 * sheets as it moves them into place.
 */
export async function convertSheets(job: SheetJob): Promise<SheetResult> {
  const ext = sheetExtensionOf(job.input);
  if (!ext) throw new SheetError(SHEET_WORDS.notSheet);
  let bytes: Buffer;
  try {
    bytes = await readAtMost(job.input, MAX_SHEET_BYTES);
  } catch (error) {
    if (error instanceof SheetError) throw error;
    const code = (error as NodeJS.ErrnoException | null)?.code;
    throw new SheetError(
      code === 'ENOENT'
        ? 'This file isn’t there any more.'
        : 'Offlane isn’t allowed to read this file.',
    );
  }
  const name = path.basename(job.input, path.extname(job.input));
  const book = readBook(bytes, ext, name);
  const { made, notes } = makeBook(book, job.to);
  const outExt = SHEET_FORMATS[job.to];
  const files = [];
  for (const [at, { bytes: out, sheet }] of made.entries()) {
    const file = path.join(job.dir, `sheet-${at + 1}.${outExt}`);
    try {
      await writeFile(file, out, { flag: 'wx' });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      throw new SheetError(
        code === 'ENOSPC'
          ? 'There isn’t enough free space to save it.'
          : 'Offlane couldn’t save the converted spreadsheet.',
      );
    }
    files.push({ file, sheet });
  }
  return { files, note: notes.join(' ') || null };
}
