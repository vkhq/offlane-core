// macOS's System Settings panes: which there are is read from the Mac (see
// settingsOptions.ts), and this table only adds to them, by extension id.
// Each pane opens by its extension's id, from the extensions in
// /System/Library/ExtensionKit/Extensions. The table is also what is listed
// when the Mac's panes can't be read at all, so the launcher never loses its
// Settings rows. No Electron, Node or React imports, so main, the launcher
// page and the unit tests all load it.
import type { LauncherItem } from './types';

/** Extension id, name, and other words it is found by. Each word names
 *  something in that pane on the macOS this ships for, as System Settings'
 *  own search places it: the Firewall is in Network, and the screen saver
 *  is set in Wallpaper, as it has no pane of its own there. A pane listed
 *  here that the Mac lacks isn't listed, and one the Mac has that isn't
 *  here is listed under its own name. */
const PANES: readonly (readonly [id: string, name: string, words: string])[] = [
  [
    'com.apple.systempreferences.AppleIDSettings',
    'Apple Account',
    'icloud apple id',
  ],
  ['com.apple.Family-Settings.extension', 'Family', 'sharing'],
  ['com.apple.wifi-settings-extension', 'Wi-Fi', 'wifi wireless internet'],
  ['com.apple.BluetoothSettings', 'Bluetooth', 'headphones airpods'],
  [
    'com.apple.Network-Settings.extension',
    'Network',
    'ethernet internet dns proxy firewall',
  ],
  ['com.apple.NetworkExtensionSettingsUI.NESettingsUIExtension', 'VPN', ''],
  ['com.apple.Battery-Settings.extension', 'Battery', 'energy power charging'],
  ['com.apple.systempreferences.GeneralSettings', 'General', ''],
  ['com.apple.SystemProfiler.AboutExtension', 'About', 'mac version serial'],
  [
    'com.apple.Software-Update-Settings.extension',
    'Software Update',
    'macos upgrade',
  ],
  ['com.apple.settings.Storage', 'Storage', 'disk space'],
  [
    'com.apple.AirDrop-Handoff-Settings.extension',
    'AirDrop & Continuity',
    'handoff airplay',
  ],
  [
    'com.apple.LoginItems-Settings.extension',
    'Login Items & Extensions',
    'startup launch',
  ],
  ['com.apple.Localization-Settings.extension', 'Language & Region', 'locale'],
  ['com.apple.Date-Time-Settings.extension', 'Date & Time', 'clock timezone'],
  [
    'com.apple.Sharing-Settings.extension',
    'Sharing',
    'file sharing remote login',
  ],
  ['com.apple.Startup-Disk-Settings.extension', 'Startup Disk', 'boot'],
  ['com.apple.Time-Machine-Settings.extension', 'Time Machine', 'backup'],
  ['com.apple.Transfer-Reset-Settings.extension', 'Transfer or Reset', 'erase'],
  [
    'com.apple.Profiles-Settings.extension',
    'Device Management',
    'profiles mdm',
  ],
  [
    'com.apple.Accessibility-Settings.extension',
    'Accessibility',
    'voiceover zoom',
  ],
  [
    'com.apple.Appearance-Settings.extension',
    'Appearance',
    'dark mode light accent',
  ],
  ['com.apple.ControlCenter-Settings.extension', 'Menu Bar', 'control center'],
  ['com.apple.Siri-Settings.extension', 'Siri', 'apple intelligence'],
  ['com.apple.Spotlight-Settings.extension', 'Spotlight', 'search indexing'],
  [
    'com.apple.Desktop-Settings.extension',
    'Desktop & Dock',
    'mission control stage manager',
  ],
  [
    'com.apple.Displays-Settings.extension',
    'Displays',
    'monitor resolution night shift',
  ],
  [
    'com.apple.Wallpaper-Settings.extension',
    'Wallpaper',
    'desktop background screen saver',
  ],
  ['com.apple.Notifications-Settings.extension', 'Notifications', 'alerts'],
  [
    'com.apple.Sound-Settings.extension',
    'Sound',
    'volume audio output input microphone',
  ],
  ['com.apple.Focus-Settings.extension', 'Focus', 'do not disturb'],
  ['com.apple.Screen-Time-Settings.extension', 'Screen Time', 'limits'],
  ['com.apple.Lock-Screen-Settings.extension', 'Lock Screen', 'sleep password'],
  [
    'com.apple.settings.PrivacySecurity.extension',
    'Privacy & Security',
    'permissions filevault',
  ],
  [
    'com.apple.Touch-ID-Settings.extension',
    'Touch ID & Password',
    'fingerprint login',
  ],
  ['com.apple.Users-Groups-Settings.extension', 'Users & Groups', 'accounts'],
  [
    'com.apple.Internet-Accounts-Settings.extension',
    'Internet Accounts',
    'mail google exchange',
  ],
  ['com.apple.Game-Center-Settings.extension', 'Game Center', ''],
  ['com.apple.WalletSettingsExtension', 'Wallet & Apple Pay', 'cards payment'],
  [
    'com.apple.Keyboard-Settings.extension',
    'Keyboard',
    'shortcuts dictation input',
  ],
  ['com.apple.Mouse-Settings.extension', 'Mouse', 'scroll pointer'],
  ['com.apple.Trackpad-Settings.extension', 'Trackpad', 'gestures scroll'],
  [
    'com.apple.Print-Scan-Settings.extension',
    'Printers & Scanners',
    'printing',
  ],
];

/** Panes that are part of System Settings itself on some versions of
 *  macOS rather than an extension of their own, as General is before macOS
 *  27: listed whatever the Mac's extensions say. */
const BUILT_IN = new Set(['com.apple.systempreferences.GeneralSettings']);

const PREFIX = 'setting:';
const ids = new Set<string>(PANES.map(([id]) => PREFIX + id));
const extras = new Map(
  PANES.map(([id, name, words]) => [id, { name, words }] as const),
);

/** Whether an item id names a pane that is listed in the table here. */
export const isSettingId = (itemId: string) => ids.has(itemId);

/** Whether an item id names a pane rather than an option inside one: a pane's
 *  is its extension's id alone, and an option's adds its spot after `?` or
 *  `/`. Whether the pane is on this Mac is the provider's to say. */
export const isPaneId = (itemId: string) => /^setting:[\w.-]+$/.test(itemId);

/** What opens a pane: System Settings' own link to it. */
export const settingUrl = (itemId: string) =>
  `x-apple.systempreferences:${itemId.slice(PREFIX.length)}`;

/** The table's name for a pane, if the table has it. */
export const tableName = (paneId: string) => extras.get(paneId)?.name;

/** A pane as the Mac names it. */
export interface PaneName {
  /** The extension's bundle id. */
  id: string;
  name: string;
}

/** Each phrase, all of them together, and each word, without repeats: so
 *  that "dark mode" is found as well as "dark". */
function keywordsOf(phrases: readonly string[]): string[] | undefined {
  const kept = phrases.map((phrase) => phrase.trim()).filter(Boolean);
  if (kept.length === 0) return undefined;
  const all = kept.join(' ');
  return [...new Set([all, ...kept, ...all.split(' ')])];
}

const paneRow = (
  id: string,
  name: string,
  phrases: readonly string[],
  icon?: LauncherItem['icon'],
): LauncherItem => ({
  id: PREFIX + id,
  source: 'setting',
  title: name,
  subtitle: 'System Settings',
  keywords: keywordsOf(phrases),
  ...(icon && { icon }),
  actions: ['open', 'set-alias', 'set-hotkey', 'reset-ranking'],
});

/** The table's panes as rows: what is listed when the Mac's panes can't be
 *  read, and what a launcher page lists until it is told the Mac's. */
export const settingItems: LauncherItem[] = PANES.map(([id, name, words]) =>
  paneRow(id, name, [words]),
);

/**
 * The rows of the panes this Mac has (`found`, as read from its extensions),
 * each under the Mac's own name, with the table's words where the table
 * knows it and the table's name as a word where the Mac names it otherwise
 * ("Menu Bar" finds Control Center on a Mac that calls it that). Panes the
 * table marks as built in are added where the Mac has no extension for
 * them. Where nothing was found, as when the Mac's panes couldn't be read,
 * the table's rows. `iconOf` gives a pane's icon, if it has one.
 */
export function paneItems(
  found: readonly PaneName[],
  iconOf: (paneId: string) => LauncherItem['icon'] = () => undefined,
): LauncherItem[] {
  if (found.length === 0) return settingItems;
  const rows: LauncherItem[] = [];
  const seen = new Set<string>();
  for (const { id, name } of found) {
    if (seen.has(id)) continue;
    seen.add(id);
    const extra = extras.get(id);
    const otherName =
      extra && extra.name.toLowerCase() !== name.toLowerCase()
        ? extra.name
        : '';
    rows.push(paneRow(id, name, [extra?.words ?? '', otherName], iconOf(id)));
  }
  for (const [id, name, words] of PANES) {
    if (BUILT_IN.has(id) && !seen.has(id)) {
      rows.push(paneRow(id, name, [words], iconOf(id)));
    }
  }
  return rows;
}
