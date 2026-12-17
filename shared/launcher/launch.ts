// SPDX-License-Identifier: GPL-3.0-or-later
// How a tool behaves when the launcher holds files for it: whether it runs
// as it is, runs one of a few choices, or has to be opened; what values a
// run uses; and what it can't do with a file. Each tool says so in its own
// launch.ts, beside its options. No Electron, Node or React imports, so
// main, both pages, the tools and the unit tests all load it.
import {
  firstChoice,
  languageLabel,
  type MacChoices,
  orderChoices,
} from '../helper/reasons';
import {
  defaultValues,
  engineOption,
  isShown,
  type MacChoiceSetting,
  type Options,
  parseValues,
  type SettingValue,
} from '../tools';
import { undecodableShort } from '../undecodable';
import type { HeldFacts } from './held';

export type { HeldFacts } from './held';

/** A tool's option values, by key. */
export type Values = Record<string, SettingValue>;

/** A row offered first for what a run made: a tool, and the choice of it
 *  to run, if it has choices. */
export interface NextStep {
  toolId: string;
  choice?: string;
}

/** Whether two steps name the same row. */
export const sameStep = (a: NextStep, b: NextStep) =>
  a.toolId === b.toolId && a.choice === b.choice;

/** One choice a tool offers as a row of its own: "Convert to MP3". */
export interface LaunchChoice {
  /** Stable: it is in row ids and in what the launcher learns. */
  id: string;
  /** Verb first, the choice in it: "Convert to MP3". */
  title: string;
  values: Values;
  /** What else it alone is found by: "square" for 1:1. */
  words?: readonly string[];
  /** Why it would change nothing for this file ("Already MP3"), or null
   *  when it would, or when that isn't known yet. */
  pointless?: (facts: HeldFacts) => string | null;
  /** Why it can't be done to this file, or null. */
  refuses?: (facts: HeldFacts) => string | null;
}

/**
 * Instant: the file is enough, and it runs. Choice: one of its choices
 * runs. Editor: the person has to see the file first, so it opens.
 * Combine: it joins several files, whose order matters, so it opens.
 */
export type LaunchKind = 'instant' | 'choice' | 'editor' | 'combine';

export interface Launch {
  kind: LaunchKind;
  /** The page's action word, for History and the footer: "Compress". */
  action: string;
  /** What a run's card says as it goes and once it is done: "Muting",
   *  "Muted". Needed by those that run. */
  words?: { doing: string; done: string };
  /** In first-use order. */
  choices?: LaunchChoice[];
  /** The id of a choice offered before anything is typed whatever was
   *  done before: the one most asked for (Convert PDF to Word), which a
   *  choice used last would otherwise push out of sight. */
  lead?: string;
  /** Choices made from the languages one of its options takes from this
   *  Mac (a `macChoice`), once they are known: one a language, the
   *  person's own first ("Translate to French"). They come after any in
   *  `choices`; see withLanguages. */
  languages?: {
    /** The option they set. */
    key: string;
    /** A choice's title, from the language's name. */
    title: (language: string) => string;
  };
  /** Values only the file can tell (Extract Audio's tracks), or null when
   *  the tool has to be opened for this file. */
  defaultsFor?: (facts: HeldFacts) => Values | null;
  /** In a few words, what these values do: "quality 80". */
  detail?: (values: Values) => string | null;
  /** Option keys worth remembering between runs. */
  remember?: string[];
  /** What is offered first for the files a run of it with these values
   *  made: Extract Text's searchable copy of a scan goes on to Convert PDF
   *  to Word, which needs the text it gave. */
  next?: (values: Values) => readonly NextStep[];
  /** Why it can't be done to this file (a codec it can't read), or null. */
  refuses?: (facts: HeldFacts) => string | null;
  /** Whether this file needs it before anything else: Extract Text for a
   *  scan, which has no text for the other tools until it gives it some.
   *  Its rows then come first (see leadRows). */
  firstFor?: (facts: HeldFacts) => boolean;
  /** Why it can't run on this file until the person gives something only
   *  its page takes ("Needs its password"), or null. Its rows that would
   *  run are dimmed with it, and ↵ opens the tool instead. */
  needsPage?: (facts: HeldFacts) => string | null;
  /** Whether these values can run at all: remembered ones that can't (every
   *  part of a clean-up turned off) are let go, for the defaults. */
  runnable?: (values: Values) => boolean;
}

/** Declares a tool's launch; only here so its type is checked. */
export const defineLaunch = (launch: Launch) => launch;

/** What a choice's id may be: it is in row ids. */
export const CHOICE_ID = /^[a-z0-9-]{1,32}$/;

/**
 * A tool's choices, from one of its option's own list (a select's, or its
 * presets), so their values are never typed twice: those named in `first`
 * in that order, then the rest as listed, less those in `leave`. Throws for
 * a name the list hasn't, so a change to the options can't go unseen.
 */
export function choicesFrom(
  list: readonly string[],
  { first = [], leave = [] }: { first?: string[]; leave?: string[] },
  make: (value: string) => LaunchChoice,
): LaunchChoice[] {
  for (const name of [...first, ...leave]) {
    if (!list.includes(name)) throw new Error(`${name} isn’t offered`);
  }
  return [
    ...first,
    ...list.filter((value) => !first.includes(value) && !leave.includes(value)),
  ].map(make);
}

/** A choice's id from its value: "1.5×" → "1-5x", "90° Right" → "90-right". */
export const choiceId = (value: string) =>
  value
    .toLowerCase()
    .replace(/×/g, 'x')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 32);

/** Says a choice changes nothing for a file with one of these extensions:
 *  "Already MP3". */
export const already =
  (name: string, extensions: readonly string[]) =>
  (facts: HeldFacts): string | null =>
    extensions.includes(facts.ext) ? `Already ${name}` : null;

/** Says a tool that re-encodes the picture can't read this video: one
 *  in HEVC, which Offlane has no decoder for. */
export const reencodes = ({ videoCodec }: HeldFacts): string | null => {
  const format = videoCodec && undecodableShort(videoCodec);
  return format ? `${format} video can’t be converted yet` : null;
};

/** What a row that would run on a locked PDF says: its password is given
 *  on the tool's page, which ↵ opens. */
export const NEEDS_PASSWORD = 'Needs its password';

/** Says a PDF has to be opened with its password, on the tool's page,
 *  before the tool can run on it. */
export const needsPassword = ({ locked }: HeldFacts): string | null =>
  locked ? NEEDS_PASSWORD : null;

/** What a row that needs a PDF's own text says of a scan, whose pages are
 *  pictures with no text: Extract Text gives them text first. */
export const SCANNED =
  'This PDF is a scan with no text. Extract Text can make it searchable.';

/** Says a PDF is a scan, with no text for a tool that needs it. */
export const needsText = ({ scanned }: HeldFacts): string | null =>
  scanned ? SCANNED : null;

/** What main knows of this Mac's languages, for values only it can give:
 *  each list a `macChoice` option takes, and the languages the person reads,
 *  in the system's order. */
export interface LaunchMac {
  choices: MacChoices;
  preferred: readonly string[];
}

/** The macChoice option `key` of `options`, if it is one. */
function macChoiceOf(options: Options, key: string): MacChoiceSetting | null {
  if (!Object.hasOwn(options, key)) return null;
  const setting = options[key];
  return setting.kind === 'macChoice' ? setting : null;
}

/**
 * A launch with its choices of language made from what this Mac has (see
 * Launch.languages): the person's own languages first, then the rest by
 * name. With the Mac not yet known, it has none of them, so only its page
 * is offered. A launch without `languages` is given back as it is.
 */
export function withLanguages(
  launch: Launch,
  options: Options,
  mac: LaunchMac,
): Launch {
  const { languages } = launch;
  const setting = languages && macChoiceOf(options, languages.key);
  if (!languages || !setting) return launch;
  const list = orderChoices(mac.choices[setting.source] ?? [], mac.preferred);
  const seen = new Set((launch.choices ?? []).map(({ id }) => id));
  const made = list.flatMap((code): LaunchChoice[] => {
    const id = choiceId(code);
    // Two codes that say the same once lowercased are offered once.
    if (!CHOICE_ID.test(id) || seen.has(id)) return [];
    seen.add(id);
    const name = languageLabel(code);
    return [
      {
        id,
        title: languages.title(name),
        values: { [languages.key]: code },
        words: [name.toLowerCase(), code.toLowerCase()],
      },
    ];
  });
  return { ...launch, choices: [...(launch.choices ?? []), ...made] };
}

/**
 * Values with each shown language option this Mac decides made one it
 * has: one it hasn't (remembered from before, say) gives way, as on the
 * tool's page, to the automatic choice where the option has one, else to
 * the person's own language, or the first in its list. With an empty list
 * it is left empty, and the run is refused, as the Mac can't do it.
 */
function withMacLanguages(
  options: Options,
  values: Values,
  mac: LaunchMac,
): Values {
  const out = { ...values };
  for (const key of Object.keys(options)) {
    const setting = macChoiceOf(options, key);
    if (!setting || !isShown(options, key, out)) continue;
    const list = mac.choices[setting.source] ?? [];
    const value = out[key];
    if (value === '' && setting.automatic) continue;
    if (typeof value === 'string' && value !== '' && list.includes(value)) {
      continue;
    }
    out[key] = setting.automatic
      ? ''
      : (firstChoice(list, mac.preferred) ?? '');
  }
  return out;
}

/** Whether a kind runs from the launcher, rather than opening. */
export const runs = (kind: LaunchKind) =>
  kind === 'instant' || kind === 'choice';

/** Kinds of option never remembered: what a password, a file, a text, a
 *  time, a box drawn on one file or the pages chosen in one PDF says
 *  belongs to that file alone. */
const UNREMEMBERED = new Set([
  'password',
  'file',
  'text',
  'info',
  'editor',
  'plan',
]);

/** Whether an option may be remembered between runs. */
export function rememberable(options: Options, key: string): boolean {
  if (!Object.hasOwn(options, key)) return false;
  const setting = options[key];
  if (UNREMEMBERED.has(setting.kind) || setting.kind === 'editorList') {
    return false;
  }
  return !(setting.kind === 'number' && setting.time);
}

/**
 * The values a run uses, as main works them out, never the page: the
 * options' defaults, then what was remembered of the last run (its
 * `remember` keys only), then what the file tells (`defaultsFor`), then the
 * choice's, then anything typed; all checked by parseValues as a page's
 * would be. With `mac`, a language must be one this Mac has, and one only
 * it can give is chosen as the tool's page would (see withMacLanguages).
 * Null when the tool has to be opened for this file. A choice it doesn't
 * offer is refused.
 */
export function launchValues(
  options: Options,
  launch: Launch,
  {
    remembered,
    choice,
    typed,
    facts,
    mac,
  }: {
    remembered?: Values;
    choice?: string;
    typed?: Values;
    facts?: HeldFacts;
    mac?: LaunchMac;
  } = {},
): Values | null {
  const choices = mac?.choices;
  const chosen =
    choice === undefined
      ? undefined
      : launch.choices?.find(({ id }) => id === choice);
  if (choice !== undefined && !chosen) {
    throw new Error('That isn’t one of the tool’s choices');
  }
  const kept: Values = {};
  // The engine chosen is kept whatever else is (see ToolSettings).
  const engineKey = engineOption(options)?.[0];
  for (const key of [
    ...(launch.remember ?? []),
    ...(engineKey ? [engineKey] : []),
  ]) {
    if (!rememberable(options, key)) continue;
    if (remembered && Object.hasOwn(remembered, key)) {
      kept[key] = remembered[key];
    }
  }
  // Unknown until the file has been looked at: then the tool opens.
  const fromFile = launch.defaultsFor
    ? facts
      ? launch.defaultsFor(facts)
      : null
    : {};
  if (fromFile === null) return null;
  // The remembered values first pass on their own, so one that no longer
  // fits (an option since changed) falls back to its default, not to junk;
  // and together, so a set that can't run gives way to the defaults.
  let remembering = parseValues(
    options,
    { ...defaultValues(options), ...kept },
    choices,
  ) as Values;
  if (launch.runnable && !launch.runnable(remembering)) {
    remembering = defaultValues(options) as Values;
  }
  const values = parseValues(
    options,
    { ...remembering, ...fromFile, ...chosen?.values, ...typed },
    choices,
  ) as Values;
  return mac ? withMacLanguages(options, values, mac) : values;
}

/**
 * What is wrong with a tool's launch, for its options: choices whose
 * values the options don't offer, ids that are malformed or used twice,
 * and remembered keys that don't exist or must never be kept. Empty when
 * all is well.
 */
export function checkLaunch(options: Options, launch: Launch): string[] {
  const problems: string[] = [];
  if (!launch.action.trim()) problems.push('it has no action word');
  if (runs(launch.kind) && !launch.words) {
    problems.push('it runs, but has no words for its card');
  }
  if (
    launch.kind === 'choice' &&
    !launch.choices?.length &&
    !launch.languages
  ) {
    problems.push('it is a choice with no choices');
  }
  if (launch.languages && !macChoiceOf(options, launch.languages.key)) {
    problems.push(
      `its languages set ${launch.languages.key}, which isn’t a language from this Mac`,
    );
  }
  if (
    launch.lead !== undefined &&
    !launch.choices?.some(({ id }) => id === launch.lead)
  ) {
    problems.push(`it leads with "${launch.lead}", which isn’t a choice`);
  }
  const seen = new Set<string>();
  for (const choice of launch.choices ?? []) {
    if (!CHOICE_ID.test(choice.id)) {
      problems.push(`choice "${choice.id}" has a malformed id`);
    }
    if (seen.has(choice.id)) problems.push(`choice "${choice.id}" is twice`);
    seen.add(choice.id);
    // What the choice says, after the checks a page's values go through.
    const parsed = parseValues(options, {
      ...defaultValues(options),
      ...choice.values,
    }) as Values;
    for (const [key, value] of Object.entries(choice.values)) {
      if (!Object.hasOwn(options, key)) {
        problems.push(
          `choice "${choice.id}" sets ${key}, which isn’t an option`,
        );
      } else if (parsed[key] !== value) {
        problems.push(
          `choice "${choice.id}" sets ${key} to ${String(value)}, which it doesn’t offer`,
        );
      }
    }
  }
  for (const key of launch.remember ?? []) {
    if (!Object.hasOwn(options, key)) {
      problems.push(`it remembers ${key}, which isn’t an option`);
    } else if (!rememberable(options, key)) {
      problems.push(`it remembers ${key}, which must never be kept`);
    }
  }
  return problems;
}
