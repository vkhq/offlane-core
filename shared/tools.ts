// The contract between a tool's page and its back end. A tool's options are
// declared once (its options.ts), read by its page to draw the form and by
// its handler to validate what the page sent, so the two cannot drift.
// No Electron or React import: both processes use this file.

import {
  type EngineArea,
  type EngineKind,
  type EngineOffer,
  SOURCE_AREA,
  engineDefinition,
  languageChoices,
  notWith,
} from './engines';
import { isLanguageCode } from './languages';
import {
  languageLabel,
  type MacChoiceSource,
  type MacChoices,
} from './helper/reasons';
import type { SaveWhy } from './saveTargets';

/**
 * When an option is shown: only while another option (by key) has one of
 * these values. A hidden option is left out of the form and the summary,
 * and its handler gets its default value.
 */
export type Condition = { option: string; is: SettingValue[] };

export type SelectSetting = {
  kind: 'select';
  label: string;
  options: string[];
  value: string;
  /** The choice as a summary says it, when the value alone wouldn't say
   *  what it is ("English" → "English audio"); null leaves it out. */
  summary?: (value: string) => string | null;
  /** Shows the editor's words for the chosen value (see OptionHints) in
   *  the bar too, after it: Extract Audio's "Original (M4A)". */
  hintInBar?: boolean;
  /** Choices listed but not offered yet, each with the words why ("Comes
   *  with Transcribe"): shown dimmed in the menu, never chosen, and
   *  refused from a page (see `notYet`). */
  later?: Record<string, string>;
  /** Choices only some engines can make, with the kinds that can: on a
   *  tool with an Engine option, the others show them greyed. */
  only?: Partial<Record<string, readonly EngineKind[]>>;
};
export type ToggleSetting = { kind: 'toggle'; label: string; value: boolean };
export type NumberSetting = {
  kind: 'number';
  label: string;
  value: number;
  unit?: string;
  /** Seconds, shown and typed as a time ("1:05.25"), not a number. */
  time?: boolean;
};
export type SliderSetting = { kind: 'slider'; label: string; value: number };
export type TextSetting = {
  kind: 'text';
  label: string;
  value: string;
  placeholder?: string;
  /** The text as a summary says it, when it alone wouldn't say what it is
   *  ("3 MB" → "Under 3 MB"); null leaves it out. */
  summary?: (value: string) => string | null;
};
export type PasswordSetting = {
  kind: 'password';
  label: string;
  placeholder?: string;
};
export type FileSetting = { kind: 'file'; label: string; accept: string };
/**
 * A language this Mac can work in, from a list main asks the Mac for (see
 * `macChoice`). Its value is a language code, or '' for `automatic` when
 * the option has one; '' otherwise means none is chosen yet, and the page
 * picks the person's own.
 */
export type MacChoiceSetting = {
  kind: 'macChoice';
  label: string;
  source: MacChoiceSource;
  value: string;
  /** The choice before the list that leaves it to the Mac, as "Automatic"
   *  or "Detect Language"; none if one must be chosen. */
  automatic?: string;
};
export type InfoSetting = { kind: 'info'; label: string; value: string };
/** A colour picked with the system's colour picker, held as "#rrggbb". */
export type ColourSetting = { kind: 'colour'; label: string; value: string };
/**
 * Which engine a tool runs on (see shared/engines.ts): the first in its
 * bar. Its value is an engine's id, or '' for none chosen yet, which runs
 * on the first engine that can. Main works out which engine a run uses,
 * from what this Mac has and what is downloaded, never the page.
 */
export type EngineSetting = {
  kind: 'engine';
  label: string;
  area: EngineArea;
  value: string;
};
/**
 * A whole number a tool's editor sets on the file, in pixels of the
 * picture as it plays (a crop box's edge): sent to the handler, but never
 * shown in the options bar or the summary, and not reset for being out of
 * the bar. Kept within `min` and `max`; the handler still keeps it within
 * the picture, as the file may not be the one it was set on.
 */
export type EditorSetting = {
  kind: 'editor';
  /** What it is, for anyone reading the code or a saved tab. */
  label: string;
  value: number;
  min: number;
  max: number;
};
/**
 * A list of whole numbers a tool's editor picks on the file (Extract
 * Audio's tracks), held as text, "0,2", so it saves and restores as any
 * other value does. Like `EditorSetting`, sent to the handler but never in
 * the options bar or the summary. Checked as untrusted: anything but
 * comma-separated whole numbers falls back to its default. The handler
 * still checks each number against the file, which may not be the one it
 * was picked on.
 */
export type EditorListSetting = {
  kind: 'editorList';
  /** What it is, for anyone reading the code or a saved tab. */
  label: string;
  value: string;
};

/**
 * What a PDF tool's screen saves, as a page plan (see shared/pdf/plan.ts)
 * written as JSON. Sent to the handler, which checks it again with
 * parsePlan against the files it was given; never shown in the options bar
 * or a summary, and never remembered between runs, as it belongs to the
 * files it was made on. A tab's session keeps it whole or not at all: one
 * longer than MAX_PLAN_BYTES falls back to none, never to part of one.
 */
export type PlanSetting = {
  kind: 'plan';
  /** What it is, for anyone reading the code or a saved tab. */
  label: string;
  value: string;
};

/** The longest plan a page may send, in bytes of UTF-8. */
export const MAX_PLAN_BYTES = 512 * 1024;

/** Whether `value` is no longer than MAX_PLAN_BYTES once written as UTF-8. */
const planSized = (value: string) =>
  // Each character is one to three bytes, so most are told by length alone.
  value.length <= MAX_PLAN_BYTES &&
  (value.length * 3 <= MAX_PLAN_BYTES ||
    new TextEncoder().encode(value).length <= MAX_PLAN_BYTES);

export type Setting = (
  | SelectSetting
  | ToggleSetting
  | NumberSetting
  | SliderSetting
  | TextSetting
  | PasswordSetting
  | FileSetting
  | MacChoiceSetting
  | EngineSetting
  | InfoSetting
  | ColourSetting
  | EditorSetting
  | EditorListSetting
  | PlanSetting
) & {
  when?: Condition;
  /** Set in the tool's own list (see StandardTool.list) or on its
   *  recorder (see RecordInput.choice), never in the options bar; still
   *  in the summary, as any other choice. */
  inList?: boolean;
  /** Shown only while the files chosen include a camera RAW file (see
   *  `isRawName`): a choice that means nothing for other pictures. While
   *  it is hidden its value still goes to the handler, which uses it only
   *  for RAW files. */
  rawOnly?: boolean;
  /** Shown only while the files chosen include one with one of these
   *  extensions (lower case, without the dot): a choice that means nothing
   *  for the others, as a paper size means nothing for a slide deck that
   *  has its own. Hidden, its value still goes to the handler, which uses
   *  it only for those files. */
  onlyFor?: readonly string[];
};

export type SettingValue = string | number | boolean;

/** A tool's options, by key. The key, not the label, is what code reads. */
export type Options = Record<string, Setting>;

type ValueOf<S extends Setting> = S extends ToggleSetting
  ? boolean
  : S extends NumberSetting | SliderSetting | EditorSetting
    ? number
    : string;

/** The values a tool's options hold, typed by each option's kind. */
export type OptionValues<O extends Options> = { [K in keyof O]: ValueOf<O[K]> };

/** Declares a tool's options; only here so the keys and kinds are inferred. */
export const defineOptions = <O extends Options>(options: O) => options;

const initialValue = (setting: Setting): SettingValue =>
  setting.kind === 'toggle'
    ? setting.value
    : 'value' in setting
      ? setting.value
      : '';

export const defaultValues = <O extends Options>(options: O) =>
  Object.fromEntries(
    Object.entries(options).map(([key, setting]) => [
      key,
      initialValue(setting),
    ]),
  ) as OptionValues<O>;

/** Whether option `key` is shown, given the values chosen so far. */
export function isShown(
  options: Options,
  key: string,
  values: Record<string, unknown>,
): boolean {
  const when = options[key]?.when;
  return !when || when.is.includes(values[when.option] as SettingValue);
}

/** Whether option `key` is one the summary shows: shown (see `isShown`),
 *  and not one an editor sets. */
const inSummary = (
  options: Options,
  key: string,
  values: Record<string, unknown>,
) => {
  const kind = options[key]?.kind;
  return (
    kind !== 'editor' &&
    kind !== 'editorList' &&
    kind !== 'plan' &&
    isShown(options, key, values)
  );
};

/**
 * Whether option `key` is one the options bar shows: one the summary shows,
 * and not one the tool's own list sets.
 */
export const inBar = (
  options: Options,
  key: string,
  values: Record<string, unknown>,
) => !options[key]?.inList && inSummary(options, key, values);

/** The choices made, as the summary and History show them. */
export function summarizeOptions<O extends Options>(
  options: O,
  values: OptionValues<O>,
) {
  return Object.entries(options)
    .filter(([key]) => inSummary(options, key, values))
    .map(([key, setting]) => summarize(setting, values[key]))
    .filter((part): part is string => Boolean(part));
}

/** One choice as the summary shows it, or null to leave it out. */
function summarize(setting: Setting, value: SettingValue): string | null {
  switch (setting.kind) {
    case 'select':
      return setting.summary
        ? setting.summary(String(value))
        : String(value) || null;
    case 'info':
      return setting.value || null;
    case 'slider':
      return `${setting.label} ${value}%`;
    case 'toggle':
      return value ? setting.label : null;
    case 'number':
      return setting.time
        ? `${setting.label} ${clock(Number(value))}`
        : `${setting.label} ${value}${setting.unit ?? ''}`;
    case 'text':
      return setting.summary
        ? setting.summary(String(value))
        : String(value) || null;
    case 'file':
      return String(value) || null;
    case 'colour':
      return `${setting.label} ${String(value).toUpperCase()}`;
    case 'macChoice':
      return macChoiceName(setting, String(value));
    case 'engine':
      // Main puts the engine a run used here; none chosen says nothing.
      return engineDefinition(setting.area, value)?.name ?? null;
    case 'plan':
      // The pages chosen are the work itself, not a choice to list.
      return null;
    default:
      return null;
  }
}

/** `setting`, set in the tool's own list rather than the options bar (see
 *  `Setting.inList`). */
export const inList = <S extends Setting>(setting: S): S => ({
  ...setting,
  inList: true,
});

/** `setting`, shown only while a camera RAW file is among the files
 *  chosen (see `Setting.rawOnly`). */
export const rawOnly = <S extends Setting>(
  setting: S,
): S & { rawOnly: true } => ({
  ...setting,
  rawOnly: true,
});

/** `setting`, shown only while a file with one of `extensions` is among
 *  the files chosen (see `Setting.onlyFor`). */
export const onlyFor = <S extends Setting>(
  setting: S,
  extensions: readonly string[],
): S & { onlyFor: readonly string[] } => ({
  ...setting,
  onlyFor: [...extensions],
});

/** `setting`, shown only while option `option` is one of `is`. */
export const shownWhen = <S extends Setting>(
  setting: S,
  option: string,
  is: SettingValue[],
): S => ({ ...setting, when: { option, is } });

/**
 * Checks values sent from the page against the options, treating them as
 * untrusted: unknown keys are dropped, a missing or wrong-typed value falls
 * back to the option's default, a select only takes one of its options, an
 * editor's value is rounded and kept within its range, and a hidden option
 * (see `Condition`) keeps its default.
 */
export function parseValues<O extends Options>(
  options: O,
  raw: unknown,
  /** This Mac's lists, which a `macChoice` must be one of: main's, when it
   *  checks a run. Without them, as on the page, a value need only look
   *  like a language code. */
  choices?: MacChoices,
): OptionValues<O> {
  const input =
    typeof raw === 'object' && raw !== null
      ? (raw as Record<string, unknown>)
      : {};
  const values = defaultValues(options) as Record<string, SettingValue>;
  for (const [key, setting] of Object.entries(options)) {
    const value = input[key];
    switch (setting.kind) {
      case 'toggle':
        if (typeof value === 'boolean') values[key] = value;
        break;
      case 'number':
      case 'slider':
        if (typeof value === 'number' && Number.isFinite(value))
          values[key] = value;
        break;
      case 'select':
        if (
          typeof value === 'string' &&
          setting.options.includes(value) &&
          !offeredLater(setting, value)
        )
          values[key] = value;
        break;
      case 'editor':
        if (typeof value === 'number' && Number.isFinite(value)) {
          values[key] = Math.min(
            setting.max,
            Math.max(setting.min, Math.round(value)),
          );
        }
        break;
      case 'editorList':
        if (typeof value === 'string' && value.length <= 1024) {
          const list = parseList(value);
          if (list) values[key] = formatList(list);
        }
        break;
      case 'plan':
        // Whole or not at all: a plan cut short would save other pages.
        if (typeof value === 'string' && planSized(value)) values[key] = value;
        break;
      case 'macChoice':
        if (macChoiceTakes(setting, value, choices)) values[key] = value;
        break;
      case 'engine':
        // One of the area's engines, or none chosen; whether it can run
        // here is main's to say (see engineForRun).
        if (value === '' || engineDefinition(setting.area, value)) {
          values[key] = value as string;
        }
        break;
      case 'info':
        // Fixed text, never chosen.
        break;
      case 'colour':
        // Only a colour as the picker gives one, kept in small letters.
        if (isHexColour(value)) values[key] = value.toLowerCase();
        break;
      default:
        if (typeof value === 'string' && value.length <= 4096)
          values[key] = value;
    }
  }
  const defaults = defaultValues(options) as Record<string, SettingValue>;
  for (const key of Object.keys(options)) {
    if (!isShown(options, key, values)) values[key] = defaults[key];
  }
  return values as OptionValues<O>;
}

// Builders for the options most tools share.

export const select = (
  label: string,
  options: string[],
  value = options[0],
): SelectSetting => ({ kind: 'select', label, options, value });

/**
 * `setting` with some of its choices listed but not offered yet, each with
 * the words why: they are shown dimmed and can't be chosen. Its default
 * must be one that is offered.
 */
export const notYet = (
  setting: SelectSetting,
  later: Record<string, string>,
): SelectSetting => ({ ...setting, later });

/** Whether a select's choice is one listed but not offered yet. */
export const offeredLater = (setting: SelectSetting, value: string) =>
  setting.later !== undefined && Object.hasOwn(setting.later, value);

export const toggle = (label: string, value = false): ToggleSetting => ({
  kind: 'toggle',
  label,
  value,
});

/**
 * A number of pixels a tool's editor sets (see `EditorSetting`), from
 * `value`, kept within 0 and 8192 unless told otherwise.
 */
export const editorValue = (
  label: string,
  value = 0,
  { min = 0, max = 8192 }: { min?: number; max?: number } = {},
): EditorSetting => ({ kind: 'editor', label, value, min, max });

/**
 * A list of whole numbers a tool's editor picks (see `EditorListSetting`),
 * from `value`; empty, none picked, unless told otherwise.
 */
export const editorList = (label: string, value = ''): EditorListSetting => ({
  kind: 'editorList',
  label,
  value,
});

/** An editor list's numbers ("2,0,2" → [0, 2]: in order, each once), or
 *  null if it isn't one. "" is the empty list. */
export function parseList(value: string): number[] | null {
  if (value === '') return [];
  if (!/^\d{1,4}(,\d{1,4})*$/.test(value)) return null;
  return [...new Set(value.split(',').map(Number))].sort((a, b) => a - b);
}

/** Numbers as an editor list holds them: [0, 2] → "0,2". */
export const formatList = (numbers: number[]) =>
  [...new Set(numbers)].sort((a, b) => a - b).join(',');

/** The pages a PDF tool's screen saves (see `PlanSetting`); none at first. */
export const plan = (label = 'Pages'): PlanSetting => ({
  kind: 'plan',
  label,
  value: '',
});

export const info = (label: string, value: string): InfoSetting => ({
  kind: 'info',
  label,
  value,
});

/** A colour, held as "#rrggbb", picked with the system's colour picker. */
export const colour = (label: string, value: string): ColourSetting => ({
  kind: 'colour',
  label,
  value,
});

/** Whether `value` is a colour as a colour option holds one: "#2f6feb". */
export const isHexColour = (value: unknown): value is string =>
  typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);

export const number = (
  label: string,
  value: number,
  unit?: string,
): NumberSetting => ({ kind: 'number', label, value, unit });

export const text = (
  label: string,
  value = '',
  placeholder?: string,
): TextSetting => ({ kind: 'text', label, value, placeholder });

/**
 * A password typed on the page. The page keeps it only in memory, and sends
 * a run not the password but a ticket for it (see `isSecretTicket`), which
 * main swaps for the password as the run starts. It is never saved with a
 * session, remembered, or kept with a run.
 */
export const password = (
  label: string,
  placeholder?: string,
): PasswordSetting => ({ kind: 'password', label, placeholder });

/** Whether `value` has the shape of a ticket for a password held in main:
 *  a run names a password by one of these, good for one run. */
export const isSecretTicket = (value: unknown): value is string =>
  typeof value === 'string' && /^secret:[A-Za-z0-9_-]{32}$/.test(value);

/** The keys of the options that hold a password. */
export const secretKeys = (options: Options): string[] =>
  Object.keys(options).filter((key) => options[key].kind === 'password');

/**
 * `values` without anything under a password option's key: what may be
 * written down. The same object when there was nothing to take out.
 */
export function withoutSecrets<T>(
  options: Options,
  values: Readonly<Record<string, T>>,
): Readonly<Record<string, T>> {
  const keys = secretKeys(options).filter((key) => Object.hasOwn(values, key));
  if (keys.length === 0) return values;
  const kept = { ...values };
  for (const key of keys) delete kept[key];
  return kept;
}

/**
 * `values` as a run may hold them: a password option holds a ticket or
 * nothing, never a password itself. Anything else there is emptied, so a
 * password a page sent by mistake never reaches a handler or its record.
 */
export function onlyTickets<T extends Record<string, unknown>>(
  options: Options,
  values: T,
): T {
  const checked: Record<string, unknown> = { ...values };
  for (const key of secretKeys(options)) {
    if (Object.hasOwn(checked, key) && !isSecretTicket(checked[key])) {
      checked[key] = '';
    }
  }
  return checked as T;
}

export const file = (label: string, accept: string): FileSetting => ({
  kind: 'file',
  label,
  accept,
});

export const quality = (value = 80): SliderSetting => ({
  kind: 'slider',
  label: 'Quality',
  value,
});

/** A moment, in seconds, shown and typed as a time. */
export const time = (label: string, value: number): NumberSetting => ({
  kind: 'number',
  label,
  value,
  time: true,
});

/** `start` and `end`, in seconds; spread into a tool's options. */
export const timeRange = () => ({
  start: time('Start', 0),
  end: time('End', 10),
});

/** Seconds to the hundredth, as times are shown: "1:05.25", "1:02:05.25". */
export function clock(seconds: number) {
  const hundredths = Math.round(Math.max(0, seconds) * 100);
  const total = Math.floor(hundredths / 100);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  const cs = String(hundredths % 100).padStart(2, '0');
  return h
    ? `${h}:${String(m).padStart(2, '0')}:${s}.${cs}`
    : `${m}:${s}.${cs}`;
}

/**
 * A time as typed, in seconds: "1:05.25", "1:02:05", "65.5" or "65.5s";
 * null if it isn't one. Minutes and seconds after a colon are under 60.
 */
export function parseClock(text: string): number | null {
  const typed = text.trim().replace(/s$/i, '').trim();
  if (!/^\d+(:\d+){0,2}(\.\d+)?$|^\.\d+$/.test(typed)) return null;
  const parts = typed.split(':').map(Number);
  if (parts.slice(1).some((part) => part >= 60)) return null;
  const seconds = parts.reduce((sum, part) => sum * 60 + part, 0);
  return Number.isFinite(seconds) ? Math.round(seconds * 100) / 100 : null;
}

export const pageRange = (label = 'Pages') => text(label, '', '1-3, 5');

export const widthPx = (value: string, options: string[]) =>
  select('Width', options, value);

export const languages = [
  'English (United States)',
  'English (United Kingdom)',
  'Spanish',
  'French',
  'German',
  'Hindi',
  'Japanese',
  'Chinese (Simplified)',
];

export const language = (label = 'Language') => select(label, languages);

/**
 * A language this Mac can work in, chosen from the list main has for
 * `source` (see MacChoiceSetting); with `automatic`, a first choice that
 * leaves it to the Mac. Tools that don't use macOS keep `language()`.
 */
export const macChoice = (
  label: string,
  source: MacChoiceSource,
  automatic?: string,
): MacChoiceSetting => ({
  kind: 'macChoice',
  label,
  source,
  value: '',
  ...(automatic && { automatic }),
});

/** Whether a macChoice option takes `value`: '' (automatic, or none chosen
 *  yet), or a code from this Mac's list; without the list, any code. */
function macChoiceTakes(
  setting: MacChoiceSetting,
  value: unknown,
  choices: MacChoices | undefined,
): value is string {
  if (value === '') return true;
  if (!isLanguageCode(value)) return false;
  if (!choices) return true;
  return (choices[setting.source] ?? []).includes(value);
}

/** A macChoice's value as people read it: its automatic choice's words, or
 *  the language's name; null for none chosen. */
export const macChoiceName = (setting: MacChoiceSetting, value: string) =>
  value ? languageLabel(value) : (setting.automatic ?? null);

/**
 * Why a run can't take a page's `raw` values for its macChoice options, in
 * words; null when it can. Each shown one must be a language from this
 * Mac's list (`choices`, main's), or automatic where it has that: a page
 * can't name a language the Mac doesn't have, or skip one that must be
 * chosen. While the lists aren't known, nothing can be chosen.
 */
export function macChoiceProblem(
  options: Options,
  raw: unknown,
  choices: MacChoices,
): string | null {
  const values = parseValues(options, raw, choices) as Record<
    string,
    SettingValue
  >;
  const sent =
    typeof raw === 'object' && raw !== null
      ? (raw as Record<string, unknown>)
      : {};
  for (const [key, setting] of Object.entries(options)) {
    if (setting.kind !== 'macChoice' || !isShown(options, key, values)) {
      continue;
    }
    const refused = Object.hasOwn(sent, key) && sent[key] !== values[key];
    if (refused || (values[key] === '' && !setting.automatic)) {
      return `This Mac can’t work in that language. Choose another under ${setting.label}.`;
    }
  }
  return null;
}

/**
 * A language the Language option `list` offers in place of `value`, where
 * the list is a downloaded engine's: `value` itself if the list has it,
 * else its language without its region ("fr-FR" is "fr") if that is
 * there; else `value`, to be refused as it is.
 */
export function fitLanguage(list: readonly string[], value: string): string {
  if (list.includes(value)) return value;
  const base = value.split('-')[0].toLowerCase();
  return list.includes(base) ? base : value;
}

/**
 * `options`, this Mac's lists and the values `raw` as a run sees them once
 * `engineFor` says which engine does each area's work: each Language
 * option takes the languages, and Automatic, of the engine that hears or
 * reads it (see languageChoices), and a language sent with its region
 * ("fr-FR", from the launcher) takes the one that engine lists ("fr").
 * Options of other kinds are as they were.
 */
export function onEngines(
  options: Options,
  choices: MacChoices,
  raw: unknown,
  engineFor: (
    area: EngineArea,
  ) => Pick<EngineOffer, 'id' | 'area' | 'languages'> | null,
): { options: Options; choices: MacChoices; raw: unknown } {
  const nextOptions: Options = { ...options };
  const nextChoices: MacChoices = { ...choices };
  const sent =
    typeof raw === 'object' && raw !== null
      ? { ...(raw as Record<string, unknown>) }
      : null;
  for (const [key, setting] of Object.entries(options)) {
    if (setting.kind !== 'macChoice') continue;
    const engine = engineFor(SOURCE_AREA[setting.source]);
    const own = engine?.languages;
    if (!own) continue;
    const { list, automatic } = languageChoices(
      setting.source,
      choices,
      engine,
      setting.automatic,
    );
    nextChoices[setting.source] = list;
    const { automatic: _was, ...rest } = setting;
    nextOptions[key] = { ...rest, ...(automatic && { automatic }) };
    const value = sent?.[key];
    if (sent && typeof value === 'string' && value !== '') {
      sent[key] = fitLanguage(own, value);
    }
  }
  return { options: nextOptions, choices: nextChoices, raw: sent ?? raw };
}

// The Engine option.

/** The Engine option, with its key, if `options` have one. */
export function engineOption(options: Options): [string, EngineSetting] | null {
  for (const [key, setting] of Object.entries(options)) {
    if (setting.kind === 'engine') return [key, setting];
  }
  return null;
}

/** Which engine a tool runs on, as the first item of its bar. */
export const engine = (area: EngineArea): EngineSetting => ({
  kind: 'engine',
  label: 'Engine',
  area,
  value: '',
});

/** Why `choice` of `setting` can't be made with `offer`'s engine, as said
 *  greyed beside it; null if it can. */
export function choiceUnavailable(
  setting: Setting,
  choice: string,
  offer: Pick<EngineOffer, 'kind' | 'name'> | null,
): string | null {
  if (setting.kind !== 'select' || !offer) return null;
  const kinds = setting.only?.[choice];
  return kinds && !kinds.includes(offer.kind) ? notWith(offer) : null;
}

/**
 * Why a run can't take `values` on `offer`'s engine, in words; null if it
 * can. A choice the engine can't make is never changed for another: the
 * person is told, and chooses.
 */
export function engineChoiceProblem(
  options: Options,
  values: Record<string, unknown>,
  offer: Pick<EngineOffer, 'kind' | 'name'>,
): string | null {
  for (const [key, setting] of Object.entries(options)) {
    if (!isShown(options, key, values)) continue;
    const value = String(values[key]);
    if (choiceUnavailable(setting, value, offer)) {
      const engine =
        offer.kind === 'macos' ? 'macOS’s engine' : `${offer.name}`;
      return `${value} can’t be made with ${engine}. Choose another ${setting.label}.`;
    }
  }
  return null;
}

// Running a tool.

/**
 * An earlier run's output, named by the job that wrote it rather than by its
 * path, which the page never sees. The main process looks the path up in its
 * own records: the tool queue's, or the download manager's.
 */
export type OutputRef = {
  source: 'tool' | 'download';
  jobId: string;
  /** Which of the job's outputs; downloads have one. */
  index: number;
};

/** What a page asks the back end to run, once files are paths. */
export type ToolRunRequest = {
  toolId: string;
  /** Absolute paths of the files the user added. */
  files: string[];
  links: string[];
  values: Record<string, unknown>;
};

export type ToolJobStatus =
  | 'queued'
  | 'running'
  | 'done'
  | 'failed'
  | 'cancelled';

/** What a run's card says while it does work that can take a few minutes:
 *  the same words wherever such a run is shown. */
export const TAKES_MINUTES = 'This can take a few minutes.';

/** One run of a tool on one input. */
export type ToolJob = {
  id: string;
  toolId: string;
  /** The file name or link it was run on. */
  input: string;
  status: ToolJobStatus;
  /** 0–100, or null while it cannot tell. */
  progress: number | null;
  /** Names of the files it wrote. */
  outputs: string[];
  /** Once done, the name of the folder it made for its files, when every
   *  one of them is in it ("Year" for a workbook's sheets); none for files
   *  saved directly in the save folder or beside their original. */
  folder?: string;
  /** The input file's size in bytes; unknown for a link. */
  inputSize?: number;
  /** Once done, the size of what it wrote, all its files together. */
  outputSize?: number;
  /** Once done, anything the person should know about the result. */
  note?: string;
  /** Once done, where its results were saved: beside its first input, or
   *  in the save folder. None for a run saving in a folder chosen for it,
   *  as an AI app's is, and for one kept from before this was said. */
  savedTo?: 'beside' | 'download-folder';
  /** Once done, why they aren't beside its first input, or that its tool
   *  changed it where it is: the reason tools.saveTargets gave for that
   *  input before the run. */
  savedWhy?: SaveWhy;
  error?: string;
  createdAt: number;
  /** While it runs, what it has made so far, for its card: a transcript's
   *  newest words. Gone once it ends, and never kept. */
  partial?: string;
  /** While it runs, it has found work that can take a few minutes, as a
   *  scan's pages to recognize are: its card says so (TAKES_MINUTES). Gone
   *  once it ends, and never kept. */
  slow?: true;
  /** While it runs, what it is doing when its progress can't move for a
   *  while: "Getting text recognition ready…". Its card says it in place of
   *  how long it can take. Gone once that step has passed or the job ends,
   *  and never kept. */
  step?: string;
  /** Once done, how many files it renamed in place (Batch Rename). */
  renamed?: number;
  /** Undo can still rename them back. */
  canUndo?: boolean;
};

/**
 * What a tool's list (see StandardTool.list) showed for each of its files
 * when it was run, for the handler to hold the run to: which file each one
 * was, by main's own stamp, and the new name shown for it (null for one
 * left as it is). `locale` is the page's, so names with dates and case are
 * worked out the same in main.
 */
export type ListShown = {
  locale: string;
  files: import('./rename/run').ShownFile[];
};

/** `raw` from the page as a ListShown for `count` files, or null if it
 *  isn't one: never trusted further than its shape. */
export function checkListShown(raw: unknown, count: number): ListShown | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { locale, files } = raw as Record<string, unknown>;
  if (typeof locale !== 'string' || locale.length > 64) return null;
  if (!Array.isArray(files) || files.length !== count) return null;
  const checked = files.map((file: unknown) => {
    const { stamp, name } = (file ?? {}) as Record<string, unknown>;
    if (typeof stamp !== 'string' || stamp.length > 64) return null;
    if (name !== null && (typeof name !== 'string' || name.length > 1024)) {
      return null;
    }
    return { stamp, name };
  });
  if (checked.some((file) => file === null)) return null;
  return { locale, files: checked as ListShown['files'] };
}

/** What the preload exposes to the page as `window.tools`. */
export type ToolsApi = {
  /** The ids of the tools that have a back end. */
  connected: () => Promise<string[]>;
  /**
   * Starts one job per input. Files are the page's own File objects, or
   * files saved with a session, by reference.
   */
  run: (
    toolId: string,
    request: {
      files: (File | import('./types').SavedFile)[];
      links: string[];
      /** Earlier outputs to work on, as in a chain of steps. */
      outputs?: OutputRef[];
      values: Record<string, unknown>;
      /** The file chosen for each file option, by the option's key. */
      attachments?: Record<string, File | import('./types').SavedFile>;
      /** What the tool's list showed of its files (see ListShown). */
      shown?: ListShown;
    },
  ) => Promise<ToolJob[]>;
  /** Renames back what a finished Batch Rename renamed, as far as it can,
   *  once; answers with what it did, in words. */
  undo: (id: string) => Promise<string>;
  /**
   * A recording made in the page, written to disk as it is made so a crash
   * doesn't lose it. `begin` takes MediaRecorder's MIME type and gives the
   * id each piece is sent with; `finish` gives the file, which goes to `run`
   * as one of its files. `leftover` offers, once, a recording the app
   * didn't finish when it last ran; `finish` keeps it and `discard` throws
   * it away, as for one being made. `systemAudio` says why the Mac's own
   * sound can't be recorded here, or null when it can.
   */
  recording: {
    begin: (type: string) => Promise<string>;
    append: (id: string, data: ArrayBuffer) => Promise<void>;
    finish: (id: string) => Promise<import('./types').SavedFile>;
    discard: (id: string) => Promise<void>;
    leftover: () => Promise<{ id: string; when: number } | null>;
    systemAudio: () => Promise<string | null>;
  };
  list: () => Promise<ToolJob[]>;
  cancel: (id: string) => Promise<void>;
  remove: (id: string) => Promise<void>;
  /** Shows a finished job's output in Finder: its `index`th (the first by
   *  default), for a job that made several. */
  reveal: (id: string, index?: number) => Promise<void>;
  /** Opens a finished job's output in the computer's own app for it. */
  open: (id: string, index?: number) => Promise<void>;
  /**
   * A finished job's output as a file the page can give another tool, as
   * it gives one dropped: by a token, never its path.
   */
  outputFile: (
    id: string,
    index?: number,
  ) => Promise<import('./types').SavedFile>;
  /** A frame of a finished job's video output, and its length; nothing
   *  for one that isn't a video, or can't be read. */
  preview: (id: string) => Promise<import('./types').FilePreview>;
  /** Readies a finished job's output to play in the app, with audio
   *  track `audioTrack` (the first by default). */
  preparePlayback: (
    id: string,
    audioTrack?: number,
  ) => Promise<import('./types').PlaybackSource>;
  cancelPlayback: (id: string) => Promise<void>;
  onPlaybackProgress: (
    cb: (progress: import('./types').PlaybackProgress) => void,
  ) => () => void;
  onJob: (cb: (job: ToolJob) => void) => () => void;
  /**
   * A finished job's text output (its `index`th, the first by default), to
   * show on its card: only for a run this page started, and only a .txt,
   * .md, .srt or .vtt file small enough to show.
   */
  outputText: (
    id: string,
    index?: number,
  ) => Promise<import('./textResult').OutputText>;
  /**
   * Readies the file a finished transcript was made from to play from its
   * times, on the transcript's card: only for a run this page started,
   * of a tool whose times are its source's (see playsSource).
   */
  playSource: (id: string) => Promise<import('./types').PlaybackSource>;
  /** Stops readying it, when its card goes first. */
  cancelSource: (id: string) => Promise<void>;
  /**
   * The text a finished job's output was made from, shown beside it (a
   * translation's original): only for a run this page started of a tool
   * whose card shows it (see showsOriginal), read again from its input.
   */
  originalText: (id: string) => Promise<import('./textResult').OutputText>;
  /**
   * The video a finished run's subtitle output (its `index`th) has the
   * times of, through any translations of it (see videoUnderSubtitles), as
   * a file the page can give Burn In Subtitles: by a token, never its path.
   * Only for runs this page started; null where there is no such video.
   */
  subtitledVideo: (
    id: string,
    index?: number,
  ) => Promise<import('./types').SavedFile | null>;
  onJobRemoved: (cb: (id: string) => void) => () => void;
  /**
   * Runs a tool on an editor's file as a preview of what it will make (only
   * a tool whose handler `previews`): nothing is listed or saved, and the
   * file comes back as bytes. `id` names this preview, so it can be stopped
   * (cancelPreview, or another makePreview with the same id) and its
   * progress told apart. Rejects with "Cancelled" once stopped. The file
   * chosen for each file option goes by the token it was saved with.
   */
  makePreview: (
    id: string,
    toolId: string,
    media: import('./types').MediaRef,
    values: Record<string, unknown>,
    attachments?: Record<string, string>,
  ) => Promise<ToolPreview>;
  cancelPreview: (id: string) => Promise<void>;
  onPreviewProgress: (cb: (progress: PreviewProgress) => void) => () => void;
  /** A finished job's GIF, as bytes, for the app's GIF player. */
  gifBytes: (id: string) => Promise<Uint8Array>;
  /**
   * What Batch Rename's list needs to know of the files the page was given
   * (see shared/rename/info.ts): each one's folder, by a key that isn't its
   * path, and dates, and the names already in those folders. Names only:
   * never a path.
   */
  renameInfo: (
    files: (File | import('./types').SavedFile)[],
  ) => Promise<import('./rename/info').RenameInfo>;
};

/** A tool's preview (see ToolsApi.makePreview): the file it would make. */
export type ToolPreview = {
  bytes: Uint8Array;
  /** Its size in bytes, as it would be saved. */
  size: number;
  /** The handler's note, as a run would show it. */
  note?: string;
};

/**
 * What a preview made to be fetched in pieces is answered with: everything
 * but its bytes, which the core sends as binary, a piece at a time.
 */
export type MadePreview = Omit<ToolPreview, 'bytes'>;

/** How far a preview has got: 0–100, or null while it can't tell. */
export type PreviewProgress = { id: string; percent: number | null };
