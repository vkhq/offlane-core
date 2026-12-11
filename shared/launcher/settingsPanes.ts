// macOS's System Settings panes, as data: each opens by its extension's id.
// The ids are macOS's own, from the extensions in
// /System/Library/ExtensionKit/Extensions. No Electron, Node or React
// imports, so main, the launcher page and the unit tests all load it.
import type { LauncherItem } from './types';

/** Extension id, name, and other words it is found by. Each word names
 *  something in that pane on the macOS this ships for, as System Settings'
 *  own search places it: the Firewall is in Network, and the screen saver
 *  has a pane of its own. */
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
  ['com.apple.Wallpaper-Settings.extension', 'Wallpaper', 'desktop background'],
  ['com.apple.ScreenSaver-Settings.extension', 'Screen Saver', ''],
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

const PREFIX = 'setting:';
const ids = new Set<string>(PANES.map(([id]) => PREFIX + id));

/** Whether an item id names a pane that is listed here. */
export const isSettingId = (itemId: string) => ids.has(itemId);

/** What opens a pane: System Settings' own link to it. */
export const settingUrl = (itemId: string) =>
  `x-apple.systempreferences:${itemId.slice(PREFIX.length)}`;

export const settingItems: LauncherItem[] = PANES.map(([id, name, words]) => ({
  id: PREFIX + id,
  source: 'setting',
  title: name,
  subtitle: 'System Settings',
  // Each word, and all of them, so that "dark mode" is found too.
  keywords: words ? [words, ...words.split(' ')] : undefined,
  actions: ['open', 'set-alias', 'set-hotkey', 'reset-ranking'],
}));
