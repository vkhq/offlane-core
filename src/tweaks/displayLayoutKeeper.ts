// SPDX-License-Identifier: GPL-3.0-or-later
// Display Layout Keeper. The launcher's display keeper is on exactly while
// an arrangement is saved, so that is what this reads: turning it on saves
// the displays as they are now, and turning it off forgets them, leaving
// nothing kept or watched. Save and Forget Display Arrangement in the
// launcher turn it on and off the same way.
import type { LauncherStore } from '../launcher/store';
import type { DisplayKeeper } from '../launcher/features/displayKeeper';
import { DISPLAY_LAYOUT_KEEPER } from '../../shared/tweaks/catalog';
import type { FeatureTweak } from './index';

export interface DisplayLayoutPort {
  store: Pick<LauncherStore, 'displays'>;
  displays: Pick<DisplayKeeper, 'save' | 'forget'>;
}

export function displayLayoutKeeperTweak(
  port: DisplayLayoutPort,
): FeatureTweak {
  const saved = () => port.store.displays().length > 0;
  return {
    spec: DISPLAY_LAYOUT_KEEPER,
    kept: {
      read: () => ({ on: saved(), options: {} }),
      write: (on) => {
        if (!on) {
          port.displays.forget();
          return;
        }
        // Already on, the arrangement saved stays as it was.
        if (saved()) return;
        const done = port.displays.save();
        // Not saved: only one display, say. The keeper's note says why.
        if (!saved()) {
          throw new Error(done.toast ?? 'The displays couldn’t be read');
        }
      },
    },
  };
}
