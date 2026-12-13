// SPDX-License-Identifier: GPL-3.0-or-later
// What was noted of a screen recording as it was made, for the page that
// shows it before Make Easier to Follow draws it: whether shortcuts were
// noted, how many clicks and shortcuts there are, and the zooms on its
// clicks, numbered as the tool turns them off. Never the shortcuts
// themselves, nor where the pointer went. The page names the file by a
// reference the app holds, as for playing it (media.ts), under
// `files.tokens`, which no AI app may hold.
//
// No Electron import, so the core can carry it as it is.
import { eventsBeside } from '../capture/follow';
import { zoomsOf } from '../../shared/capture/follow';
import type { NotedOfRecording } from '../../shared/types';
import { defineMethod } from '../api/method';
import type { Registry } from '../api/registry';
import { checkMediaRef, mediaSources, type MediaSourcesDeps } from './media';

/** Adds `media.noted`: null for a file nothing was noted of, as any not
 *  recorded in Offlane. */
export function addNotedMethod(
  registry: Registry,
  deps: MediaSourcesDeps,
): void {
  const find = mediaSources(deps);
  registry.add(
    defineMethod({
      name: 'media.noted',
      scope: 'files.tokens',
      params: (raw: unknown) => ({
        media: checkMediaRef((raw as { media?: unknown } | null)?.media),
      }),
      run: async (ctx, { media }): Promise<NotedOfRecording | null> => {
        const noted = await eventsBeside(find(media, ctx).file);
        return (
          noted && {
            keys: noted.keys,
            clicks: noted.clicks.length,
            shortcuts: noted.shortcuts.length,
            zooms: zoomsOf(noted).map(({ number, from, to }) => ({
              number,
              from,
              to,
            })),
          }
        );
      },
    }),
  );
}
