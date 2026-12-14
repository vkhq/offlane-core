// Text with placeholders ("{date}", "{query}") filled in, for anything the
// launcher saves as a template. Pure: what the time is, what is on the
// clipboard and the rest are handed in. No Electron, Node or React imports,
// so main, the launcher page and the unit tests all load it.
import { type BrowserTab, isTabPart, tabPart } from './browserTab';
import { addMonths, DAY, formatWall, momentOf, wallTime } from './clock';
import { escapeMarks } from './richText';

/** Something a template asks for. */
export interface ArgumentSpec {
  name: string;
  /** What it is when it isn't given. */
  default?: string;
  /** What it may be: anything, without these. */
  options?: string[];
}

/** What placeholders are filled from. */
export interface FillContext {
  /** When it is, and where (an IANA time zone). */
  now: number;
  timeZone: string;
  /** How dates are written; as the system's, if not said. */
  locale?: string;
  uuid: () => string;
  /** Empty, if there is none. */
  clipboard?: string | null;
  selection?: string | null;
  /** The calculator's last answer, as it is copied. */
  calculator?: string | null;
  /** The tab in front in the browser in front; empty, if there is none. */
  browserTab?: BrowserTab | null;
  /** Arguments by name. One that is there but empty was left so. */
  args?: Readonly<Record<string, string>>;
}

export interface FillOptions {
  /** How values go in: encoded for a link, with formatting marks escaped
   *  for a formatted snippet, or as they are. The template's own text is
   *  never changed. */
  encode: 'url' | 'marks' | 'none';
}

export interface Filled {
  text: string;
  /** Where in the text the cursor goes (as JavaScript counts), if the
   *  template says. */
  cursorOffset?: number;
  /** What was asked for and has no value. The text is empty there, so ask
   *  and fill again. */
  missing: ArgumentSpec[];
}

/** The most arguments a template may have, however often each is used. */
export const MAX_ARGUMENTS = 3;

/** A template that can't be filled, with why in plain words. */
export class TemplateError extends Error {}

type Attributes = Record<string, string>;

/** The attributes each placeholder takes. */
const ATTRIBUTES: Record<string, readonly string[]> = {
  clipboard: [],
  selection: [],
  date: ['format', 'offset'],
  time: ['format', 'offset'],
  datetime: ['format', 'offset'],
  uuid: [],
  cursor: [],
  argument: ['name', 'default', 'options'],
  query: ['default', 'options'],
  calculator: [],
  // Which of the tab: its url (when not said), title or domain.
  'browser-tab': ['part'],
};

/** What a value can be put through on its way in: "{clipboard | trim}". */
const MODIFIERS: Record<string, (value: string) => string> = {
  uppercase: (value) => value.toUpperCase(),
  lowercase: (value) => value.toLowerCase(),
  trim: (value) => value.trim(),
  // Half of a surrogate pair can't be encoded.
  'percent-encode': (value) => encodeURIComponent(value.toWellFormed()),
  // A whole JSON string, quotes and all, to go where a value does.
  'json-encode': (value) => JSON.stringify(value),
};

// Curly quotes too: macOS types them in place of straight ones. They are
// written as escapes, which the regular expressions this goes into read as
// the quotes, so the built core stays all ASCII.
const VALUE = String.raw`"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\u201C[^\u201D]*\u201D|[^\s"'\u201C{}=|]+`;
const ATTRIBUTE = String.raw`\s+[a-z]+\s*=\s*(?:${VALUE})`;
// Any name is read as a modifier, so that one there isn't can be said.
const MODIFIER = String.raw`\s*\|\s*[a-z][a-z0-9-]*`;
const KINDS = Object.keys(ATTRIBUTES).join('|');
const PLACEHOLDER = `\\{(${KINDS})((?:${ATTRIBUTE})*)((?:${MODIFIER})*)\\s*\\}`;
// A placeholder begun and, before it ends, a whole one. Quoted values that
// hold one are found when the attributes are read.
const NESTED = `\\{(?:${KINDS})(?![a-z-])[^{}]*\\{(?:${KINDS})(?:${ATTRIBUTE})*(?:${MODIFIER})*\\s*\\}[^{}]*\\}`;
// Nested ones first: they are left whole, the one inside too.
const PIECE = `${NESTED}|${PLACEHOLDER}`;
const NESTING = 'A placeholder can’t go inside another';

function unquote(value: string): string {
  if (/^["']/.test(value)) return value.slice(1, -1).replace(/\\(.)/gs, '$1');
  return value.startsWith('“') ? value.slice(1, -1) : value;
}

interface Placeholder {
  kind: string;
  attributes: Attributes;
  /** What its value is put through, in order. */
  modifiers: string[];
  argument?: ArgumentSpec;
}

/** One placeholder, read; or why it can't be. */
function readPlaceholder(
  kind: string,
  text: string,
  chain: string,
): Placeholder | string {
  const attributes: Attributes = {};
  for (const [, name, value] of text.matchAll(
    new RegExp(`\\s+([a-z]+)\\s*=\\s*(${VALUE})`, 'g'),
  )) {
    if (!ATTRIBUTES[kind].includes(name)) {
      return `{${kind}} doesn’t take “${name}”`;
    }
    attributes[name] = unquote(value);
    if (new RegExp(PLACEHOLDER).test(attributes[name])) return NESTING;
  }
  const modifiers = chain
    .split('|')
    .slice(1)
    .map((name) => name.trim());
  const unknown = modifiers.find((name) => !Object.hasOwn(MODIFIERS, name));
  if (unknown !== undefined) return `“${unknown}” isn’t a modifier`;
  if (kind === 'cursor' && modifiers.length > 0) {
    return '{cursor} has no text to change';
  }
  if (attributes.part !== undefined && !isTabPart(attributes.part)) {
    return `“${attributes.part}” isn’t url, title or domain`;
  }
  if (attributes.offset !== undefined && !readOffset(attributes.offset)) {
    return `“${attributes.offset}” isn’t an offset such as +3d`;
  }
  if (kind !== 'argument' && kind !== 'query') {
    return { kind, attributes, modifiers };
  }

  const name = kind === 'query' ? 'query' : (attributes.name ?? '').trim();
  if (!name) return '{argument} needs a name';
  const options = attributes.options
    ?.split(',')
    .map((option) => option.trim())
    .filter(Boolean);
  return {
    kind,
    attributes,
    modifiers,
    argument: {
      name,
      ...(attributes.default !== undefined && { default: attributes.default }),
      ...(options && options.length > 0 && { options }),
    },
  };
}

/** Every placeholder in a template, in order, or why one can't be read. */
const placeholdersIn = (template: string) =>
  [...template.matchAll(new RegExp(PIECE, 'g'))].map(
    ([, kind, attributes, chain]) =>
      kind === undefined ? NESTING : readPlaceholder(kind, attributes, chain),
  );

/** Whether a template uses a placeholder that is read from somewhere, with
 *  modifiers or without: what it is read from is asked only then. */
export function usesField(
  template: string,
  kind: 'clipboard' | 'selection' | 'calculator' | 'browser-tab',
): boolean {
  return placeholdersIn(template).some(
    (placeholder) =>
      typeof placeholder !== 'string' && placeholder.kind === kind,
  );
}

/** What a template asks for, each once, in the order they come. An argument
 *  used twice may have its default or options said only once. */
export function argumentsOf(template: string): ArgumentSpec[] {
  const found = new Map<string, ArgumentSpec>();
  for (const placeholder of placeholdersIn(template)) {
    if (typeof placeholder === 'string' || !placeholder.argument) continue;
    const { argument } = placeholder;
    found.set(argument.name, { ...argument, ...found.get(argument.name) });
  }
  return [...found.values()];
}

/** Why a template can't be saved as it is, in plain words; null if it can. */
export function templateProblem(template: string): string | null {
  const wrong = placeholdersIn(template).find(
    (placeholder) => typeof placeholder === 'string',
  );
  if (typeof wrong === 'string') return wrong;
  return argumentsOf(template).length > MAX_ARGUMENTS
    ? `A template can ask for ${MAX_ARGUMENTS} things at most`
    : null;
}

/** The value of one argument; undefined if it has none. */
function valueOf(
  spec: ArgumentSpec,
  args: FillContext['args'],
): string | undefined {
  const given = args && Object.hasOwn(args, spec.name) ? args[spec.name] : '';
  if (given === '') {
    if (spec.default !== undefined) return spec.default;
    // Left empty on purpose, unless there is a choice to make.
    const left = args !== undefined && Object.hasOwn(args, spec.name);
    return left && !spec.options ? '' : undefined;
  }
  if (!spec.options) return given;
  // One of the options, however it is capitalised.
  return spec.options.find(
    (option) => option.toLowerCase() === given.trim().toLowerCase(),
  );
}

/**
 * Fills a template's placeholders. Anything else in braces, such as code,
 * stays as it is, and what is put in is never read for placeholders itself.
 * A value goes through its modifiers in order and is then encoded for a
 * link as any other, so "percent-encode" in a link encodes twice.
 * Throws a TemplateError for more than MAX_ARGUMENTS arguments.
 */
export function fill(
  template: string,
  context: FillContext,
  { encode }: FillOptions,
): Filled {
  const specs = argumentsOf(template);
  if (specs.length > MAX_ARGUMENTS) {
    throw new TemplateError(
      `A template can ask for ${MAX_ARGUMENTS} things at most`,
    );
  }
  const values = new Map(
    specs.map((spec) => [spec.name, valueOf(spec, context.args)]),
  );
  let text = '';
  let cursorOffset: number | undefined;
  let last = 0;
  for (const match of template.matchAll(new RegExp(PIECE, 'g'))) {
    text += template.slice(last, match.index);
    last = match.index + match[0].length;
    const placeholder =
      match[1] === undefined
        ? NESTING
        : readPlaceholder(match[1], match[2], match[3]);
    if (typeof placeholder === 'string') {
      text += match[0];
    } else if (placeholder.kind === 'cursor') {
      cursorOffset ??= text.length;
    } else {
      const value = placeholder.modifiers.reduce(
        (changed, name) => MODIFIERS[name](changed),
        placeholder.argument
          ? (values.get(placeholder.argument.name) ?? '')
          : valueFor(placeholder, context),
      );
      // Half of a surrogate pair can't be encoded.
      text +=
        encode === 'url'
          ? encodeURIComponent(value.toWellFormed())
          : encode === 'marks'
            ? escapeMarks(value)
            : value;
    }
  }
  text += template.slice(last);
  return {
    text,
    ...(cursorOffset !== undefined && { cursorOffset }),
    missing: specs.filter(({ name }) => values.get(name) === undefined),
  };
}

function valueFor(
  { kind, attributes }: Placeholder,
  context: FillContext,
): string {
  switch (kind) {
    case 'clipboard':
      return context.clipboard ?? '';
    case 'selection':
      return context.selection ?? '';
    case 'uuid':
      return context.uuid();
    case 'calculator':
      return context.calculator ?? '';
    case 'browser-tab':
      return tabPart(
        context.browserTab,
        isTabPart(attributes.part) ? attributes.part : 'url',
      );
    default:
      return writeDate(kind, attributes, context);
  }
}

// ---- Dates

interface Offset {
  months: number;
  days: number;
  milliseconds: number;
}

/** "+3d", "-1M +2h": m is minutes and M is months. Null if it isn't one. */
function readOffset(text: string): Offset | null {
  if (!/^\s*(?:[+-]?\s*\d{1,4}\s*[yMwdhm]\s*){1,6}$/.test(text)) return null;
  const offset: Offset = { months: 0, days: 0, milliseconds: 0 };
  for (const [, sign, digits, unit] of text.matchAll(
    /([+-]?)\s*(\d+)\s*([yMwdhm])/g,
  )) {
    const amount = Number(digits) * (sign === '-' ? -1 : 1);
    if (unit === 'y') offset.months += 12 * amount;
    else if (unit === 'M') offset.months += amount;
    else if (unit === 'w') offset.days += 7 * amount;
    else if (unit === 'd') offset.days += amount;
    else offset.milliseconds += amount * (unit === 'h' ? 3_600_000 : 60_000);
  }
  return offset;
}

/** What clocks read after an offset. Days are calendar days, the time of day
 *  kept; hours and minutes are as long as they are, when clocks change too. */
function offsetWall(
  { now, timeZone }: FillContext,
  { months, days, milliseconds }: Offset,
): number {
  let wall = wallTime(now, timeZone);
  if (months || days) {
    const day = Math.floor(wall / DAY) * DAY;
    wall = addMonths(day, months) + days * DAY + (wall - day);
  }
  return milliseconds
    ? wallTime(momentOf(wall, timeZone) + milliseconds, timeZone)
    : wall;
}

/** As the locale writes each, when no format is asked for. */
const STYLES: Record<string, Intl.DateTimeFormatOptions> = {
  date: { dateStyle: 'medium' },
  time: { timeStyle: 'short' },
  datetime: { dateStyle: 'medium', timeStyle: 'short' },
};

function writeDate(
  kind: string,
  { format, offset }: Attributes,
  context: FillContext,
): string {
  const wall = offsetWall(
    context,
    (offset && readOffset(offset)) || { months: 0, days: 0, milliseconds: 0 },
  );
  return format
    ? writeFormat(format, wall, context.locale)
    : formatWall(wall, context.locale, STYLES[kind]);
}

const pad = (value: number, length: number) =>
  String(value).padStart(length, '0');

/**
 * A wall time in a format: yyyy yy, MMMM MMM MM M, dd d, EEEE EEE, HH H, hh h,
 * mm m, ss s, a. Text in 'single quotes' and anything else stays. Capital Y
 * and D, which people type as often, are the year and the day too.
 */
function writeFormat(format: string, wall: number, locale?: string): string {
  const date = new Date(wall);
  const hours = date.getUTCHours();
  // A month's name as it is after a day, where that differs.
  const part = (
    type: Intl.DateTimeFormatPartTypes,
    options: Intl.DateTimeFormatOptions,
  ) => formatWall(wall, locale, options, type);
  const hasDay = /d/i.test(format.replace(/'[^']*'/g, ''));
  const day = hasDay ? ({ day: 'numeric' } as const) : {};
  const write = (token: string): string => {
    const { length } = token;
    switch (token[0]) {
      case 'y':
      case 'Y':
        return length === 2
          ? pad(date.getUTCFullYear() % 100, 2)
          : pad(date.getUTCFullYear(), length);
      case 'M':
        return length > 2
          ? part('month', { month: length === 3 ? 'short' : 'long', ...day })
          : pad(date.getUTCMonth() + 1, length);
      case 'd':
      case 'D':
        return pad(date.getUTCDate(), length);
      case 'E':
        return part('weekday', { weekday: length > 3 ? 'long' : 'short' });
      case 'H':
        return pad(hours, length);
      case 'h':
        return pad(hours % 12 || 12, length);
      case 'm':
        return pad(date.getUTCMinutes(), length);
      case 's':
        return pad(date.getUTCSeconds(), length);
      default:
        return part('dayPeriod', { hour: 'numeric', hour12: true });
    }
  };
  return format.replace(
    /'((?:[^']|'')*)'|y{1,4}|Y{1,4}|M{1,4}|d{1,2}|D{1,2}|E{1,4}|H{1,2}|h{1,2}|m{1,2}|s{1,2}|a/g,
    (token, quoted?: string) => {
      if (quoted === undefined) return write(token);
      // Two quotes are one.
      return quoted === '' ? "'" : quoted.replaceAll("''", "'");
    },
  );
}
