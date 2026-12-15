// SPDX-License-Identifier: GPL-3.0-or-later
// Every tool's modules, as the core runs them: read from the lists the
// build writes from tools/ (shared/tools/catalog.ts and ./backends.ts), so
// nothing is searched for at run time and what the core runs is exactly
// what the app's pages list.

import type { ToolInfo } from '../../shared/launcher/fileTools';
import type { Launch } from '../../shared/launcher/launch';
import { catalog, type CatalogEntry } from '../../shared/tools/catalog';
import type { ToolModules } from '../compose';
import { handlers, launches } from './backends';
import type { ToolHandler } from './queue';

type Listed<T> = readonly (readonly [string, T])[];

/**
 * The modules composeCore takes, from a catalogue and its back ends. A
 * handler or launch for a tool the catalogue doesn't list, or a tool listed
 * twice, is refused: each would be a tool the core could run but no page
 * shows, or one whose name, toolkits and handler disagree.
 */
export function toolModules(
  entries: readonly CatalogEntry[],
  ownHandlers: Listed<ToolHandler>,
  ownLaunches: Listed<Launch>,
): ToolModules {
  const modules: ToolModules = {
    handlers: new Map(),
    options: new Map(),
    names: new Map(),
    groups: new Map(),
    accepts: new Map(),
    needs: new Map(),
    requirements: new Map(),
    readiness: [],
    launches: new Map(),
  };
  for (const { group, manifest, options } of entries) {
    const { id, name } = manifest;
    if (modules.names.has(id)) throw new Error(`${id} is listed twice.`);
    modules.names.set(id, name);
    modules.groups.set(id, group);
    if (options) modules.options.set(id, options);
    const info: ToolInfo = { id, name, accepts: manifest.accepts ?? [] };
    if (manifest.oneFile) info.oneFile = true;
    if (manifest.readsText) info.readsText = true;
    if (manifest.extensions) info.extensions = manifest.extensions;
    if (manifest.enabledBy) info.enabledBy = manifest.enabledBy;
    modules.accepts.set(id, info);
    modules.needs.set(id, manifest.needs ?? []);
    modules.requirements.set(id, manifest.requires ?? []);
    modules.readiness.push(
      manifest.enabledBy ? { id, enabledBy: manifest.enabledBy } : { id },
    );
  }
  const add = <T>(into: Map<string, T>, listed: Listed<T>, what: string) => {
    for (const [id, value] of listed) {
      if (!modules.names.has(id)) {
        throw new Error(`The ${what} for ${id} has no tool of its own.`);
      }
      if (into.has(id)) throw new Error(`${id} has more than one ${what}.`);
      into.set(id, value);
    }
  };
  add(modules.handlers, ownHandlers, 'handler');
  add(modules.launches, ownLaunches, 'launch');
  return modules;
}

/** Every tool in tools/, as the build listed them. */
export const bundledTools = (): ToolModules =>
  toolModules(catalog, handlers, launches);
