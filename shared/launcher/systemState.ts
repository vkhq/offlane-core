// SPDX-License-Identifier: GPL-3.0-or-later
// What the Mac answers when the system commands ask it something, read: the
// Wi-Fi port, the apps that are open, the shortcuts there are. And what is
// decided from it: which apps Quit All Apps quits, what the menu bar says
// while the Mac is kept awake. Pure: no Electron, Node or React, so the
// unit tests and any page can load it.
import { isBundleId } from './clipboard';

/** What `defaults read` says for something that is on. */
export const readsOn = (output: string) =>
  /^(?:1|true|yes)$/i.test(output.trim());

// ---- Wi-Fi

/**
 * The Wi-Fi port's device ("en0"), of `networksetup -listallhardwareports`;
 * null on a Mac with none.
 */
export function wifiDevice(ports: string): string | null {
  const found = /^Hardware Port: (?:Wi-Fi|AirPort)\r?\nDevice: (\S+)$/m.exec(
    ports,
  );
  // Only a device's name is ever handed on as an argument.
  return found && /^[a-z]{1,8}\d{1,3}$/.test(found[1]) ? found[1] : null;
}

/** Whether Wi-Fi is on, of `networksetup -getairportpower`; null if it
 *  says neither. */
export function wifiIsOn(power: string): boolean | null {
  const found = /:\s*(On|Off)\s*$/i.exec(power.trim());
  return found ? found[1].toLowerCase() === 'on' : null;
}

// ---- The apps that are open

/** An app that is open, with windows of its own. */
export interface OpenApp {
  pid: number;
  bundleId: string;
  name: string;
}

/** The most apps read at once. */
const MAX_OPEN_APPS = 500;

/** Those listed by the script: a line each, of its process id, its bundle
 *  id and its name with tabs between. Anything else is left out. */
export function openApps(listed: string): OpenApp[] {
  const apps = new Map<string, OpenApp>();
  for (const line of listed.split(/\r?\n/)) {
    if (apps.size >= MAX_OPEN_APPS) break;
    const [pid, bundleId, name] = line.split('\t');
    if (!/^[1-9]\d{0,9}$/.test(pid) || !isBundleId(bundleId) || !name?.trim()) {
      continue;
    }
    // An app open twice is one to choose.
    if (!apps.has(bundleId)) {
      apps.set(bundleId, {
        pid: Number(pid),
        bundleId,
        name: name.trim().slice(0, 100),
      });
    }
  }
  return [...apps.values()];
}

/** Finder is never quit: the desktop and the Dock's Trash are its. */
export const FINDER_ID = 'com.apple.finder';

/**
 * The apps Quit All Apps quits: every one open, but Finder, Offlane itself
 * (`own`) and those the person chose to keep.
 */
export function appsToQuit(
  open: readonly OpenApp[],
  keep: readonly string[],
  own: string,
): OpenApp[] {
  const kept = new Set([FINDER_ID, own, ...keep].map((id) => id.toLowerCase()));
  return open.filter(({ bundleId }) => !kept.has(bundleId.toLowerCase()));
}

// ---- Stay Awake

/** How long each timed command keeps the Mac awake, in milliseconds. */
export const AWAKE_TIMES = {
  'command:system-stay-awake-15m': 15 * 60_000,
  'command:system-stay-awake-1h': 60 * 60_000,
  'command:system-stay-awake-3h': 3 * 60 * 60_000,
} as const;

/** How the Mac is being kept awake. */
export interface AwakeState {
  /** When it ends by itself, written as the Mac writes a time; null if it
   *  doesn't. */
  until: string | null;
  /** The app it lasts as long as, by name; null if none. */
  app: string | null;
}

/** What the menu bar's menu says of it, and the note as it starts. */
export function awakeLine({ until, app }: AwakeState): string {
  if (app) return `Staying Awake While ${app} Runs`;
  return until ? `Staying Awake Until ${until}` : 'Staying Awake';
}

// ---- Do Not Disturb

/** The shortcuts, in the Shortcuts app, that turn Do Not Disturb on and
 *  off. The person adds them once. */
export const DND_SHORTCUTS = {
  on: 'Offlane Do Not Disturb On',
  off: 'Offlane Do Not Disturb Off',
} as const;

/** Whether `shortcuts list` names a shortcut. */
export const hasShortcut = (list: string, name: string) =>
  list.split(/\r?\n/).some((line) => line.trim() === name);

/** How to add them, for the person who hasn't: shown as a view. */
export const DND_HELP = `Offlane turns Do Not Disturb on and off through two shortcuts in the Shortcuts app. macOS gives apps no other way. You add them once:

1. Open **Shortcuts** and make a new shortcut.
2. Add the action **Set Focus**, and set it to turn **Do Not Disturb** **On**.
3. Name it **${DND_SHORTCUTS.on}**.
4. Make a second the same way that turns it **Off**, named **${DND_SHORTCUTS.off}**.

Then run this command again.`;
