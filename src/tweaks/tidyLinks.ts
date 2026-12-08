// SPDX-License-Identifier: GPL-3.0-or-later
// Tidy Copied Links: the clipboard watcher takes tracking parameters out of
// a copied link while this is on. Clipboard History keeps whether it is.
import { TIDY_LINKS } from '../../shared/tweaks/catalog';
import type { FeatureTweak } from './index';
import type { LauncherSwitches } from './launcherSwitch';

export function tidyLinksTweak(settings: LauncherSwitches): FeatureTweak {
  return {
    spec: TIDY_LINKS,
    kept: {
      read: () => ({
        on: settings.get().clipboardHistory.tidyLinks,
        options: {},
      }),
      write: async (on) => {
        await settings.set({ clipboardHistory: { tidyLinks: on } });
      },
    },
  };
}
