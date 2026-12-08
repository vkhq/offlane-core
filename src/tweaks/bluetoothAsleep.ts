// SPDX-License-Identifier: GPL-3.0-or-later
// Bluetooth Off While Asleep. The launcher keeps whether it is on and runs
// it; turning it on asks macOS for Bluetooth the first time, and is refused
// where this Mac can't switch Bluetooth.
import { BLUETOOTH_ASLEEP } from '../../shared/tweaks/catalog';
import type { FeatureTweak } from './index';
import type { LauncherSwitches } from './launcherSwitch';

export function bluetoothAsleepTweak(settings: LauncherSwitches): FeatureTweak {
  return {
    spec: BLUETOOTH_ASLEEP,
    kept: {
      read: () => ({ on: settings.get().bluetoothOffAsleep, options: {} }),
      write: async (on) => {
        await settings.set({ bluetoothOffAsleep: on });
      },
    },
  };
}
