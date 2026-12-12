// The new name Batch Rename gives each file: Replace Text, Add Text or
// Format, then Case, with the same words Finder uses for its own Rename so a
// Mac person knows them. Shared by the rename list (in the page), which
// shows every new name before anything happens, and the job (in the main
// process), which works the names out again from the same settings rather
// than taking them from the page. No React, Node or Electron here.

export type RenameMode = 'replace' | 'add' | 'format';
export type RenameCase = 'unchanged' | 'lower' | 'upper' | 'title';
export type FormatKind =
  | 'index'
  | 'counter'
  | 'date'
  | 'taken'
  | 'camera'
  | 'lens';
export type Where = 'before' | 'after';

/** Every field of every mode, kept together so switching modes in the page
 *  doesn't lose what was typed in another. */
export interface RenameSettings {
  mode: RenameMode;
  /** Replace Text. */
  find: string;
  replaceWith: string;
  matchCase: boolean;
  /** Add Text. */
  addText: string;
  addWhere: Where;
  /** Format. */
  format: FormatKind;
  customFormat: string;
  formatWhere: Where;
  startAt: number;
  /** Applied after any mode. */
  case: RenameCase;
  /** When off, the extension is kept exactly as it was. */
  includeExtension: boolean;
}

/** One file or folder as the rename list knows it. `folder` is an opaque key
 *  for the folder it is in (never needed as a path here), and dates are
 *  milliseconds since 1970. */
export interface RenameFile {
  id: string;
  folder: string;
  name: string;
  isFolder?: boolean;
  created?: number | null;
  modified?: number | null;
  /** When the photo was taken, from its details, by the camera's own
   *  clock: the clock's reading as milliseconds since 1970 in UTC, so it
   *  is shown as the camera said it, wherever this Mac is. */
  taken?: number | null;
  /** The camera that took it, as people say it ("Canon EOS R5"). */
  camera?: string | null;
  /** The lens it was taken with ("RF24-105mm F4 L IS USM"). */
  lens?: string | null;
  /** A camera RAW file whose date only the camera RAW reader could read,
   *  which isn't installed. */
  rawUnread?: boolean;
  /** Main found it moved or changed since it was added. */
  gone?: boolean;
}

export interface NameOptions {
  /** The person's locale, for dates and for upper and lower case. */
  locale?: string;
  /** Only for tests, so a date reads the same on every machine. */
  timeZone?: string;
}

/** Numbers start no lower than 0 and no higher than this, so a pasted giant
 *  number can't make names nobody wants. */
const MAX_START = 999_999_999;

/** Finder's counter is always five digits, which is what sets it apart from
 *  the index. */
const COUNTER_DIGITS = 5;

/** An extension is a short run after the last dot with no spaces: in
 *  "Mr. Smith's letter" the words after the dot are part of the name. */
const EXTENSION = /^[^\s.]{1,16}$/u;

/**
 * A name split into the part renaming changes and its extension (with its
 * dot), as Finder splits it: "archive.tar.gz" is "archive.tar" and ".gz".
 * A leading dot is part of the name (".zshrc" has no extension), and a
 * folder never has one.
 */
export function splitName(
  name: string,
  isFolder = false,
): { base: string; extension: string } {
  if (isFolder) return { base: name, extension: '' };
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || !EXTENSION.test(name.slice(dot + 1)))
    return { base: name, extension: '' };
  return { base: name.slice(0, dot), extension: name.slice(dot) };
}

/** The first number used when numbering, made whole and kept in range. */
export function startNumber(startAt: number): number {
  if (!Number.isFinite(startAt)) return 1;
  return Math.min(MAX_START, Math.max(0, Math.floor(startAt)));
}

/** How many digits numbers are padded to: as many as the last one needs, so
 *  twelve files are 01 to 12 and sort as they read; the counter is never
 *  fewer than five, as Finder's is. */
export function numberDigits(
  kind: FormatKind,
  startAt: number,
  count: number,
): number {
  const last = startNumber(startAt) + Math.max(0, count - 1);
  const digits = String(last).length;
  return kind === 'counter' ? Math.max(COUNTER_DIGITS, digits) : digits;
}

const dateFormats = new Map<string, Intl.DateTimeFormat>();

function dateFormat(options: NameOptions): Intl.DateTimeFormat {
  // Making a formatter is slow next to using one, and a thousand rows are
  // worked out again on every key typed, so they are kept by locale.
  const key = `${options.locale ?? ''}|${options.timeZone ?? ''}`;
  let format = dateFormats.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(options.locale, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      timeZone: options.timeZone,
    });
    dateFormats.set(key, format);
  }
  return format;
}

/**
 * A date and time in the person's own format, made fit for a file name:
 * "/" can't be in one and ":" shows as "/" in Finder, so they become "-" and
 * "." as in the names macOS gives screenshots. The time is kept so photos
 * taken the same day still get names of their own.
 */
export function dateForName(ms: number, options: NameOptions = {}): string {
  return dateFormat(options)
    .format(ms)
    .replaceAll('/', '-')
    .replaceAll(':', '.');
}

const validDate = (ms: number | null | undefined): ms is number =>
  ms != null && Number.isFinite(ms);

/** A camera's or lens's name made fit for a file name: "/" and ":" can't
 *  be in one (Finder shows ":" as "/"), so they become "-". */
export function cameraForName(
  camera: string | null | undefined,
): string | null {
  if (!camera) return null;
  const name = camera
    .replace(/[/:]/g, '-')
    .replace(/\p{Cc}/gu, '')
    .trim();
  return name === '' ? null : name;
}

/**
 * Whether `file`'s name, in Format's Name and Date Taken, uses the file's
 * own date for want of the date it was taken: its row says so.
 */
export const usesFileDate = (file: RenameFile, settings: RenameSettings) =>
  settings.mode === 'format' &&
  settings.format === 'taken' &&
  !file.isFolder &&
  !validDate(file.taken);

/** Special characters escaped, so what the person types is found as typed. */
const escapeForPattern = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function replaceText(text: string, settings: RenameSettings): string {
  // Names read from disk are often decomposed while typed text is not, so
  // both are composed first, or "é" typed would never find "é" in a name.
  const find = settings.find.normalize('NFC');
  if (find === '') return text;
  const pattern = new RegExp(
    escapeForPattern(find),
    settings.matchCase ? 'gu' : 'giu',
  );
  const replacement = settings.replaceWith.normalize('NFC');
  // A function, so "$&" or "$1" in the replacement is kept as typed.
  return text.replace(pattern, () => replacement);
}

function formatText(
  file: RenameFile,
  position: number,
  count: number,
  settings: RenameSettings,
  options: NameOptions,
): string | null {
  let mark: string;
  if (settings.format === 'taken' && validDate(file.taken)) {
    // The camera's clock, as it read: never moved by this Mac's time zone.
    mark = dateForName(file.taken, { ...options, timeZone: 'UTC' });
  } else if (settings.format === 'date' || settings.format === 'taken') {
    // A file with no date taken gets its own date, and its row says so.
    const when = file.created ?? file.modified;
    if (!validDate(when)) return null;
    mark = dateForName(when, options);
  } else if (settings.format === 'camera' || settings.format === 'lens') {
    const camera = cameraForName(
      settings.format === 'camera' ? file.camera : file.lens,
    );
    if (!camera) return null;
    const digits = numberDigits('index', settings.startAt, count);
    const number = String(startNumber(settings.startAt) + position);
    mark = `${camera} ${number.padStart(digits, '0')}`;
  } else {
    const digits = numberDigits(settings.format, settings.startAt, count);
    mark = String(startNumber(settings.startAt) + position).padStart(
      digits,
      '0',
    );
  }
  // No space is put between them, as in Finder: the person types one at the
  // end of Custom Format if they want one.
  const custom = settings.customFormat.normalize('NFC');
  return settings.formatWhere === 'before' ? mark + custom : custom + mark;
}

/** Title Case: the first letter of each word up, the rest down. A word is a
 *  run of letters, digits and apostrophes, so "IMG_0412" is "Img_0412" and
 *  "o'neil" is "O'neil". */
function titleCase(text: string, locale?: string): string {
  return text.replace(/[\p{L}\p{M}\p{N}'’]+/gu, (word) => {
    const first = String.fromCodePoint(word.codePointAt(0)!);
    return (
      first.toLocaleUpperCase(locale) +
      word.slice(first.length).toLocaleLowerCase(locale)
    );
  });
}

/** Case as the person chose it, in their locale (Turkish has its own i). */
export function applyCase(
  text: string,
  kind: RenameCase,
  locale?: string,
): string {
  switch (kind) {
    case 'lower':
      return text.toLocaleLowerCase(locale);
    case 'upper':
      return text.toLocaleUpperCase(locale);
    case 'title':
      return titleCase(text, locale);
    default:
      return text;
  }
}

/**
 * The new name of `file`, at `position` (from 0) of `count` files in the
 * order chosen; null when Name and Date has no date to use, or Name and
 * Camera or Lens nothing to name it by. When nothing
 * would change but how the name's letters are composed, the old name is
 * given back exactly, so it doesn't count as a change.
 */
export function newName(
  file: RenameFile,
  position: number,
  count: number,
  settings: RenameSettings,
  options: NameOptions = {},
): string | null {
  const composed = file.name.normalize('NFC');
  const { base, extension } = settings.includeExtension
    ? { base: composed, extension: '' }
    : splitName(composed, file.isFolder);

  let changed: string | null;
  switch (settings.mode) {
    case 'replace':
      changed = replaceText(base, settings);
      break;
    case 'add': {
      const add = settings.addText.normalize('NFC');
      changed = settings.addWhere === 'before' ? add + base : base + add;
      break;
    }
    default:
      changed = formatText(file, position, count, settings, options);
  }
  if (changed === null) return null;

  const name = applyCase(changed, settings.case, options.locale) + extension;
  return name === composed ? file.name : name;
}

/** The new name of each file, in the order given. */
export function newNames(
  files: readonly RenameFile[],
  settings: RenameSettings,
  options: NameOptions = {},
): (string | null)[] {
  return files.map((file, position) =>
    newName(file, position, files.length, settings, options),
  );
}
