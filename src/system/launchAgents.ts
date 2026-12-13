// SPDX-License-Identifier: GPL-3.0-or-later
// Reads the person's own LaunchAgents, in ~/Library/LaunchAgents, as
// Background Services lists them: each plist file there, read as XML, for
// its label, the program it starts and when. Only plain files are read,
// never a link, and only a folder that really is in the home folder; none
// of Apple's and none of Offlane's own is listed. Nothing here starts or
// stops anything.
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import { parsePlist } from '../../shared/launcher/plist';
import type { AgentFile } from '../../shared/system/services';
import { MOST_SERVICES } from '../../shared/system/services';
import { agentListable, launchAgentFacts } from '../../shared/tidy/apps';
import { insideHome, listable } from '../../shared/tidy/rules';

/** The folder, from the home folder. */
export const AGENTS_FOLDER = 'Library/LaunchAgents';

/** The largest plist read: launchd's are a few KB. */
const MOST_AGENT_BYTES = 256 * 1024;

/** The person's LaunchAgents, by their files' names; none where the folder
 *  isn't there or can't be read. */
export async function readLaunchAgents(
  home: string,
  ownBundleId: string,
): Promise<AgentFile[]> {
  let folder: string;
  let names: string[];
  try {
    const realHome = await realpath(home);
    folder = await realpath(path.join(home, AGENTS_FOLDER));
    if (!insideHome(realHome, folder)) return [];
    names = (await readdir(folder)).filter(
      (name) => listable(name) && /\.plist$/i.test(name),
    );
  } catch {
    return [];
  }
  const own = { bundleId: ownBundleId, name: '' };
  const found: AgentFile[] = [];
  for (const file of names.sort((a, b) => a.localeCompare(b, 'en'))) {
    if (found.length >= MOST_SERVICES) break;
    const where = path.join(folder, file);
    const stats = await lstat(where).catch(() => null);
    if (!stats?.isFile()) continue;
    const text =
      stats.size <= MOST_AGENT_BYTES
        ? await readFile(where, 'utf8').catch(() => null)
        : null;
    const facts = launchAgentFacts(text === null ? null : parsePlist(text));
    if (!agentListable(file, facts, own)) continue;
    found.push({ file, path: where, facts });
  }
  return found;
}
