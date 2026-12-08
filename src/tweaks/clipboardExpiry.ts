// SPDX-License-Identifier: GPL-3.0-or-later
// Empty the Clipboard. Clipboard History keeps when the clipboard is
// emptied, and it is on exactly while there is a time or emptying on lock:
// so its settings are those two, and turning it off sets both back to never.
import { isExpiryMinutes } from '../../shared/launcher/clipboard/expiry';
import type { FormValues } from '../../shared/launcher/views';
import { CLIPBOARD_EXPIRY } from '../../shared/tweaks/catalog';
import type { FeatureTweak } from './index';
import type { LauncherSwitches } from './launcherSwitch';

export function clipboardExpiryTweak(settings: LauncherSwitches): FeatureTweak {
  return {
    spec: CLIPBOARD_EXPIRY,
    kept: {
      read: () => {
        const { clearAfterMinutes, clearOnLock } =
          settings.get().clipboardHistory;
        const on = clearAfterMinutes > 0 || clearOnLock;
        // Off, its settings show as they start.
        const options: FormValues = on
          ? { after: String(clearAfterMinutes), onLock: clearOnLock }
          : {};
        return { on, options };
      },
      write: async (on, options) => {
        if (!on) {
          await settings.set({
            clipboardHistory: { clearAfterMinutes: 0, clearOnLock: false },
          });
          return;
        }
        const after = Number(options.after);
        const onLock = options.onLock === true;
        if (!isExpiryMinutes(after)) {
          throw new Error('Not a time the clipboard can be emptied after');
        }
        // Neither would leave it on with nothing to do.
        if (after === 0 && !onLock) {
          throw new Error('Choose when the clipboard is emptied.');
        }
        await settings.set({
          clipboardHistory: { clearAfterMinutes: after, clearOnLock: onLock },
        });
      },
    },
  };
}
