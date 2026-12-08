// SPDX-License-Identifier: GPL-3.0-or-later
// Close Last Window Quits. The launcher keeps whether it is on, and the apps
// it leaves open, and runs it; turning it on asks for Accessibility.
import { CLOSE_LAST_WINDOW_QUITS } from '../../shared/tweaks/catalog';
import type { FeatureTweak } from './index';
import type { LauncherSwitches } from './launcherSwitch';

export function closeLastWindowQuitsTweak(
  settings: LauncherSwitches,
): FeatureTweak {
  return {
    spec: CLOSE_LAST_WINDOW_QUITS,
    kept: {
      read: () => ({ on: settings.get().closeLastWindowQuits, options: {} }),
      write: async (on) => {
        await settings.set({ closeLastWindowQuits: on });
      },
    },
  };
}
