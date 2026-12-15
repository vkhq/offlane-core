// SPDX-License-Identifier: GPL-3.0-or-later
// What a folder rule decides apart from the disk: whether a rule is sound
// as sent, which folders one may watch, whether a file is one it takes,
// whether two rules would feed each other, and when one must stop itself.
// A rule is read as untrusted wherever it comes from, a page or the file it
// was kept in alike. The watcher (src/rules/) does the rest.
//
// No Electron, Node or React: the app's pages check a rule as it is made.
import type { FileKind } from '../fileKinds';
import { FILE_KINDS, fileKindOf } from '../fileKinds';
import { type RecipeTools, startKinds } from '../recipes/check';
import { recipeUseOf } from '../recipes/tools';
import { isRecipeId, MAX_FOLDER, type Recipe } from '../recipes/types';
import {
  type FolderRule,
  isRuleId,
  MAX_DAYS,
  MAX_FAILURES_IN_A_ROW,
  MAX_FILES_AN_HOUR,
  MAX_NAME_PATTERN,
  RULE_VERSION,
  type RuleMatch,
  type RuleOriginal,
} from './types';

export type CheckedRule =
  | { ok: true; rule: FolderRule }
  | { ok: false; problem: string };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const refused = (problem: string): CheckedRule => ({ ok: false, problem });

/** A control character, or one that turns text around or hides it. */
const UNSEEN = /[\p{Cc}\p{Cf}]/u;

const isCount = (value: unknown, most: number): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= most;

/**
 * Whether `value` is written as one folder: a whole path from the top, with
 * no part that climbs out of it, is empty or ends it. Whether a rule may
 * watch it is `folderProblem`'s to say.
 */
export function isFolderPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 1 &&
    value.length <= MAX_FOLDER &&
    value.startsWith('/') &&
    !value.endsWith('/') &&
    !UNSEEN.test(value) &&
    !value
      .slice(1)
      .split('/')
      .some((part) => part === '' || part === '.' || part === '..')
  );
}

/** What a rule matches, read from anything: only what is given and of the
 *  right shape, else null. */
function readMatch(raw: unknown): RuleMatch | null {
  if (raw === undefined) return {};
  if (!isObject(raw)) return null;
  const known = ['kinds', 'name', 'minBytes', 'maxBytes', 'olderThanDays'];
  if (Object.keys(raw).some((key) => !known.includes(key))) return null;
  const match: RuleMatch = {};
  if (raw.kinds !== undefined) {
    if (
      !Array.isArray(raw.kinds) ||
      raw.kinds.length === 0 ||
      raw.kinds.length > FILE_KINDS.length ||
      raw.kinds.some((kind) => !FILE_KINDS.includes(kind as FileKind))
    ) {
      return null;
    }
    match.kinds = [...new Set(raw.kinds as FileKind[])];
  }
  if (raw.name !== undefined) {
    if (typeof raw.name !== 'string') return null;
    const name = raw.name.trim();
    if (name.length > MAX_NAME_PATTERN || UNSEEN.test(name)) return null;
    if (name) match.name = name;
  }
  for (const key of ['minBytes', 'maxBytes'] as const) {
    if (raw[key] === undefined) continue;
    if (!isCount(raw[key], Number.MAX_SAFE_INTEGER)) return null;
    match[key] = raw[key];
  }
  if (
    match.minBytes !== undefined &&
    match.maxBytes !== undefined &&
    match.minBytes > match.maxBytes
  ) {
    return null;
  }
  if (raw.olderThanDays !== undefined) {
    if (!isCount(raw.olderThanDays, MAX_DAYS)) return null;
    if (raw.olderThanDays > 0) match.olderThanDays = raw.olderThanDays;
  }
  return match;
}

function readOriginal(raw: unknown): RuleOriginal | null {
  if (raw === undefined || raw === 'keep') return 'keep';
  if (raw === 'trash') return 'trash';
  if (!isObject(raw) || Object.keys(raw).length !== 1) return null;
  return isFolderPath(raw.moveTo) ? { moveTo: raw.moveTo } : null;
}

/**
 * A rule's shape, from anything: a page's call or the file rules are kept
 * in. Unknown fields are refused, as is anything of the wrong shape, never
 * fixed up. A rule from a newer version says so. Its id may be missing (one
 * not kept yet), and then is ''. Whether its folder may be watched and its
 * recipe is there is checked apart.
 */
export function readRule(raw: unknown): CheckedRule {
  if (!isObject(raw)) return refused('That isn’t a folder rule');
  if (typeof raw.v === 'number' && raw.v > RULE_VERSION) {
    return refused(
      'This rule was made by a newer version of Offlane. Update Offlane to use it.',
    );
  }
  const known = ['v', 'id', 'on', 'folder', 'match', 'recipeId', 'original'];
  if (Object.keys(raw).some((key) => !known.includes(key))) {
    return refused('That isn’t a folder rule');
  }
  if (raw.v !== RULE_VERSION) return refused('That isn’t a folder rule');
  const id = raw.id ?? '';
  if (id !== '' && !isRuleId(id)) return refused('That isn’t a folder rule');
  if (typeof raw.on !== 'boolean') return refused('That isn’t a folder rule');
  if (!isFolderPath(raw.folder)) return refused('Choose a folder to watch');
  if (!isRecipeId(raw.recipeId)) return refused('Choose a recipe to run');
  const match = readMatch(raw.match);
  if (!match) return refused('What it looks for isn’t right');
  const original = readOriginal(raw.original);
  if (!original) return refused('Choose what happens to the original');
  if (typeof original === 'object' && original.moveTo === raw.folder) {
    return refused('It can’t move files into the folder it watches');
  }
  return {
    ok: true,
    rule: {
      v: RULE_VERSION,
      id: id as string,
      on: raw.on,
      folder: raw.folder,
      match,
      recipeId: raw.recipeId,
      original,
    },
  };
}

/** The parts of a path after `/`. */
const partsOf = (folder: string) => folder.slice(1).split('/');

/**
 * Why a rule may not watch `folder`, or move files to it, or null if it
 * may: only a folder inside the home folder or on a disk, never the home
 * folder itself, its Library, or anything hidden (the Trash among them).
 * `home` is the home folder, as the Mac names it.
 */
export function folderProblem(folder: string, home: string): string | null {
  if (!isFolderPath(folder)) return 'Choose a folder';
  const parts = partsOf(folder);
  if (parts.some((part) => part.startsWith('.'))) {
    return 'Rules can’t watch hidden folders';
  }
  if (folder.startsWith(`${home}/`)) {
    const [first] = partsOf(folder.slice(home.length));
    if (first === 'Library') return 'Rules can’t watch the Library folder';
    return null;
  }
  if (parts[0] === 'Volumes' && parts.length >= 2) return null;
  if (folder === home) return 'Choose a folder inside your home folder';
  return 'Rules watch folders in your home folder or on a disk';
}

/** Whether `folder` is on a disk other than the Mac's own, which can be
 *  removed. */
export const onRemovableDisk = (folder: string) =>
  folder.startsWith('/Volumes/');

/** Extensions that browsers and download apps give a file until it is
 *  whole; such a file is never taken, whatever else it matches. */
const UNFINISHED = new Set([
  'crdownload',
  'download',
  'part',
  'partial',
  'opdownload',
  'filepart',
  'aria2',
  'tmp',
  'temp',
  '!ut',
  'td',
]);

/** Whether a file's name says it isn't whole yet, or isn't the person's
 *  to see: being downloaded, a hidden file, or Office's lock file. */
export function isUnfinished(name: string): boolean {
  if (name.startsWith('.') || name.startsWith('~$')) return true;
  const at = name.lastIndexOf('.');
  return at > 0 && UNFINISHED.has(name.slice(at + 1).toLowerCase());
}

/** A name pattern as a test of a name: with * or ?, the whole name, as a
 *  pattern; without, the words anywhere in it. In any case. */
export function namePattern(pattern: string): (name: string) => boolean {
  const lower = pattern.toLowerCase();
  if (!/[*?]/.test(lower)) return (name) => name.toLowerCase().includes(lower);
  const source = [...lower]
    .map((char) =>
      char === '*'
        ? '.*'
        : char === '?'
          ? '.'
          : char.replace(/[.+^${}()|[\]\\]/g, '\\$&'),
    )
    .join('');
  const test = new RegExp(`^${source}$`, 's');
  return (name) => test.test(name.toLowerCase());
}

/** A file as a rule looks at it. */
export interface SeenFile {
  name: string;
  size: number;
  mtimeMs: number;
}

/** Whether a rule takes a file: yes, or why not, and whether it may later
 *  (it is only too new yet). */
export type Judged =
  | { take: true }
  | { take: false; why: string; later?: true };

const DAY_MS = 24 * 60 * 60 * 1000;

/** Sizes in the words a person reads: "50 MB". */
function sizeWords(bytes: number): string {
  if (bytes >= 1e9) return `${+(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 1e6) return `${+(bytes / 1e6).toFixed(1)} MB`;
  if (bytes >= 1e3) return `${+(bytes / 1e3).toFixed(1)} KB`;
  return `${bytes} bytes`;
}

/**
 * The kinds a rule looks for, or undefined for every kind. "Another kind of
 * file" (`file`) takes documents too, as rules were made before documents
 * were a kind of their own and none can choose them apart yet. Worked out
 * as a rule is matched, never written back, so a rule saved before and
 * after behaves the same.
 */
export function kindsLookedFor(
  match: Pick<RuleMatch, 'kinds'>,
): readonly FileKind[] | undefined {
  const { kinds } = match;
  if (!kinds) return undefined;
  return kinds.includes('file') && !kinds.includes('document')
    ? [...kinds, 'document']
    : kinds;
}

/**
 * Whether a rule takes a file now, by what it looks for and what its recipe
 * takes (`accepts`). A file too new is one it may take later; anything else
 * it doesn't take, it never will.
 */
export function judge(
  match: RuleMatch,
  accepts: readonly FileKind[],
  file: SeenFile,
  now: number,
): Judged {
  if (isUnfinished(file.name)) {
    return { take: false, why: 'It isn’t whole yet, or is hidden' };
  }
  const kind = fileKindOf(file.name);
  const looked = kindsLookedFor(match);
  if (looked && !looked.includes(kind)) {
    return { take: false, why: 'It isn’t a kind the rule looks for' };
  }
  if (!accepts.includes(kind)) {
    return { take: false, why: 'Its recipe doesn’t take this kind of file' };
  }
  if (match.name && !namePattern(match.name)(file.name)) {
    return { take: false, why: 'Its name doesn’t match' };
  }
  if (match.minBytes !== undefined && file.size < match.minBytes) {
    return {
      take: false,
      why: `It’s smaller than ${sizeWords(match.minBytes)}`,
    };
  }
  if (match.maxBytes !== undefined && file.size > match.maxBytes) {
    return {
      take: false,
      why: `It’s larger than ${sizeWords(match.maxBytes)}`,
    };
  }
  if (match.olderThanDays !== undefined) {
    if (now - file.mtimeMs < match.olderThanDays * DAY_MS) {
      const days =
        match.olderThanDays === 1 ? 'day' : `${match.olderThanDays} days`;
      return {
        take: false,
        why: `It was changed in the last ${days}`,
        later: true,
      };
    }
  }
  return { take: true };
}

/** The kinds of file a recipe's results are, from what its steps make:
 *  text is saved as a document (a ".txt", a ".md") or, as subtitles, as a
 *  file of no kind of its own, so it is taken as both. */
export function recipeMakes(
  recipe: Pick<Recipe, 'steps'>,
  tools: RecipeTools,
): FileKind[] {
  let kinds: string[] = startKinds(recipe, tools);
  for (const step of recipe.steps) {
    const use = recipeUseOf(step.toolId);
    if (!('makes' in use)) return [];
    if (use.makes !== 'same') kinds = [use.makes];
  }
  return [
    ...new Set(
      kinds.flatMap((kind): FileKind[] =>
        kind === 'text' ? ['document', 'file'] : [kind as FileKind],
      ),
    ),
  ];
}

/** A rule as another is checked against it: where its results land and
 *  what kinds they are, and what its recipe takes. */
export interface PlacedRule {
  rule: FolderRule;
  accepts: readonly FileKind[];
  makes: readonly FileKind[];
  /** The folder its results are saved in. */
  lands: string;
}

/** Whether `rule` would take files of any of `kinds` arriving in its
 *  folder: by kind alone, as names and sizes can't be known ahead. */
const takesAny = (placed: PlacedRule, kinds: readonly FileKind[]) => {
  const looked = kindsLookedFor(placed.rule.match);
  return kinds.some(
    (kind) =>
      placed.accepts.includes(kind) && (!looked || looked.includes(kind)),
  );
};

/** The kinds of file a rule takes from its folder. */
const kindsTaken = (placed: PlacedRule): FileKind[] => {
  const looked = kindsLookedFor(placed.rule.match);
  return placed.accepts.filter((kind) => !looked || looked.includes(kind));
};

/**
 * Why `rule` can't be on beside `others` that are, or null if it can: its
 * results, or the files it moves, would land in a folder it or another
 * watches and be taken again; another's would land in its own; or two
 * rules watch one folder and one of them moves or bins its files, so each
 * would pull files from under the other.
 */
export function rulesProblem(
  rule: PlacedRule,
  others: readonly PlacedRule[],
): string | null {
  const all = [
    rule,
    ...others.filter(({ rule: { id } }) => id !== rule.rule.id),
  ];
  const { original } = rule.rule;
  for (const other of all) {
    if (other.rule.folder === rule.lands && takesAny(other, rule.makes)) {
      return other === rule
        ? 'Its results would be saved in the folder it watches, and taken again. Save them somewhere else, or look for other kinds of file.'
        : 'Its results would be saved in a folder another rule watches, and taken by it.';
    }
    if (
      typeof original === 'object' &&
      other.rule.folder === original.moveTo &&
      takesAny(other, kindsTaken(rule))
    ) {
      return 'It would move files to a folder another rule watches, and they’d be taken again.';
    }
    if (other === rule) continue;
    if (other.lands === rule.rule.folder && takesAny(rule, other.makes)) {
      return 'Another rule saves its results in this folder, and this rule would take them.';
    }
    const moved = other.rule.original;
    if (
      typeof moved === 'object' &&
      moved.moveTo === rule.rule.folder &&
      takesAny(rule, kindsTaken(other))
    ) {
      return 'Another rule moves files to this folder, and this rule would take them.';
    }
    if (
      other.rule.folder === rule.rule.folder &&
      (original !== 'keep' || other.rule.original !== 'keep')
    ) {
      return 'Another rule watches this folder, and one of them moves or bins its files.';
    }
  }
  return null;
}

/** What a rule has done lately, to say whether it must stop. */
export interface RuleGuard {
  /** Failures since the last file it ran on well. */
  failures: number;
  /** When it started on each file it took by itself (ms), lately. */
  recent: readonly number[];
}

const HOUR_MS = 60 * 60 * 1000;

/** The times in `recent` within the last hour. */
export const lastHour = (recent: readonly number[], now: number) =>
  recent.filter((at) => at > now - HOUR_MS && at <= now);

/** Why a rule must stop itself before taking another file, or null. */
export function stopReason(guard: RuleGuard, now: number): string | null {
  if (guard.failures >= MAX_FAILURES_IN_A_ROW) {
    return `It stopped after ${MAX_FAILURES_IN_A_ROW} failures in a row.`;
  }
  if (lastHour(guard.recent, now).length >= MAX_FILES_AN_HOUR) {
    return `It stopped after ${MAX_FILES_AN_HOUR} files in an hour.`;
  }
  return null;
}

/** The start of the day after `now`, on this Mac's clock: when a rule that
 *  used up today's free uses carries on. */
export function nextDay(now: number): number {
  const day = new Date(now);
  day.setHours(24, 0, 0, 0);
  return day.getTime();
}
