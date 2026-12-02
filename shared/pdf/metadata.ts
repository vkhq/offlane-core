// What a PDF says about itself beside its pages, and how Remove PDF Metadata
// shows it and chooses what goes: who wrote it, its title, the software
// that made it, its dates, other details, attached files, comments, and
// earlier versions of it kept inside the file.
//
// The worker reads these (see main/pdf/worker/metadata.ts); main checks
// what it says with `checkMetadataFound` before a page sees it; the page
// lays it out with `metadataRows` and `removeView`. Everything here is
// pure.
//
// No Electron, Node, React or engine imports, so the page, main, the worker
// and the unit tests all load it.
import { told } from './text';

/** The kinds of metadata, in the order they are shown. */
export const METADATA_KINDS = [
  'author',
  'title',
  'software',
  'dates',
  'other',
  'attachments',
  'comments',
  'versions',
] as const;
export type MetadataKind = (typeof METADATA_KINDS)[number];

/** The kinds a person may keep. Earlier versions always go: every copy is
 *  written afresh, and an earlier version would still hold what the rest
 *  removed. */
export const CHOSEN_KINDS = [
  'author',
  'title',
  'software',
  'dates',
  'other',
  'attachments',
  'comments',
] as const;
export type ChosenKind = (typeof CHOSEN_KINDS)[number];

/** Which kinds are to be removed. */
export type MetadataChoice = Record<ChosenKind, boolean>;

/** Every kind ticked: what the screen starts with. */
export const ALL_CHOSEN: MetadataChoice = {
  author: true,
  title: true,
  software: true,
  dates: true,
  other: true,
  attachments: true,
  comments: true,
};

/** The kinds kept in the document's details (its Info dictionary and its
 *  XMP), which go together when one of them goes: see `dropsXmp`. */
export const DETAIL_KINDS = [
  'author',
  'title',
  'software',
  'dates',
  'other',
] as const satisfies readonly ChosenKind[];

/** The keys of the document's details for each kind. `Trapped` says only
 *  how the PDF was prepared for print, and is left as it is. */
export const INFO_KEYS = {
  author: ['Author'],
  title: ['Title', 'Subject', 'Keywords'],
  software: ['Creator', 'Producer'],
  dates: ['CreationDate', 'ModDate'],
} as const;

/** Every key the details may have that isn't one of someone's own. */
export const STANDARD_INFO_KEYS: readonly string[] = [
  ...Object.values(INFO_KEYS).flat(),
  'Trapped',
];

/** The XMP properties that hold the same as each kind's keys. */
export const XMP_PROPERTIES = {
  author: ['dc:creator', 'pdf:Author'],
  title: ['dc:title', 'dc:description', 'dc:subject', 'pdf:Keywords'],
  software: ['xmp:CreatorTool', 'pdf:Producer'],
  dates: ['xmp:CreateDate', 'xmp:ModifyDate', 'xmp:MetadataDate'],
} as const;

/** Details in XMP that belong to none of the kinds above, by the words
 *  they are told in. */
export const XMP_OTHER: readonly (readonly [string, string])[] = [
  ['xmpMM:History', 'Edit history'],
  ['xmpMM:DocumentID', 'Document IDs'],
  ['xmpMM:InstanceID', 'Document IDs'],
  ['xmpMM:DerivedFrom', 'Where it came from'],
  ['photoshop:', 'Photo details'],
  ['exif:', 'Camera details'],
];

/** The kinds of annotation that are someone's comments on a page, rather
 *  than its links or form fields. File attachments on a page are counted
 *  as attachments. */
export const COMMENT_TYPES: readonly string[] = [
  'Text',
  'FreeText',
  'Line',
  'Square',
  'Circle',
  'Polygon',
  'PolyLine',
  'Highlight',
  'Underline',
  'Squiggly',
  'StrikeOut',
  'Stamp',
  'Caret',
  'Ink',
  'Popup',
  'Sound',
  'Redact',
];

/** What a PDF holds of each kind. */
export interface MetadataFound {
  /** Names it gives as its author's, or as the author of a comment. */
  author: string[];
  /** Its title, subject and keywords. */
  title: string[];
  /** The software that made it, and private data it keeps for itself. */
  software: string[];
  /** Its dates, made and changed, as ISO 8601 text. */
  dates: string[];
  /** Other details, by what they are: "Company", "Edit history". */
  other: string[];
  /** How many files are attached, and the first few of their names. */
  attachments: number;
  attachmentNames: string[];
  /** How many comments are on its pages. */
  comments: number;
  /** How many earlier versions it keeps. */
  versions: number;
}

/** Nothing of any kind. */
export const NOTHING_FOUND: MetadataFound = {
  author: [],
  title: [],
  software: [],
  dates: [],
  other: [],
  attachments: 0,
  attachmentNames: [],
  comments: 0,
  versions: 0,
};

/** The most values of one kind told, and how long each may be. */
export const MAX_VALUES = 20;
export const MAX_VALUE = 300;
/** The most a count may be: as many objects as a PDF may hold. */
const MAX_COUNT = 100_000_000;

/**
 * `text` as a value is told: no hidden characters (ones that would turn
 * the text round or hide part of it), runs of spaces as one, and not too
 * long. Empty if nothing is left.
 */
export function valueTold(text: string): string {
  const plain = told(text)
    .replace(/\p{Cf}/gu, '')
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > MAX_VALUE ? `${plain.slice(0, MAX_VALUE - 1)}…` : plain;
}

/** `values` told, with each once and empty ones left out, at most
 *  MAX_VALUES. */
export function valuesTold(values: Iterable<string>): string[] {
  const out: string[] = [];
  for (const value of values) {
    const plain = valueTold(value);
    if (plain && !out.includes(plain)) out.push(plain);
    if (out.length >= MAX_VALUES) break;
  }
  return out;
}

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const isCount = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 0 &&
  value <= MAX_COUNT;

function texts(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_VALUES) return null;
  const out: string[] = [];
  for (const value of raw as unknown[]) {
    if (typeof value !== 'string' || value.length > MAX_VALUE) return null;
    out.push(value);
  }
  return out;
}

/** What a reader said a PDF holds, built afresh, if it is of the right
 *  shape; else null. */
export function checkMetadataFound(raw: unknown): MetadataFound | null {
  try {
    const found = record(raw);
    if (!found) return null;
    const author = texts(found.author);
    const title = texts(found.title);
    const software = texts(found.software);
    const dates = texts(found.dates);
    const other = texts(found.other);
    const attachmentNames = texts(found.attachmentNames);
    const { attachments, comments, versions } = found;
    if (!author || !title || !software || !dates || !other) return null;
    if (!attachmentNames) return null;
    if (!isCount(attachments) || !isCount(comments) || !isCount(versions)) {
      return null;
    }
    if (attachmentNames.length > attachments) return null;
    if (dates.some((date) => Number.isNaN(Date.parse(date)))) return null;
    return {
      author,
      title,
      software,
      dates,
      other,
      attachments,
      attachmentNames,
      comments,
      versions,
    };
  } catch {
    // A getter that throws is as wrong as any other bad shape.
    return null;
  }
}

/** A choice of what to remove from untrusted data, built afresh, or null. */
export function checkChoice(raw: unknown): MetadataChoice | null {
  try {
    const choice = record(raw);
    if (!choice) return null;
    const out = {} as MetadataChoice;
    for (const kind of CHOSEN_KINDS) {
      const value = choice[kind];
      if (typeof value !== 'boolean') return null;
      out[kind] = value;
    }
    return out;
  } catch {
    return null;
  }
}

/** Whether removing `choice` takes out the document's XMP as a whole: it
 *  holds a copy of every detail, so it goes when any of them does, and
 *  what is kept of it stays in the plain details. */
export const dropsXmp = (choice: MetadataChoice) =>
  DETAIL_KINDS.some((kind) => choice[kind]);

// Dates.

const two = (n: number) => String(n).padStart(2, '0');

/**
 * A PDF date ("D:20240303120000+01'00'") as ISO 8601 text in UTC, or null
 * if it isn't one. Everything after the year may be left out, as PDFs
 * allow; a date with no zone is taken as UTC.
 */
export function pdfDate(text: string): string | null {
  const match =
    /^(?:D:)?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?\s*(?:([Zz])|([+-])(\d{2})'?(\d{2})?'?)?\s*$/.exec(
      text.trim(),
    );
  if (!match) return null;
  const [, y, mo = '01', d = '01', h = '00', mi = '00', s = '00'] = match;
  const [year, month, day, hour, minute, second] = [y, mo, d, h, mi, s].map(
    Number,
  );
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  let offset = 0;
  if (match[8]) {
    const zoneHours = Number(match[9]);
    const zoneMinutes = Number(match[10] ?? '0');
    if (zoneHours > 14 || zoneMinutes > 59) return null;
    offset = (match[8] === '-' ? -1 : 1) * (zoneHours * 60 + zoneMinutes);
  }
  // A day past the end of its month would roll over: that isn't a date.
  if (new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day) {
    return null;
  }
  const time =
    Date.UTC(year, month - 1, day, hour, minute, second) - offset * 60_000;
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/** An XMP date ("2024-03-03T12:00:00+01:00") as ISO 8601 text in UTC, or
 *  null if it isn't one. */
export function xmpDate(text: string): string | null {
  const plain = text.trim();
  if (
    !/^\d{4}(-\d{2}(-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?)?)?$/.test(
      plain,
    )
  ) {
    return null;
  }
  const time = Date.parse(plain);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/** An ISO date as a PDF writes one, in UTC: "D:20240303110000Z". */
export function toPdfDate(iso: string): string | null {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return null;
  const date = new Date(time);
  return (
    `D:${date.getUTCFullYear()}${two(date.getUTCMonth() + 1)}` +
    `${two(date.getUTCDate())}${two(date.getUTCHours())}` +
    `${two(date.getUTCMinutes())}${two(date.getUTCSeconds())}Z`
  );
}

// XMP.

/** The most of an XMP packet that is read, in characters. */
export const MAX_XMP = 1024 * 1024;

const ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

/** XML text with its tags taken out and its entities read. */
function xmlText(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
      if (name.startsWith('#')) {
        const code =
          name[1] === 'x' || name[1] === 'X'
            ? Number.parseInt(name.slice(2), 16)
            : Number.parseInt(name.slice(1), 10);
        return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
      }
      return ENTITIES[name.toLowerCase()] ?? whole;
    });
}

const escaped = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The values `property` has in an XMP packet: as an element (its list
 * items one by one, or its text) or as an attribute. Read plainly, without
 * an XML parser: XMP is written in a few set ways, and only what is told
 * to the person is read this way, never what is removed (the whole packet
 * goes, see `dropsXmp`).
 */
export function xmpValues(xml: string, property: string): string[] {
  const text = xml.length > MAX_XMP ? xml.slice(0, MAX_XMP) : xml;
  const name = escaped(property);
  const values: string[] = [];
  const elements = new RegExp(
    `<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}\\s*>`,
    'g',
  );
  for (const [, inner] of text.matchAll(elements)) {
    const items = [
      ...inner.matchAll(/<rdf:li(?:\s[^>]*)?>([\s\S]*?)<\/rdf:li\s*>/g),
    ];
    if (items.length > 0) {
      for (const [, item] of items) values.push(xmlText(item));
    } else {
      values.push(xmlText(inner));
    }
    if (values.length >= MAX_VALUES) break;
  }
  const attributes = new RegExp(
    `\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`,
    'g',
  );
  for (const match of text.matchAll(attributes)) {
    values.push(xmlText(match[2] ?? match[3] ?? ''));
    if (values.length >= MAX_VALUES) break;
  }
  return values.map((value) => value.trim()).filter(Boolean);
}

/** What else an XMP packet holds, in words, beside the kinds' values. */
export function xmpOther(xml: string): string[] {
  const text = xml.length > MAX_XMP ? xml.slice(0, MAX_XMP) : xml;
  const words: string[] = [];
  for (const [prefix, said] of XMP_OTHER) {
    if (text.includes(`<${prefix}`) || text.includes(` ${prefix}`)) {
      if (!words.includes(said)) words.push(said);
    }
  }
  return words;
}

// The screen.

/** One line of what a PDF, or several, hold. */
export interface MetadataRow {
  kind: MetadataKind;
  title: string;
  /** What it is, shortly: the values, or how many. */
  detail: string;
  /** How many of the files hold it, when there are several. */
  files: number;
  /** Ticked to be removed. */
  ticked: boolean;
  /** Can't be unticked: earlier versions always go. */
  fixed: boolean;
}

const TITLES: Record<MetadataKind, string> = {
  author: 'Author',
  title: 'Title and Subject',
  software: 'Software',
  dates: 'Dates',
  other: 'Other Details',
  attachments: 'Attachments',
  comments: 'Comments',
  versions: 'Earlier Versions',
};

/** "1 comment", "3 comments". */
export const counted = (count: number, one: string, many = `${one}s`) =>
  `${count.toLocaleString('en-GB')} ${count === 1 ? one : many}`;

/** Whether `found` holds anything of `kind`. */
export function holds(found: MetadataFound, kind: MetadataKind): boolean {
  switch (kind) {
    case 'attachments':
      return found.attachments > 0;
    case 'comments':
      return found.comments > 0;
    case 'versions':
      return found.versions > 0;
    default:
      return found[kind].length > 0;
  }
}

/** Values joined for one line, the rest counted: "A, B and 2 more". */
function listed(values: readonly string[], most = 2): string {
  const shown = values.slice(0, most);
  const rest = values.length - shown.length;
  if (rest > 0) return `${shown.join(', ')} and ${rest} more`;
  if (shown.length <= 1) return shown.join('');
  return `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
}

/** How a date is written for the person: given, as the page's locale
 *  would, so tests can give their own. */
export type DateWords = (iso: string) => string;

/** A plain date in English, for where no locale is given. */
export const plainDate: DateWords = (iso) =>
  new Date(iso).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });

/** What one file holds of `kind`, in a few words. */
function detailOf(
  found: MetadataFound,
  kind: MetadataKind,
  dateWords: DateWords,
): string {
  switch (kind) {
    case 'attachments':
      return found.attachmentNames.length > 0
        ? listed(found.attachmentNames, 2) +
            (found.attachments > found.attachmentNames.length
              ? ` and ${found.attachments - found.attachmentNames.length} more`
              : '')
        : counted(found.attachments, 'file');
    case 'comments':
      return counted(found.comments, 'comment');
    case 'versions':
      return `${counted(found.versions, 'earlier version')} kept in the file`;
    case 'dates': {
      const sorted = [...found.dates].sort();
      const words = [...new Set(sorted.map(dateWords))];
      return listed(words, 2);
    }
    default:
      return listed(found[kind], 2);
  }
}

/**
 * The lines to show for what `found` holds, one per file, each kind only
 * if a file holds it, ticked as `choice` says. One file's lines say its
 * values; several files' say how many hold each.
 */
export function metadataRows(
  found: readonly MetadataFound[],
  choice: MetadataChoice,
  dateWords: DateWords = plainDate,
): MetadataRow[] {
  const rows: MetadataRow[] = [];
  for (const kind of METADATA_KINDS) {
    const holding = found.filter((one) => holds(one, kind));
    if (holding.length === 0) continue;
    const fixed = kind === 'versions';
    rows.push({
      kind,
      title: TITLES[kind],
      detail:
        found.length === 1
          ? detailOf(holding[0], kind, dateWords)
          : `In ${holding.length} of ${found.length} PDFs`,
      files: holding.length,
      ticked: fixed || choice[kind as ChosenKind],
      fixed,
    });
  }
  return rows;
}

/** Whether a file holding `found` has anything to remove as `choice`
 *  says. */
export function hasToRemove(
  found: MetadataFound,
  choice: MetadataChoice,
): boolean {
  return METADATA_KINDS.some(
    (kind) =>
      holds(found, kind) && (kind === 'versions' || choice[kind as ChosenKind]),
  );
}

/** Said when there is nothing in the files to remove. */
export const NOTHING_THERE = 'There’s no metadata in this PDF to remove.';
export const NOTHING_IN_THESE = 'There’s no metadata in these PDFs to remove.';
/** Said when a file's metadata couldn't be read, so the button waits. */
export const notReadReason = (name: string) =>
  `${name} couldn’t be read. Try again, or remove it.`;
/** Said when there is some, but none of it is ticked. */
export const NOTHING_TICKED = 'Tick what to remove.';

/** What the main button says, and why it can't be pressed if it can't. */
export interface RemoveView {
  button: string;
  reason: string;
  /** Which of the files given, by place, have something to remove. */
  files: number[];
}

/**
 * The main button, for files holding `found` (null for one still being
 * read). For one file it counts the kinds ticked that it holds ("Remove 5
 * Details"); for several, the files with something ticked ("Remove from 2
 * PDFs").
 */
export function removeView(
  found: readonly (MetadataFound | null)[],
  choice: MetadataChoice,
): RemoveView {
  const known = found.filter((one): one is MetadataFound => one !== null);
  const rows = metadataRows(known, choice).filter((row) => row.ticked);
  const files = found.flatMap((one, at) =>
    one && hasToRemove(one, choice) ? [at] : [],
  );
  // One file counts what goes from it; several count the files it goes
  // from, as each holds its own.
  const button =
    found.length > 1 && files.length > 0
      ? `Remove from ${counted(files.length, 'PDF')}`
      : rows.length > 0
        ? `Remove ${counted(rows.length, 'Detail')}`
        : 'Remove Metadata';
  if (known.length < found.length) {
    return { button: 'Remove Metadata', reason: 'Still looking…', files };
  }
  if (known.every((one) => !METADATA_KINDS.some((kind) => holds(one, kind)))) {
    return {
      button: 'Remove Metadata',
      reason: known.length > 1 ? NOTHING_IN_THESE : NOTHING_THERE,
      files,
    };
  }
  if (files.length === 0) return { button, reason: NOTHING_TICKED, files };
  return { button, reason: '', files };
}

/** What a run on `count` files is called in History: "Author, Dates". */
export function choiceSummary(choice: MetadataChoice): string {
  const chosen = CHOSEN_KINDS.filter((kind) => choice[kind]);
  if (chosen.length === CHOSEN_KINDS.length) return 'All Metadata';
  if (chosen.length === 0) return 'Earlier Versions';
  return chosen.map((kind) => TITLES[kind]).join(', ');
}

/** The end of a removed copy's name: "Lease-clean.pdf". */
export const CLEAN_SUFFIX = '-clean';

/** Said once the new file has been checked. */
export const CHECKED_GONE =
  'Checked: none of what was removed is in the new PDF.';
/** Said when the check finds something that should have gone. */
export const NOT_ALL_GONE =
  'Some metadata couldn’t be removed, so the new PDF wasn’t kept.';
/** Said of a file that holds nothing that was ticked. */
export const NOTHING_TO_REMOVE =
  'There was nothing ticked to remove from this PDF.';

/** Said of files a run on several couldn't clean, and why the first
 *  couldn't. */
export function notCleaned(
  failed: readonly { name: string; words: string }[],
): string {
  if (failed.length === 0) return '';
  const names = listed(
    failed.map((each) => each.name),
    3,
  );
  const was = failed.length === 1 ? 'wasn’t' : 'weren’t';
  return `${names} ${was} cleaned. ${failed[0].words}`.trim();
}
