// SPDX-License-Identifier: GPL-3.0-or-later
// offlane-core/shared: what a client needs to list Offlane's tools and show
// their options. Each other file of shared/ is reached by its own path
// (`offlane-core/shared/pdf/types`), as many export the same names, and a
// tool's own pure files by theirs (`offlane-core/tools/video/trim-video/options`).
// Like the rest of shared/, nothing here imports Electron, Node or React.

import { groups as allGroups, groupsWithTools } from '../tools/groups';
import type { ToolGroupInfo } from '../tools/manifest';
import { catalog } from './tools/catalog';

export { catalog, type CatalogEntry } from './tools/catalog';

/** The tool groups a client lists, in order: only those with a tool in the
 *  catalogue, so a group made ready before its first tool never shows
 *  empty. */
export const groups: readonly ToolGroupInfo[] = groupsWithTools(
  allGroups,
  catalog,
);
export {
  defineTool,
  type ToolGroupInfo,
  type ToolManifest,
} from '../tools/manifest';
export type { Options, OptionValues } from './tools';
