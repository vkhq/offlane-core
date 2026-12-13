// SPDX-License-Identifier: GPL-3.0-or-later
// Captures in Screenshot Finder: Spotlight lists only the screenshots macOS
// took itself, so the pictures Offlane keeps are added to what it lists,
// by the names they leave Offlane's folder by, and that folder is watched
// beside the one macOS saves screenshots in. Screenshot Finder only reads
// them; they are still deleted after seven days unless saved.
//
// No Electron import.
import type { LauncherFinders } from '../launcher';
import { findCaptures } from '../launcher/screenshots/find';
import { watchFolder } from '../launcher/screenshots/watch';
import type { Captures } from './captures';

/** The finders as given, with the captures Offlane keeps found and
 *  watched for too. */
export function withCaptures(
  given: LauncherFinders | undefined,
  captures: Pick<Captures, 'namedPaths'>,
  folder: string,
): LauncherFinders {
  const find = given?.captures?.find ?? findCaptures;
  const watch = given?.captures?.watch ?? watchFolder;
  return {
    ...given,
    captures: {
      ...given?.captures,
      find: async () => {
        const [listed, ours] = await Promise.all([
          find(),
          captures.namedPaths().catch(() => [] as string[]),
        ]);
        // Each once, should Spotlight one day list them too.
        return [...new Set([...(listed ?? []), ...ours])];
      },
      watch: (saved, changed) => {
        const stops = [watch(saved, changed), watch(folder, changed)];
        return () => {
          for (const stop of stops) stop();
        };
      },
    },
  };
}
