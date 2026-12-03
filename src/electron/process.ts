// SPDX-License-Identifier: GPL-3.0-or-later
// Electron's app, as the core's own process uses it: the binary the desktop
// app ships, started with --core, running the core and nothing else. This
// file only hands Electron's calls over; what is done with them, and in
// which order, is decided in ../main.ts, which takes them as an argument so
// its tests run under plain Node.
import { app } from 'electron';

/** What the core's own process needs of Electron's app. */
export interface CoreHost {
  /** A packaged build, rather than one started from a checkout. */
  readonly packaged: boolean;
  /** The folder Offlane keeps its data in, and its logs folder, as Electron
   *  names them now. */
  getPath(name: 'userData' | 'logs'): string;
  /** Moves Chromium's own profile (its caches, cookies and singleton lock)
   *  to `folder`. Only before `ready`. */
  moveProfile(folder: string): void;
  /** Keeps the process out of the Dock and ⌘Tab. Only before `ready`. */
  stayOutOfDock(): void;
  whenReady(): Promise<void>;
  /** Calls `listener` as Electron is about to quit (asked to, or sent
   *  SIGTERM, or at logout); `hold()` keeps it from quitting until `exit`. */
  onWillQuit(listener: (hold: () => void) => void): void;
  /** Ends the process at once, with `code`. */
  exit(code: number): void;
}

export function electronHost(): CoreHost {
  return {
    packaged: app.isPackaged,
    getPath: (name) => app.getPath(name),
    moveProfile: (folder) => {
      // The session's data follows userData unless it was set on its own;
      // both are set, so neither can land in the app's own profile.
      app.setPath('userData', folder);
      app.setPath('sessionData', folder);
    },
    stayOutOfDock: () => {
      // An accessory app has no Dock icon and isn't in ⌘Tab, but may still
      // post notifications and be named in the prompts macOS shows for it.
      app.setActivationPolicy('accessory');
      app.dock?.hide();
    },
    whenReady: () => app.whenReady(),
    onWillQuit: (listener) =>
      app.on('will-quit', (event) => listener(() => event.preventDefault())),
    exit: (code) => app.exit(code),
  };
}
