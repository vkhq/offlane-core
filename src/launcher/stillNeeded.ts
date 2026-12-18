// SPDX-License-Identifier: GPL-3.0-or-later
// What the launcher's parts say this Mac still lacks of what they keep: the
// scripts not approved here, whether Script Commands are off here, the
// hotkeys macOS didn't give, the apps pinned or given a shortcut that aren't
// installed, and the folder rules, recipes and quicklinks with the folders
// they name. Only read: nothing is approved, held, turned on or changed.
// Whether a folder is on this Mac, and which scripts the Offlane folder
// holds, is for the Offlane folder's part to find (src/folder/
// stillNeeded.ts), which makes the list from these.
//
// No Electron import: every part is passed in, so unit tests load it.
import { mayLookFor } from '../../shared/folder/stillNeeded';
import type { BindingRow } from '../../shared/launcher/bindings';
import type { Quicklink } from '../../shared/launcher/quicklinks';
import type { Recipe } from '../../shared/recipes/types';
import type { RulesList } from '../../shared/rules/types';

/** A folder a thing kept here names, to be looked for on this Mac. */
export interface NamedFolder {
  owner: 'rule' | 'recipe' | 'quicklink';
  id: string;
  title: string;
  /** The folders, as paths on this Mac. */
  paths: string[];
  /** For a quicklink, its target: it is looked for itself, not as a
   *  folder. */
  target?: true;
}

/** What the launcher's parts say, as `launcherStillNeeded` gathers it. */
export interface LauncherStillNeeded {
  scripts: { itemId: string; title: string }[];
  /** Set where Script Commands are off on this Mac, so no script is
   *  listed, whatever a folder holds. */
  scriptsOff?: true;
  hotkeys: { itemId: string; title: string; hotkey: string; given: boolean }[];
  /** Apps named by pins, aliases, hotkeys and quicklinks that aren't
   *  installed; none while the installed apps aren't known. */
  apps: { bundleId: string; name: string; by: 'item' | 'quicklink' }[];
  rules: {
    id: string;
    title: string;
    on: boolean;
    wasOn: boolean;
    stopped: boolean;
  }[];
  /** The tools the recipes use, by id. */
  recipeTools: string[];
  folders: NamedFolder[];
}

export interface LauncherStillNeededDeps {
  /** At most `max` scripts listed whose content isn't approved here. */
  unapproved: (max: number) => Promise<{ itemId: string; title: string }[]>;
  /** Whether Script Commands are off on this Mac. */
  scriptsOff?: () => boolean;
  bindings: () => readonly BindingRow[];
  pinned: () => readonly string[];
  /** The bundle ids of the apps installed; null while they aren't known,
   *  as an app can't then be said to be missing. */
  installed: () => ReadonlySet<string> | null;
  /** Whether an app is at this path, for a quicklink that names one. */
  appAt?: (path: string) => Promise<boolean>;
  quicklinks: () => readonly Quicklink[];
  /** Where a quicklink's target is on this Mac, if it is a file or a
   *  folder: what can be looked for of it. */
  targetOf: (template: string) => string | null;
  recipes: () => Promise<readonly Recipe[]>;
  rules: () => Promise<RulesList>;
}

/** The most of each kind gathered: far more than anyone has. */
const MAX_EACH = 500;

const APP_ITEM = /^app:([^\s/]{1,255})$/;

/** Gathers what the launcher's parts say. A part that fails gives
 *  nothing, and the rest are still said. */
export async function launcherStillNeeded(
  deps: LauncherStillNeededDeps,
): Promise<LauncherStillNeeded> {
  const scripts = await deps.unapproved(MAX_EACH).catch(() => []);
  // Where it can't be told, they are taken to be on: nothing is then said
  // of scripts that may well be listed.
  let scriptsOff = false;
  try {
    scriptsOff = deps.scriptsOff?.() === true;
  } catch {
    scriptsOff = false;
  }

  let rows: readonly BindingRow[] = [];
  try {
    rows = deps.bindings();
  } catch {
    rows = [];
  }
  const hotkeys = rows
    .filter((row) => row.hotkey && !row.off && row.hotkeyOk !== undefined)
    .slice(0, MAX_EACH)
    .map((row) => ({
      itemId: row.itemId,
      title: row.title,
      hotkey: row.hotkey as string,
      given: row.hotkeyOk !== false,
    }));

  let quicklinks: readonly Quicklink[] = [];
  try {
    quicklinks = deps.quicklinks();
  } catch {
    quicklinks = [];
  }

  // Apps: only once the installed ones are known.
  const apps: LauncherStillNeeded['apps'] = [];
  let installed: ReadonlySet<string> | null = null;
  try {
    installed = deps.installed();
  } catch {
    installed = null;
  }
  if (installed && installed.size > 0) {
    const named = new Set<string>();
    let pinned: readonly string[] = [];
    try {
      pinned = deps.pinned();
    } catch {
      pinned = [];
    }
    for (const itemId of [...pinned, ...rows.map((row) => row.itemId)]) {
      const bundleId = APP_ITEM.exec(itemId)?.[1];
      if (!bundleId || installed.has(bundleId) || named.has(bundleId)) {
        continue;
      }
      named.add(bundleId);
      apps.push({ bundleId, name: bundleId, by: 'item' });
    }
    for (const link of quicklinks) {
      if (apps.length >= MAX_EACH) break;
      const bundleId = link.openWithBundleId;
      if (!bundleId || installed.has(bundleId)) continue;
      // Found where its path says, even if the index hasn't listed it yet;
      // never looked for where macOS would reach over the network.
      if (
        link.openWith &&
        link.openWith.startsWith('/') &&
        mayLookFor(link.openWith) &&
        (await deps.appAt?.(link.openWith).catch(() => false))
      ) {
        continue;
      }
      const name = link.openWith
        ? (link.openWith.split('/').pop() ?? '').replace(/\.app$/i, '')
        : '';
      apps.push({ bundleId, name: name || bundleId, by: 'quicklink' });
    }
  }

  const folders: NamedFolder[] = [];
  for (const link of quicklinks) {
    if (folders.length >= MAX_EACH) break;
    let target: string | null = null;
    try {
      target = deps.targetOf(link.template);
    } catch {
      target = null;
    }
    if (target) {
      folders.push({
        owner: 'quicklink',
        id: link.id,
        title: link.name,
        paths: [target],
        target: true,
      });
    }
  }

  const recipeTools = new Set<string>();
  const recipeNames = new Map<string, string>();
  try {
    for (const recipe of (await deps.recipes()).slice(0, MAX_EACH)) {
      recipeNames.set(recipe.id, recipe.name);
      for (const step of recipe.steps) recipeTools.add(step.toolId);
      const save = recipe.end.save;
      if (typeof save === 'object' && folders.length < MAX_EACH * 2) {
        folders.push({
          owner: 'recipe',
          id: recipe.id,
          title: recipe.name,
          paths: [save.folder],
        });
      }
    }
  } catch {
    // Recipes can't be read now: none is said.
  }

  const rules: LauncherStillNeeded['rules'] = [];
  try {
    for (const view of (await deps.rules()).rules.slice(0, MAX_EACH)) {
      const { rule } = view;
      const title = recipeNames.get(rule.recipeId) ?? '';
      rules.push({
        id: rule.id,
        title,
        on: rule.on,
        wasOn: view.onAt !== undefined,
        stopped: view.stopped === true,
      });
      folders.push({
        owner: 'rule',
        id: rule.id,
        title,
        paths: [
          rule.folder,
          ...(typeof rule.original === 'object' ? [rule.original.moveTo] : []),
        ],
      });
    }
  } catch {
    // Rules can't be read now: none is said.
  }

  return {
    scripts,
    ...(scriptsOff ? { scriptsOff: true as const } : {}),
    hotkeys,
    apps,
    rules,
    recipeTools: [...recipeTools],
    folders,
  };
}
