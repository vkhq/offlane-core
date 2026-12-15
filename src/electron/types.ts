// SPDX-License-Identifier: GPL-3.0-or-later
// What the core's work needs of Electron, as plain shapes: the app's paths
// and version, the Keychain, worker processes, the Trash, notifications,
// hidden windows to print pages to PDF in, and, for the launcher's service,
// the clipboard, pictures macOS draws and waking from sleep. The files beside this one fill them from Electron;
// compose.ts takes them as an argument and imports no Electron value, so
// tests give their own and the core can later run where these are filled
// some other way.
import type { UtilityProcess } from 'electron';

import type { KeySealer } from '../launcher/db';
import type { PrintWindows } from '../pdf/print';
import type {
  LauncherImages,
  LauncherNotifier,
  LauncherPasteboard,
} from '../launcher';

/** The app itself: where things are, what it is, and quitting it. */
export interface CoreApp {
  version(): string;
  /** The person's home folder, Downloads and the app's logs folder. */
  home: string;
  downloads: string;
  logs: string;
  /** The app's own folder: its source tree while developing. */
  appPath: string;
  /** The packaged app's Resources folder, where its programs are. */
  resourcesPath: string;
  /** The system's locale, and the languages the person reads in order. */
  locale(): string;
  preferredLanguages(): readonly string[];
  /** macOS's version, as "15.4.1". */
  systemVersion(): string;
  /** The app that opens a link, by its scheme. */
  appForLink(url: string): Promise<{
    name: string;
    path: string;
    icon: () => string;
  }>;
  /** Quits (Restart, Shut Down and Log Out ask it first). */
  quit(): void;
}

/** Sealing with a key macOS keeps in the Keychain. */
export interface CoreKeychain extends KeySealer {
  /** Whether sealing can be done now. */
  available(): Promise<boolean>;
}

/** A worker process of the app's own: its file, arguments, the name
 *  Activity Monitor shows, if not the core's own, its environment, Node's
 *  own options for it (such as a smaller heap), and whether its output is
 *  the core's streams or pipes the core reads (see fork.ts, which always
 *  asks for pipes). */
export type CoreFork = (
  file: string,
  args: string[],
  options: {
    serviceName: string;
    env?: NodeJS.ProcessEnv;
    execArgv?: string[];
    stdio?: 'pipe' | 'inherit';
  },
) => UtilityProcess;

/** The Finder's and the system's part. */
export interface CoreShell {
  /** Moves a file to the Trash. */
  trashItem(file: string): Promise<void>;
}

/** Everything the core's work needs of Electron. */
export interface CoreElectron {
  app: CoreApp;
  keychain: CoreKeychain;
  fork: CoreFork;
  shell: CoreShell;
  notifier: LauncherNotifier;
  clipboard: LauncherPasteboard;
  images: LauncherImages;
  /** Calls `fn` each time the Mac wakes. */
  onWake(fn: () => void): void;
  /** Calls `fn` each time the Mac is about to sleep or its screen locks. */
  onAway?(fn: () => void): void;
  /** Calls `fn` each time the Mac is about to sleep, and only then. */
  onSleep?(fn: () => void): void;
  /** How long since the person last used a key or the pointer, in ms. */
  idleMs?(): number;
  /** Opens a hidden window to print a page of HTML to PDF in (see
   *  ../pdf/print.ts); none where there are no windows, as in tests. */
  printWindows?: PrintWindows;
}
