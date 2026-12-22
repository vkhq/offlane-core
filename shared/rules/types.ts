// SPDX-License-Identifier: GPL-3.0-or-later
// A folder rule: a folder, what to look for in it, and the recipe to run on
// each file that arrives there, and what then becomes of the file itself.
// Read by the core, which keeps, watches and runs rules, and by the app's
// pages, which draw them. No Electron, Node or React import.
import type { FileKind } from '../fileKinds';

/** The version of a rule as it is kept. */
export const RULE_VERSION = 1;

/** The most rules kept. */
export const MAX_RULES = 50;

/** How long a file must stay unchanged before a rule takes it. */
export const STILL_MS = 5_000;

/** A rule stops itself after this many failures in a row. */
export const MAX_FAILURES_IN_A_ROW = 5;

/** And after running on this many files in an hour. */
export const MAX_FILES_AN_HOUR = 200;

/** How many of the latest actions are kept, to be shown and undone. */
export const MAX_LOG = 1_000;

/** The longest name pattern, in characters. */
export const MAX_NAME_PATTERN = 200;

/** The most days a rule may wait for a file to grow old. */
export const MAX_DAYS = 3_650;

/** A rule's id: random, so it says nothing of what the rule does. */
export const RULE_ID = /^[0-9a-f]{32}$/;

/** An action's id, as the log names it. */
export const ACTION_ID = /^[0-9a-f]{32}$/;

/** The topic told, as a ping, whenever a rule, its state or the log
 *  changes: those showing them ask again. */
export const RULES_TOPIC = 'rules:changed';

/** What a file must be for a rule to take it. Every part given must hold;
 *  none given takes every file its recipe takes. */
export interface RuleMatch {
  kinds?: FileKind[];
  /** Words its name holds, or a pattern with * and ?, in any case. */
  name?: string;
  minBytes?: number;
  maxBytes?: number;
  /** It was last changed at least this many days ago. */
  olderThanDays?: number;
}

/** What becomes of a file once its recipe has run on it well: kept where
 *  it is, moved to the Trash, or moved to another folder. */
export type RuleOriginal = 'keep' | 'trash' | { moveTo: string };

export interface FolderRule {
  v: typeof RULE_VERSION;
  id: string;
  on: boolean;
  folder: string;
  match: RuleMatch;
  recipeId: string;
  original: RuleOriginal;
}

/**
 * How a rule is now:
 * - `off`: turned off, or stopped itself (then `note` says why);
 * - `watching`: waiting for files;
 * - `away`: its folder isn't there, as its disk was removed: it carries on
 *   once it is back;
 * - `refused`: Offlane isn't allowed to read its folder;
 * - `waiting`: today's free uses are gone, or every rule is paused.
 */
export type RuleState = 'off' | 'watching' | 'away' | 'refused' | 'waiting';

/** A rule as a list shows it. */
export interface RuleView {
  rule: FolderRule;
  state: RuleState;
  /** Why it is as it is, in words to show; none while all is well. */
  note?: string;
  /** It stopped itself: a face offers to turn it on again. */
  stopped?: boolean;
  /** Files it has seen arrive that it hasn't finished with. */
  pending: number;
  /** Files its recipe is running on now. */
  running: number;
  /** When it was last turned on (ms). */
  onAt?: number;
}

/** What `rules.list` answers. */
export interface RulesList {
  /** Every rule is paused, apart from being on or off. */
  paused: boolean;
  rules: RuleView[];
}

/** One thing a rule did, as the log shows it. */
export interface RuleAction {
  id: string;
  ruleId: string;
  at: number;
  /** The file it ran on, where it was. */
  file: string;
  /** It ran well, it failed, or it was cancelled. */
  outcome: 'done' | 'failed' | 'cancelled';
  /** What it saved. */
  results: string[];
  /** What became of the file it ran on. */
  original: 'kept' | 'trashed' | 'moved';
  /** Where it was moved to. */
  movedTo?: string;
  /** Why it failed, or why the file was kept against the rule. */
  error?: string;
  /** It was run from Run on What's Here, rather than by itself. */
  byHand?: boolean;
  undone?: boolean;
}

/** What would happen to one file in a rule's folder now. */
export interface DryRunFile {
  name: string;
  will: 'run' | 'skip';
  /** Why it is skipped, in words to show. */
  why?: string;
}

/** What `rules.undo` did. */
export interface RuleUndo {
  /** Results moved to the Trash, and those left. */
  moved: number;
  left: number;
  /** How many of those left are as the rule saved them, left only as
   *  another run's too: they haven't changed, and are never said to have.
   *  The rest have changed since. Not there when none are. */
  theirs?: number;
  /** The file it ran on was put back where it was. */
  restored: boolean;
  /** It is in the Trash, where Finder's Put Back returns it. */
  inTrash: boolean;
}

/** Whether `value` looks like a rule's id. */
export const isRuleId = (value: unknown): value is string =>
  typeof value === 'string' && RULE_ID.test(value);
