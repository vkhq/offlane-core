// SPDX-License-Identifier: GPL-3.0-or-later
// The core's Electron, put together from the wrappers beside this file:
// the one place the core's work gets Electron's values, passed to
// composeCore (see types.ts).
import { powerMonitor, utilityProcess } from 'electron';

import { coreApp } from './app';
import { pasteboard } from './clipboard';
import { images } from './images';
import { notifier } from './notification';
import { printWindows } from './print';
import { keychain } from './safeStorage';
import { coreShell } from './shell';
import type { CoreElectron } from './types';

/** Electron's values for the core; called once the app is loaded. */
export function electronForCore(): CoreElectron {
  return {
    app: coreApp(),
    keychain,
    // Ended with the core, and kept to its own files, by fork.ts, which
    // composeCore puts around it.
    fork: (file, args, options) => utilityProcess.fork(file, args, options),
    shell: coreShell,
    notifier,
    clipboard: pasteboard,
    images,
    onWake: (fn) => powerMonitor.on('resume', fn),
    onAway: (fn) => {
      powerMonitor.on('suspend', fn);
      powerMonitor.on('lock-screen', fn);
    },
    onSleep: (fn) => powerMonitor.on('suspend', fn),
    idleMs: () => powerMonitor.getSystemIdleTime() * 1000,
    printWindows,
  };
}
