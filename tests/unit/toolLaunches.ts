// SPDX-License-Identifier: GPL-3.0-or-later
// Every tool's launch.ts, options and handler, for tests: found by walking
// tools/. Tools' pages are the app's, so nothing here reads them.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import type { Launch } from '../../shared/launcher/launch';
import type { Options } from '../../shared/tools';

export const toolsDir = path.join(import.meta.dirname, '../../tools');

export interface ToolFiles {
  id: string;
  group: string;
  dir: string;
  /** The default export of its launch.ts, if it has one. */
  launch?: Launch;
  options: Options;
  hasHandler: boolean;
  name: string;
  accepts: string[];
  oneFile: boolean;
  /** It reads documents as text (ToolManifest.readsText). */
  readsText: boolean;
}

/** Every tool, with what it has; loaded as the tests run, as CommonJS. */
export function loadTools(): ToolFiles[] {
  const found: ToolFiles[] = [];
  for (const group of readdirSync(toolsDir, { withFileTypes: true })) {
    if (!group.isDirectory()) continue;
    for (const id of readdirSync(path.join(toolsDir, group.name))) {
      const dir = path.join(toolsDir, group.name, id);
      if (!existsSync(path.join(dir, 'manifest.ts'))) continue;
      const launchFile = path.join(dir, 'launch.ts');
      const launch = existsSync(launchFile)
        ? (require(launchFile) as { default: Launch }).default
        : undefined;
      const options = (
        require(path.join(dir, 'options.ts')) as { options: Options }
      ).options;
      const manifest = readFileSync(path.join(dir, 'manifest.ts'), 'utf8');
      found.push({
        id,
        group: group.name,
        dir,
        launch,
        options,
        hasHandler: existsSync(path.join(dir, 'handler.ts')),
        name: /name: '([^']+)'/.exec(manifest)?.[1] ?? id,
        accepts: [
          ...(/accepts: \[([^\]]*)\]/.exec(manifest)?.[1] ?? '').matchAll(
            /'(\w+)'/g,
          ),
        ].map((match) => match[1]),
        oneFile: /oneFile: true/.test(manifest),
        readsText: /readsText: true/.test(manifest),
      });
    }
  }
  return found;
}
