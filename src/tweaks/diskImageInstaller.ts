// SPDX-License-Identifier: GPL-3.0-or-later
// Disk Image Installer. The launcher keeps whether it is on and watches for
// disk images while it is; off, an offer already shown installs nothing.
import { DISK_IMAGE_INSTALLER } from '../../shared/tweaks/catalog';
import type { FeatureTweak } from './index';
import type { LauncherSwitches } from './launcherSwitch';

export function diskImageInstallerTweak(
  settings: LauncherSwitches,
): FeatureTweak {
  return {
    spec: DISK_IMAGE_INSTALLER,
    kept: {
      read: () => ({ on: settings.get().installFromDiskImages, options: {} }),
      write: async (on) => {
        await settings.set({ installFromDiskImages: on });
      },
    },
  };
}
