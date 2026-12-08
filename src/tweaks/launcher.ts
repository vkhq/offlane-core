// SPDX-License-Identifier: GPL-3.0-or-later
// The tweaks the launcher's features run: switches that changed the Mac
// before Tweaks, listed in the pane and kept by the launcher as before.
import type { LauncherService } from '../launcher';
import { bluetoothAsleepTweak } from './bluetoothAsleep';
import { clipboardExpiryTweak } from './clipboardExpiry';
import { closeLastWindowQuitsTweak } from './closeLastWindowQuits';
import { diskImageInstallerTweak } from './diskImageInstaller';
import { displayLayoutKeeperTweak } from './displayLayoutKeeper';
import type { FeatureTweak } from './index';
import { tidyLinksTweak } from './tidyLinks';

export function launcherTweaks(
  service: Pick<LauncherService, 'settings' | 'store' | 'displays'>,
): FeatureTweak[] {
  return [
    bluetoothAsleepTweak(service.settings),
    tidyLinksTweak(service.settings),
    clipboardExpiryTweak(service.settings),
    closeLastWindowQuitsTweak(service.settings),
    displayLayoutKeeperTweak(service),
    diskImageInstallerTweak(service.settings),
  ];
}
