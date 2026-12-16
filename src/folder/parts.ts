// SPDX-License-Identifier: GPL-3.0-or-later
// Every part of Offlane that keeps things, as it joins a folder in use
// (./session.ts), in the order the in-step part asks for: each kind with a
// file for each item first, then scripts, then the parts that are one file
// (settings, aliases and the like, learnt ranking, this Mac's own settings),
// which point at the things before them. Each gives back what leaves the
// folder again: it is told of nothing more, and lists what it holds as it
// would without a folder.
//
// The launcher's parts join only where the launcher runs; History and
// signatures always do. No Electron import: everything is passed in.
import type { PlaceRoots } from '../../shared/folder/places';
import { joinPad } from '../pad/folder';
import { joinSignatures } from '../pdf/signaturesFolder';
import type { LauncherService } from '../launcher';
import { joinSnippets } from '../launcher/features/snippetsFolder';
import type { RecipeTools } from '../../shared/recipes/check';
import { joinRecipes } from '../recipes/folder';
import { joinRules } from '../rules/folder';
import type { HistoryInFolder } from './history';
import { LauncherKinds } from './launcherKinds';
import type { FolderPart } from './session';
import {
  type HomeLayout,
  joinSettingsParts,
  type SettingsSources,
} from './settingsParts';

export interface FolderPartsDeps {
  /** The home folder, for paths saved as inside it. */
  home: string;
  /** The core's notes folder on this Mac, as the folder's owner's. */
  notes: string;
  macId: () => Promise<string>;
  history: HistoryInFolder;
  signatures: Parameters<typeof joinSignatures>[1];
  /** The launcher's service, where it runs. */
  launcher: () => LauncherService | null;
  /** The tools recipes are checked against. */
  recipeTools: RecipeTools;
  /** The stores the settings parts are made from, but the launcher's. */
  settings: Omit<SettingsSources, 'launcher'>;
  homeLayout?: HomeLayout;
  log?: (line: string) => void;
}

/** The parts, in the order they join. */
export function folderParts(deps: FolderPartsDeps): FolderPart[] {
  const log = (line: string) => deps.log?.(line);
  const rootsOf =
    (root: string): (() => PlaceRoots) =>
    () => ({ home: deps.home, folder: root });
  const parts: FolderPart[] = [];
  const launcher = deps.launcher();
  if (launcher) {
    // Quicklinks, schemes, layouts, work lists and choices: what is taken
    // in is held back from the launcher's lists until it is all in.
    parts.push(({ inStep, root }) => {
      const kinds = new LauncherKinds({
        store: launcher.store,
        apps: () => launcher.apps()?.list() ?? [],
        roots: rootsOf(root),
        notes: deps.notes,
        log,
      });
      kinds.join(inStep);
      launcher.listFrom(kinds.shown, kinds.guard);
      return () => {
        kinds.stop();
        launcher.listFrom(null);
      };
    });
    parts.push(({ inStep }) => {
      const { snippets } = launcher.folderParts;
      joinSnippets(inStep, snippets);
      return () => snippets.tellFolder(null);
    });
    parts.push(({ inStep }) => {
      joinPad(inStep, launcher.pad);
      return () => launcher.pad.tellFolder(null);
    });
    parts.push(({ inStep, root }) => {
      joinRecipes(inStep, launcher.recipes, {
        tools: deps.recipeTools,
        roots: rootsOf(root),
      });
      return () => launcher.recipes.tellFolder(null);
    });
    parts.push(({ inStep, root }) => {
      joinRules(inStep, launcher.folderRules, { roots: rootsOf(root) });
      return () => launcher.folderRules.tellFolder(null);
    });
  }
  parts.push(({ inStep }) => {
    joinSignatures(inStep, deps.signatures);
    return () => deps.signatures.tellFolder(null);
  });
  parts.push(({ inStep, saver, root, folderId }) => {
    deps.history.join({
      inStep,
      folder: root,
      folderId,
      runEnded: () => saver.runEnded('history'),
    });
    return () => deps.history.leave();
  });
  if (launcher) {
    parts.push(({ inStep }) => {
      inStep.joinScripts(launcher.scriptsInFolder);
      return () => {};
    });
    parts.push(({ inStep, saver }) => {
      const joined = joinSettingsParts(inStep, {
        ...deps.settings,
        launcher: launcher.store,
        folder: saver,
        notes: deps.notes,
        macId: deps.macId,
        setLauncherSetting: (name, value) =>
          launcher.folderParts.setLauncherSetting(name, value),
        ...(deps.homeLayout && { home: deps.homeLayout }),
        log,
      });
      return () => joined.stop();
    });
  }
  return parts;
}
