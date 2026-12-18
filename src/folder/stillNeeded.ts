// SPDX-License-Identifier: GPL-3.0-or-later
// What this Mac still needs, gathered from each part that owns a piece of
// it: the toolkits from their owner, the tweaks from theirs, and what the
// launcher keeps from the launcher (../launcher/stillNeeded.ts). The folders
// those name are looked for here, and, while Script Commands are off, the
// scripts the Offlane folder in use holds are named, as they stay off. What
// the list says, and what each button does, is decided in
// shared/folder/stillNeeded.ts.
//
// Only read: nothing is downloaded, asked of macOS, approved or turned on,
// as nothing is to be done until the person presses a button. Never asked
// for on the way to showing the launcher or a window, as a folder looked
// for may be on a slow or sleeping disk.
//
// No Electron import: every part is passed in, so tests run under Node.
import { stat } from 'node:fs/promises';
import path from 'node:path';

import {
  type FolderFact,
  mayLookFor,
  MAX_OF_A_KIND,
  type RuleFact,
  type StillNeededFacts,
  type StillNeededGathered,
  stillNeeded,
  type ToolkitFact,
} from '../../shared/folder/stillNeeded';
import {
  isToolkitId,
  type ToolkitId,
  type ToolkitStatus,
} from '../../shared/toolkits';
import type { TweakRow } from '../../shared/tweaks/types';
import type { LauncherStillNeeded } from '../launcher/stillNeeded';

export interface StillNeededDeps {
  toolkits?: () => readonly ToolkitStatus[];
  /** The toolkits a tool needs to run at all. */
  requires?: (toolId: string) => readonly ToolkitId[];
  /** Tools used here apart from those in recipes: those whose settings
   *  were kept, as they were last used. */
  toolsUsed?: () => Iterable<string>;
  tweaks?: () => Promise<readonly TweakRow[]>;
  /** What the launcher keeps; null while there is no launcher. */
  launcher?: () => Promise<LauncherStillNeeded> | null;
  /** The names of the scripts in the Offlane folder in use, at most `max`
   *  (./scripts.ts, `scriptNamesIn`); null while no folder is in use. Only
   *  asked for while the launcher says Script Commands are off. */
  folderScripts?: (max: number) => Promise<readonly string[]> | null;
  /** Whether something is at `file`: a folder, where `folder` is set. For
   *  tests; the disk is asked otherwise. */
  isThere?: (file: string, folder: boolean) => Promise<boolean>;
  /** How long one look may take; for tests. */
  lookMs?: number;
  log?: (line: string) => void;
}

/** The most folders looked for in one ask. */
const MAX_LOOKED_FOR = 1_000;

/** How long the disk is given to say whether one folder is there: a disk
 *  that has stopped answering isn't waited for. */
const LOOK_MS = 2_000;

/** What `work` gives, or null if it takes longer than `ms`. */
async function answerSoon<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** How long the scripts in the Offlane folder are given to be named: a
 *  disk that has stopped answering isn't waited for. */
const SCRIPTS_MS = 10_000;

/** The most tool ids taken from one part. */
const MAX_TOOLS = 2_000;

async function isThereOnDisk(file: string, folder: boolean): Promise<boolean> {
  try {
    const info = await stat(file);
    return folder ? info.isDirectory() : true;
  } catch {
    return false;
  }
}

/** A part's answer, or nothing where it fails: the rest is still said. */
async function attempt<T>(
  work: (() => T | Promise<T>) | undefined,
  log: (line: string) => void,
  what: string,
): Promise<T | undefined> {
  if (!work) return undefined;
  try {
    return await work();
  } catch {
    log(`What this Mac still needs couldn’t include ${what}.`);
    return undefined;
  }
}

/** The toolkits as their owner says they stand. */
function toolkitFacts(statuses: readonly ToolkitStatus[]): ToolkitFact[] {
  return statuses.flatMap((status): ToolkitFact[] => {
    if (!isToolkitId(status.id) || status.planned) return [];
    const offer =
      status.offers.find((one) => one.default) ?? status.offers[0] ?? null;
    const state = status.install.state;
    return [
      {
        id: status.id,
        name: status.name,
        installed: status.installed !== null,
        installing: state !== 'idle' && state !== 'error',
        size: offer ? offer.size : null,
      },
    ];
  });
}

/** The toolkits needed by the tools named, by those that are known. */
function toolkitsOf(
  tools: Iterable<string>,
  requires: (toolId: string) => readonly ToolkitId[],
): Set<ToolkitId> {
  const needed = new Set<ToolkitId>();
  let count = 0;
  for (const toolId of tools) {
    if (++count > MAX_TOOLS) break;
    if (typeof toolId !== 'string') continue;
    for (const id of requires(toolId)) if (isToolkitId(id)) needed.add(id);
  }
  return needed;
}

/**
 * Everything this Mac still needs now, each with its button, and the
 * scripts the Offlane folder holds that stay off here. A part that can't
 * say leaves its kind out, and the rest is still listed.
 */
export async function gatherStillNeeded(
  deps: StillNeededDeps,
): Promise<StillNeededGathered> {
  const log = (line: string) => {
    try {
      deps.log?.(line);
    } catch {
      // A log that fails is never the list's problem.
    }
  };
  const isThere = deps.isThere ?? isThereOnDisk;
  const [statuses, tweaks, launcher, settingsTools] = await Promise.all([
    attempt(deps.toolkits, log, 'toolkits'),
    attempt(deps.tweaks, log, 'tweaks'),
    attempt(
      deps.launcher && (() => deps.launcher?.() ?? undefined),
      log,
      'the launcher',
    ),
    attempt(deps.toolsUsed && (() => [...deps.toolsUsed!()]), log, 'tools'),
  ]);

  const facts: StillNeededFacts = {};
  if (statuses && deps.requires) {
    facts.toolkits = toolkitFacts(statuses);
    const requires = deps.requires;
    facts.toolkitsUsed = toolkitsOf(
      [
        ...(launcher?.recipeTools ?? []).slice(0, MAX_TOOLS),
        ...(settingsTools ?? []).slice(0, MAX_TOOLS),
      ],
      (toolId) => {
        try {
          return requires(toolId);
        } catch {
          return [];
        }
      },
    );
  }
  if (tweaks) {
    facts.tweaks = tweaks.map((row) => ({
      title: row.title,
      on: row.on,
      missing: row.missing,
      ...(row.error ? { error: row.error } : {}),
    }));
  }
  if (launcher) {
    facts.scripts = launcher.scripts;
    facts.hotkeys = launcher.hotkeys;
    facts.apps = launcher.apps;
    // Each folder named is looked for once, however many name it.
    const seen = new Map<string, boolean>();
    let looked = 0;
    let stalled = false;
    const lookMs = deps.lookMs ?? LOOK_MS;
    const here = async (file: string, folder: boolean) => {
      if (typeof file !== 'string' || !path.isAbsolute(file)) return false;
      const key = `${folder ? 'd' : 'f'}${file}`;
      const known = seen.get(key);
      if (known !== undefined) return known;
      // Past the most looked for, or once the disk has stopped answering,
      // a folder is taken to be here rather than said to be missing
      // without looking; so is one macOS would reach over the network for.
      if (looked >= MAX_LOOKED_FOR || stalled || !mayLookFor(file)) {
        return true;
      }
      looked += 1;
      const there = await answerSoon(
        isThere(file, folder).catch(() => false),
        lookMs,
      );
      if (there === null) {
        stalled = true;
        return true;
      }
      seen.set(key, there);
      return there;
    };
    const folders: FolderFact[] = [];
    const rulesHere = new Map<string, boolean>();
    // Every one named is looked at, not only the first that are missing: a
    // rule after them whose folder is gone must not be offered to turn on.
    // The list cuts each kind to its most.
    for (const named of launcher.folders) {
      let all = true;
      for (const file of named.paths) {
        if (!(await here(file, named.target !== true))) all = false;
      }
      if (named.owner === 'rule') rulesHere.set(named.id, all);
      if (!all) {
        folders.push({ owner: named.owner, id: named.id, title: named.title });
      }
    }
    facts.folders = folders;
    facts.rules = launcher.rules.map((rule): RuleFact => ({
      ...rule,
      foldersHere: rulesHere.get(rule.id) ?? true,
    }));
  }
  const items = stillNeeded(facts);
  if (!launcher?.scriptsOff || !deps.folderScripts) return { items };
  const folderScripts = deps.folderScripts;
  const names = await attempt(
    () =>
      answerSoon(
        Promise.resolve(folderScripts(MAX_OF_A_KIND) ?? []),
        SCRIPTS_MS,
      ),
    log,
    'the Offlane folder’s scripts',
  );
  if (!Array.isArray(names) || names.length === 0) return { items };
  return { items, scriptsOff: names.slice(0, MAX_OF_A_KIND) };
}
