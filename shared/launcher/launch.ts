// SPDX-License-Identifier: GPL-3.0-or-later
// How a tool behaves when the launcher holds files for it: whether it runs
// as it is, runs one of a few choices, or has to be opened; what values a
// run uses; and what it can't do with a file. Each tool says so in its own
// launch.ts, beside its options. No Electron, Node or React imports, so
// main, both pages, the tools and the unit tests all load it.
import {
  defaultValues,
  type Options,
  parseValues,
  type SettingValue,
} from '../tools';
import type { HeldFacts } from './held';

export type { HeldFacts } from './held';

/** A tool's option values, by key. */
export type Values = Record<string, SettingValue>;

/** One choice a tool offers as a row of its own: "Convert to MP3". */
export interface LaunchChoice {
  /** Stable: it is in row ids and in what the launcher learns. */
  id: string;
  /** Verb first, the choice in it: "Convert to MP3". */
  title: string;
  values: Values;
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
  /** Values only the file can tell (Extract Audio's tracks), or null when
   *  the tool has to be opened for this file. */
  defaultsFor?: (facts: HeldFacts) => Values | null;
  /** In a few words, what these values do: "quality 80". */
  detail?: (values: Values) => string | null;
  /** Option keys worth remembering between runs. */
  remember?: string[];
  /** Why it can't be done to this file (a codec it can't read), or null. */
  refuses?: (facts: HeldFacts) => string | null;
}

/** Declares a tool's launch; only here so its type is checked. */
export const defineLaunch = (launch: Launch) => launch;

/** What a choice's id may be: it is in row ids. */
export const CHOICE_ID = /^[a-z0-9-]{1,32}$/;

/** Whether a kind runs from the launcher, rather than opening. */
export const runs = (kind: LaunchKind) =>
  kind === 'instant' || kind === 'choice';

/** Kinds of option never remembered: what a password, a file, a text, a
 *  time or a box drawn on one file says belongs to that file alone. */
const UNREMEMBERED = new Set(['password', 'file', 'text', 'info', 'editor']);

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
 * would be. Null when the tool has to be opened for this file. A choice it
 * doesn't offer is refused.
 */
export function launchValues(
  options: Options,
  launch: Launch,
  {
    remembered,
    choice,
    typed,
    facts,
  }: {
    remembered?: Values;
    choice?: string;
    typed?: Values;
    facts?: HeldFacts;
  } = {},
): Values | null {
  const chosen =
    choice === undefined
      ? undefined
      : launch.choices?.find(({ id }) => id === choice);
  if (choice !== undefined && !chosen) {
    throw new Error('That isn’t one of the tool’s choices');
  }
  const kept: Values = {};
  for (const key of launch.remember ?? []) {
    if (!rememberable(options, key)) continue;
    if (remembered && Object.hasOwn(remembered, key)) {
      kept[key] = remembered[key];
    }
  }
  const fromFile = launch.defaultsFor && facts ? launch.defaultsFor(facts) : {};
  if (fromFile === null) return null;
  // The remembered values first pass on their own, so one that no longer
  // fits (an option since changed) falls back to its default, not to junk.
  const remembering = parseValues(options, {
    ...defaultValues(options),
    ...kept,
  });
  return parseValues(options, {
    ...remembering,
    ...fromFile,
    ...chosen?.values,
    ...typed,
  }) as Values;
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
  if (launch.kind === 'choice' && !launch.choices?.length) {
    problems.push('it is a choice with no choices');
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
