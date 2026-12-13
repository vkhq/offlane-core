// SPDX-License-Identifier: GPL-3.0-or-later
// Backups of what the launcher keeps: what one holds, how what a file held is
// checked, what restoring one comes to where something is here already, and
// when automatic ones are made and which are kept. No Electron, Node or
// React imports, so main, the launcher page and the unit tests all load it.
import type { Bindings } from './bindings';
import { classify, MAX_CLIP_TEXT, MAX_CLIPS } from './clipboard';
import type { FrecencyTable } from './frecency';
import type { Quicklink } from './quicklinks';
import { MAX_PROJECTS } from '../projects/types';
import { MAX_RECIPES } from '../recipes/types';
import type { SnippetFormat } from './richText';
import {
  keywordKey,
  MAX_SNIPPETS,
  readSnippetExtras,
  snippetErrors,
  type SnippetInput,
  snippetName,
} from './snippets';

/** The version of what a backup holds. */
export const BACKUP_VERSION = 1;

/** How a backup file's name ends. */
export const BACKUP_EXTENSION = 'offlanebackup';

/** The largest backup file that is read. */
export const MAX_BACKUP_BYTES = 256 * 1024 * 1024;

/** A snippet as a backup holds it: decrypted, as the file itself is sealed. */
export interface BackupSnippet {
  /** The id it had, kept so that its alias, hotkey and ranking still find
   *  it; absent where the file's wasn't one. */
  id?: string;
  name: string;
  text: string;
  keyword?: string;
  tags?: string[];
  format?: SnippetFormat;
  created: number;
  updated: number;
  used: number;
}

/** A copy as a backup holds it. Pictures aren't held: a backup would grow by
 *  all of them each day. */
export interface BackupClip {
  text: string;
  created: number;
  lastUsed: number;
  pinned: boolean;
  /** The app it was copied in, by name. */
  app?: string;
}

/** What a backup holds, once its file is opened. */
export interface BackupContents {
  v: typeof BACKUP_VERSION;
  /** When it was made (ms). */
  made: number;
  /** launcher.json, as it was kept: read again by the store, as untrusted
   *  as the file on disk. */
  launcher: Record<string, unknown>;
  /** The app's own settings, by name. */
  settings: Record<string, unknown>;
  snippets: BackupSnippet[];
  clips: BackupClip[];
  /** Recipes, as kept: each read again as untrusted by the recipes' store
   *  when restored. None in a backup made before there were recipes. */
  recipes: unknown[];
  /** Projects, as kept: each read again as untrusted by the projects'
   *  store when restored. None in a backup made before there were any. */
  projects?: unknown[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const SNIPPET_ID = /^[0-9a-f]{32}$/;

/**
 * What a backup file held, checked: it is untrusted, as anyone may have made
 * it. Snippets and copies that aren't sound are dropped, as are those past
 * the most that are kept. Null if it isn't a backup at all, or is a later
 * version's.
 */
export function readBackup(value: unknown): BackupContents | null {
  if (!isObject(value) || value.v !== BACKUP_VERSION) return null;
  const snippets: BackupSnippet[] = [];
  const ids = new Set<string>();
  for (const entry of Array.isArray(value.snippets) ? value.snippets : []) {
    if (snippets.length >= MAX_SNIPPETS) break;
    if (!isObject(entry)) continue;
    const { id, name, text, keyword, tags, format, created, updated, used } =
      entry;
    if (typeof name !== 'string' || typeof text !== 'string') continue;
    const snippet: SnippetInput = {
      name: snippetName(name),
      text,
      ...(typeof keyword === 'string' &&
        keyword.trim() && { keyword: keyword.trim() }),
      ...readSnippetExtras(tags, format),
    };
    const errors = snippetErrors(snippet);
    if (errors.name || errors.text) continue;
    // One whose keyword or tags can't be had is kept without them.
    if (errors.keyword) delete snippet.keyword;
    if (errors.tags) delete snippet.tags;
    const known = typeof id === 'string' && SNIPPET_ID.test(id) && !ids.has(id);
    if (known) ids.add(id);
    const made = isTime(created) ? created : 0;
    snippets.push({
      ...(known && { id }),
      ...snippet,
      created: made,
      updated: isTime(updated) ? updated : made,
      used: isTime(used) ? used : 0,
    });
  }
  const clips: BackupClip[] = [];
  for (const entry of Array.isArray(value.clips) ? value.clips : []) {
    if (clips.length >= MAX_CLIPS) break;
    if (!isObject(entry)) continue;
    const { text, created, lastUsed, pinned, app } = entry;
    if (typeof text !== 'string' || !text || text.length > MAX_CLIP_TEXT) {
      continue;
    }
    const made = isTime(created) ? created : 0;
    clips.push({
      text,
      created: made,
      lastUsed: isTime(lastUsed) ? lastUsed : made,
      pinned: pinned === true,
      ...(typeof app === 'string' &&
        app.length > 0 &&
        app.length <= 200 && { app }),
    });
  }
  return {
    v: BACKUP_VERSION,
    made: isTime(value.made) ? value.made : 0,
    launcher: isObject(value.launcher) ? value.launcher : {},
    settings: isObject(value.settings) ? value.settings : {},
    snippets,
    clips,
    recipes: (Array.isArray(value.recipes) ? value.recipes : [])
      .filter(isObject)
      .slice(0, MAX_RECIPES),
    ...(Array.isArray(value.projects) && {
      projects: value.projects.filter(isObject).slice(0, MAX_PROJECTS),
    }),
  };
}

/** The kind a restored copy is kept as: worked out again from its text, so
 *  a file can't say that something is what it isn't. */
export const clipKindOf = classify;

// ---- Passwords

/** The shortest password a backup is sealed with. */
export const MIN_PASSWORD = 8;
const MAX_PASSWORD = 1000;

/** Why something can't be a backup's password; null if it can. */
export function passwordProblem(password: string): string | null {
  if (password.length < MIN_PASSWORD) {
    return `Use at least ${MIN_PASSWORD} characters`;
  }
  return password.length > MAX_PASSWORD ? 'Use a shorter password' : null;
}

// ---- What is restored

/** The parts of a backup, each restored or left alone as a whole. */
export const BACKUP_PARTS = [
  'settings',
  'quicklinks',
  'snippets',
  'bindings',
  'pins',
  'learning',
  'clips',
  'recipes',
  'projects',
] as const;
export type BackupPart = (typeof BACKUP_PARTS)[number];

/** What is done where a backup has something that is here already: what is
 *  here stays, or the backup's takes its place. */
export type RestoreChoice = 'keep' | 'replace';

export const isRestoreChoice = (value: unknown): value is RestoreChoice =>
  value === 'keep' || value === 'replace';

/** What launcher.json holds that a backup carries, the settings aside. */
export interface LauncherParts {
  frecency: FrecencyTable;
  affinity: Record<string, FrecencyTable>;
  kindAffinity: Record<string, FrecencyTable>;
  calcHistory: { expression: string; at: number }[];
  quicklinks: Quicklink[];
  bindings: Bindings;
  pins: { items: string[]; actions: Record<string, string[]> };
  hidden: { items: string[]; actions: string[] };
}

/** One part of a backup as it is listed before restoring: what it is, and
 *  how much of it there is. */
export interface PartSummary {
  part: BackupPart;
  label: string;
  /** How many the backup has; absent for what isn't counted. */
  count?: number;
}

/** What is in a backup, part by part, leaving out the parts with nothing
 *  in them. `settings` is how many settings it has, of either kind. */
export function backupParts(
  launcher: LauncherParts,
  contents: Pick<BackupContents, 'snippets' | 'clips'> &
    Partial<Pick<BackupContents, 'recipes' | 'projects'>>,
  settings: number,
): PartSummary[] {
  const pinned =
    launcher.pins.items.length +
    Object.values(launcher.pins.actions).flat().length +
    launcher.hidden.items.length +
    launcher.hidden.actions.length;
  const learnt =
    Object.keys(launcher.frecency).length + launcher.calcHistory.length;
  const all: (PartSummary & { there: number })[] = [
    { part: 'settings', label: 'Settings', there: settings },
    {
      part: 'quicklinks',
      label: 'Quicklinks',
      there: launcher.quicklinks.length,
      count: launcher.quicklinks.length,
    },
    {
      part: 'snippets',
      label: 'Snippets',
      there: contents.snippets.length,
      count: contents.snippets.length,
    },
    {
      part: 'bindings',
      label: 'Aliases and Hotkeys',
      there: Object.keys(launcher.bindings).length,
      count: Object.keys(launcher.bindings).length,
    },
    { part: 'pins', label: 'Pinned and Hidden Items', there: pinned },
    {
      part: 'learning',
      label: 'Ranking and Calculator History',
      there: learnt,
    },
    {
      part: 'clips',
      label: 'Clipboard History',
      there: contents.clips.length,
      count: contents.clips.length,
    },
    {
      part: 'recipes',
      label: 'Recipes',
      there: contents.recipes?.length ?? 0,
      count: contents.recipes?.length ?? 0,
    },
    {
      part: 'projects',
      label: 'Projects',
      there: contents.projects?.length ?? 0,
      count: contents.projects?.length ?? 0,
    },
  ];
  return all.flatMap(({ there, ...summary }) => (there > 0 ? [summary] : []));
}

const lower = (text: string) => text.toLowerCase();

/** Two lists as one, the first's entries first, each once. */
const union = <T>(first: readonly T[], second: readonly T[]) => [
  ...new Set([...first, ...second]),
];

/** Two tables as one: where both have an entry, the first's. */
const tables = (first: FrecencyTable, second: FrecencyTable) => ({
  ...second,
  ...first,
});

const tablesByKey = (
  first: Record<string, FrecencyTable>,
  second: Record<string, FrecencyTable>,
) =>
  Object.fromEntries(
    union(Object.keys(first), Object.keys(second)).map((key) => [
      key,
      tables(first[key] ?? {}, second[key] ?? {}),
    ]),
  );

/** How many of a backup's quicklinks clash with those here: one with the id,
 *  the name or the alias of one here that isn't the same all through. */
export function quicklinkClashes(
  here: readonly Quicklink[],
  theirs: readonly Quicklink[],
): number {
  return theirs.filter((link) =>
    here.some((mine) => clashes(mine, link) && !sameLink(mine, link)),
  ).length;
}

const clashes = (mine: Quicklink, link: Quicklink) =>
  mine.id === link.id ||
  lower(mine.name) === lower(link.name) ||
  (mine.alias !== undefined &&
    link.alias !== undefined &&
    lower(mine.alias) === lower(link.alias));

const sameLink = (a: Quicklink, b: Quicklink) =>
  JSON.stringify({ ...a, id: '' }) === JSON.stringify({ ...b, id: '' });

/** How many of a backup's aliases and hotkeys clash with those here: an
 *  item that has other ones here, or ones another item here has. */
export function bindingClashes(here: Bindings, theirs: Bindings): number {
  const aliases = new Map<string, string>();
  const hotkeys = new Map<string, string>();
  for (const [itemId, { alias, hotkey }] of Object.entries(here)) {
    if (alias) aliases.set(lower(alias), itemId);
    if (hotkey) hotkeys.set(hotkey, itemId);
  }
  return Object.entries(theirs).filter(([itemId, { alias, hotkey }]) => {
    const mine = Object.hasOwn(here, itemId) ? here[itemId] : undefined;
    if (mine && (mine.alias !== alias || mine.hotkey !== hotkey)) return true;
    const aliasOf = alias ? aliases.get(lower(alias)) : undefined;
    const hotkeyOf = hotkey ? hotkeys.get(hotkey) : undefined;
    return (
      (aliasOf !== undefined && aliasOf !== itemId) ||
      (hotkeyOf !== undefined && hotkeyOf !== itemId)
    );
  }).length;
}

/**
 * What launcher.json holds once the chosen parts of a backup are restored
 * into it. Where both have the same thing, what is here stays ('keep') or
 * the backup's takes its place ('replace'). What it answers with is read
 * again by the store, which keeps each alias and hotkey once, the first that
 * has it: so whichever side wins is put first here.
 */
export function mergeLauncher<T extends LauncherParts>(
  here: T,
  theirs: LauncherParts,
  choice: RestoreChoice,
  parts: ReadonlySet<BackupPart>,
): T {
  const merged: T = { ...here };
  const [first, second]: [LauncherParts, LauncherParts] =
    choice === 'keep' ? [here, theirs] : [theirs, here];
  if (parts.has('quicklinks')) {
    // The losing side's that clash with one of the winning side's go; the
    // same link on both sides is there once.
    const kept = second.quicklinks.filter(
      (link) => !first.quicklinks.some((winner) => clashes(winner, link)),
    );
    merged.quicklinks =
      choice === 'keep'
        ? [...first.quicklinks, ...kept]
        : // In the order they were here, the backup's new ones last.
          [
            ...here.quicklinks.flatMap((mine) => {
              const winner = theirs.quicklinks.find((link) =>
                clashes(link, mine),
              );
              return winner ? [] : [mine];
            }),
            ...theirs.quicklinks,
          ];
  }
  if (parts.has('bindings')) {
    // The winning side's come first, so that theirs are the ones kept.
    merged.bindings = Object.fromEntries([
      ...Object.entries(first.bindings),
      ...Object.entries(second.bindings).filter(
        ([itemId]) => !Object.hasOwn(first.bindings, itemId),
      ),
    ]);
  }
  if (parts.has('pins')) {
    merged.pins = {
      items: union(first.pins.items, second.pins.items),
      actions: Object.fromEntries(
        union(
          Object.keys(first.pins.actions),
          Object.keys(second.pins.actions),
        ).map((kind) => [
          kind,
          union(
            first.pins.actions[kind] ?? [],
            second.pins.actions[kind] ?? [],
          ),
        ]),
      ),
    };
    merged.hidden = {
      items: union(first.hidden.items, second.hidden.items),
      actions: union(first.hidden.actions, second.hidden.actions),
    };
    // What one side pinned and the other hid is as the winning side has it.
    const pinned = new Set(first.pins.items);
    const hidden = new Set(first.hidden.items);
    merged.hidden.items = merged.hidden.items.filter((id) => !pinned.has(id));
    merged.pins.items = merged.pins.items.filter((id) => !hidden.has(id));
  }
  if (parts.has('learning')) {
    merged.frecency = tables(first.frecency, second.frecency);
    merged.affinity = tablesByKey(first.affinity, second.affinity);
    merged.kindAffinity = tablesByKey(first.kindAffinity, second.kindAffinity);
    const seen = new Set<string>();
    merged.calcHistory = [...first.calcHistory, ...second.calcHistory]
      .filter(({ expression }) => {
        if (seen.has(expression)) return false;
        seen.add(expression);
        return true;
      })
      .sort((a, b) => b.at - a.at);
  }
  return merged;
}

/**
 * The settings a backup changes: all it has ('replace'), or only those not
 * changed here yet ('keep'). Those named in `never` are left as they are,
 * whatever the backup says.
 */
export function settingsToRestore(
  changedHere: ReadonlySet<string>,
  theirs: Record<string, unknown>,
  choice: RestoreChoice,
  never: readonly string[] = [],
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(theirs).filter(
      ([name]) =>
        !never.includes(name) &&
        (choice === 'replace' || !changedHere.has(name)),
    ),
  );
}

/** A snippet here, as restoring needs to know it: its text is decrypted
 *  only when asked for. */
export interface HereSnippet {
  id: string;
  name: string;
  keyword: string | null;
  text: () => string;
}

/** What restoring a backup's snippets comes to. */
export interface SnippetPlan {
  /** Those to add, each with a keyword only if it may have it. */
  add: BackupSnippet[];
  /** Those here that the backup's take the place of, by id. */
  remove: string[];
  /** Those here already, name and text. */
  same: number;
  /** Those left out as one here has their id or keyword ('keep'). */
  kept: number;
  /** Those there was no room for. */
  leftOut: number;
}

/** How many of a backup's snippets clash with those here: one that has the
 *  id or the keyword of one here whose name or text is different. */
export function snippetClashes(
  here: readonly HereSnippet[],
  theirs: readonly BackupSnippet[],
): number {
  const plan = planSnippets(here, theirs, 'keep', () => false);
  return plan.kept;
}

/**
 * Plans restoring a backup's snippets. One here with the same name and text
 * is the same, and nothing is done. One here with the same id (the same
 * snippet, changed since) or the same keyword clashes: it stays, or the
 * backup's takes its place. A keyword that something else has (`taken`: an
 * item's alias) is dropped, and the snippet kept.
 */
export function planSnippets(
  here: readonly HereSnippet[],
  theirs: readonly BackupSnippet[],
  choice: RestoreChoice,
  taken: (keyword: string) => boolean,
  max = MAX_SNIPPETS,
): SnippetPlan {
  const plan: SnippetPlan = {
    add: [],
    remove: [],
    same: 0,
    kept: 0,
    leftOut: 0,
  };
  const left = new Map(here.map((mine) => [mine.id, mine]));
  const byName = new Map<string, HereSnippet[]>();
  for (const mine of here) {
    const key = lower(mine.name);
    byName.set(key, [...(byName.get(key) ?? []), mine]);
  }
  /** The names and texts added so far, to add the same only once. */
  const added = new Set<string>();
  const ids = new Set(here.map(({ id }) => id));
  const keywords = new Map<string, string>();
  for (const { id, keyword } of here) {
    if (keyword) keywords.set(keywordKey(keyword), id);
  }
  for (const theirsOne of theirs) {
    let snippet = theirsOne;
    const twin = `${lower(snippet.name)}\0${snippet.text}`;
    const isSame =
      added.has(twin) ||
      (byName.get(lower(snippet.name)) ?? []).some(
        (mine) => left.has(mine.id) && mine.text() === snippet.text,
      );
    if (isSame) {
      plan.same += 1;
      continue;
    }
    const key = snippet.keyword ? keywordKey(snippet.keyword) : null;
    const clashing = new Set<string>();
    if (snippet.id && left.has(snippet.id)) clashing.add(snippet.id);
    const owner = key === null ? undefined : keywords.get(key);
    if (owner !== undefined) clashing.add(owner);
    if (clashing.size > 0) {
      // One added from this backup has the keyword: it can't be had twice.
      const fromBackup = [...clashing].some((id) => !left.has(id));
      if (choice === 'keep' || fromBackup) {
        plan.kept += 1;
        continue;
      }
      for (const id of clashing) {
        left.delete(id);
        plan.remove.push(id);
        for (const [word, of] of keywords) {
          if (of === id) keywords.delete(word);
        }
      }
    }
    if (left.size + plan.add.length >= max) {
      plan.leftOut += 1;
      continue;
    }
    if (snippet.keyword && taken(snippet.keyword)) {
      const { keyword: _taken, ...rest } = snippet;
      snippet = rest;
    }
    // An id something here has, which it doesn't take the place of, or one
    // used twice in the file: it gets a new one as it is added.
    if (snippet.id && (left.has(snippet.id) || ids.has(snippet.id))) {
      if (!plan.remove.includes(snippet.id)) {
        const { id: _used, ...rest } = snippet;
        snippet = rest;
      }
    }
    if (snippet.id) ids.add(snippet.id);
    if (snippet.keyword) {
      keywords.set(keywordKey(snippet.keyword), snippet.id ?? `new:${twin}`);
    }
    added.add(twin);
    plan.add.push(snippet);
  }
  return plan;
}

// ---- Automatic backups

/** How often a backup is made without being asked for. */
export const BACKUP_EVERY = ['off', 'daily', 'weekly'] as const;
export type BackupEvery = (typeof BACKUP_EVERY)[number];

export const isBackupEvery = (value: unknown): value is BackupEvery =>
  BACKUP_EVERY.includes(value as BackupEvery);

/** How many automatic backups are kept: the latest ones. */
export const KEPT_BACKUPS = 5;

const MINUTE = 60_000;
const DAY = 86_400_000;

/** When the next automatic backup is due: a day or a week after the last,
 *  or in a minute if that has passed or there was none. Null while off. */
export function nextBackupAt(
  every: BackupEvery,
  last: number | null,
  now: number,
): number | null {
  if (every === 'off') return null;
  const gap = every === 'daily' ? DAY : 7 * DAY;
  // A last one in the future is a changed clock: it counts for nothing.
  const due = last === null || last > now ? now : last + gap;
  return Math.max(due, now + MINUTE);
}

const AUTO_NAME = new RegExp(`^backup-(\\d{1,15})\\.${BACKUP_EXTENSION}$`);

/** An automatic backup's file name, which says when it was made. */
export const autoBackupName = (at: number) =>
  `backup-${Math.round(at)}.${BACKUP_EXTENSION}`;

/** When the automatic backup with this name was made; null for any other
 *  file. */
export function autoBackupTime(name: string): number | null {
  const found = AUTO_NAME.exec(name);
  return found ? Number(found[1]) : null;
}

/** Of the files in the backups folder, the automatic backups, the latest
 *  first. */
export function listBackups(names: readonly string[]): string[] {
  return names
    .filter((name) => autoBackupTime(name) !== null)
    .sort((a, b) => (autoBackupTime(b) ?? 0) - (autoBackupTime(a) ?? 0));
}

/** The automatic backups to delete: all but the latest `keep`. Files that
 *  aren't backups are never named. */
export const backupsToPrune = (
  names: readonly string[],
  keep = KEPT_BACKUPS,
): string[] => listBackups(names).slice(Math.max(keep, 0));
