// SPDX-License-Identifier: GPL-3.0-or-later
// System Settings' extensions as each version of macOS lays them out, written
// by hand into a temporary folder: which panes there are, what each is called
// and in which files its strings are. 15, 26 and 27 follow what the Settings
// probe found on GitHub's Mac images: binary `.loctable` files (written here
// as the JSON plutil turns them into), `.searchTerms` in each language's
// folder, General an extension only on 27, Control Center named Menu Bar from
// 26, a Screen Saver pane only on 15. No image of 13 or 14 could be probed,
// so theirs are what those versions are expected to have: the older
// `NSExtension` form and a `.strings` file in each language's folder. No
// Apple file is copied here; every string is written for the tests.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { SETTINGS_EXTENSION_POINT } from '../../../shared/launcher/settingsOptions';

export const VERSIONS = ['13', '14', '15', '26', '27'] as const;
export type MacVersion = (typeof VERSIONS)[number];

export const GENERAL = 'com.apple.systempreferences.GeneralSettings';
export const MENU_BAR = 'com.apple.ControlCenter-Settings.extension';
export const DISPLAYS = 'com.apple.Displays-Settings.extension';
export const NETWORK = 'com.apple.Network-Settings.extension';
export const WALLPAPER = 'com.apple.Wallpaper-Settings.extension';
export const LOCK_SCREEN = 'com.apple.Lock-Screen-Settings.extension';
export const SCREEN_SAVER = 'com.apple.ScreenSaver-Settings.extension';
export const AIRDROP = 'com.apple.AirDrop-Handoff-Settings.extension';
export const APPEARANCE = 'com.apple.Appearance-Settings.extension';
export const DESKTOP = 'com.apple.Desktop-Settings.extension';
export const GAME_CONTROLLERS = 'com.apple.Game-Controller-Settings.extension';
export const HOME = 'com.apple.Home-Settings.extension';
export const SECURITY_IMPROVEMENTS =
  'com.apple.BackgroundSecurityImprovements-Settings.extension';

/** A pane as a version has it. */
export interface FixturePane {
  bundle: string;
  id: string;
  name: string;
  /** Whether it may be opened by link: all but Home. */
  link?: boolean;
  /** Its search terms, by spot: a title and its words. */
  terms?: Record<string, { title: string; index?: string }>;
  /** Its strings, by key, in English. */
  strings?: Record<string, string>;
}

/** The panes every version has, as the hand-written table names them. */
const COMMON: FixturePane[] = [
  ['AppleID', 'com.apple.systempreferences.AppleIDSettings', 'Apple Account'],
  ['Family', 'com.apple.Family-Settings.extension', 'Family'],
  ['WiFi', 'com.apple.wifi-settings-extension', 'Wi-Fi'],
  ['Bluetooth', 'com.apple.BluetoothSettings', 'Bluetooth'],
  ['VPN', 'com.apple.NetworkExtensionSettingsUI.NESettingsUIExtension', 'VPN'],
  ['Battery', 'com.apple.Battery-Settings.extension', 'Battery'],
  ['About', 'com.apple.SystemProfiler.AboutExtension', 'About'],
  [
    'SoftwareUpdate',
    'com.apple.Software-Update-Settings.extension',
    'Software Update',
  ],
  ['Storage', 'com.apple.settings.Storage', 'Storage'],
  [
    'LoginItems',
    'com.apple.LoginItems-Settings.extension',
    'Login Items & Extensions',
  ],
  [
    'Localization',
    'com.apple.Localization-Settings.extension',
    'Language & Region',
  ],
  ['DateTime', 'com.apple.Date-Time-Settings.extension', 'Date & Time'],
  ['Sharing', 'com.apple.Sharing-Settings.extension', 'Sharing'],
  ['StartupDisk', 'com.apple.Startup-Disk-Settings.extension', 'Startup Disk'],
  ['TimeMachine', 'com.apple.Time-Machine-Settings.extension', 'Time Machine'],
  [
    'TransferReset',
    'com.apple.Transfer-Reset-Settings.extension',
    'Transfer or Reset',
  ],
  ['Profiles', 'com.apple.Profiles-Settings.extension', 'Device Management'],
  [
    'Accessibility',
    'com.apple.Accessibility-Settings.extension',
    'Accessibility',
  ],
  ['Appearance', APPEARANCE, 'Appearance'],
  ['Siri', 'com.apple.Siri-Settings.extension', 'Siri'],
  ['Spotlight', 'com.apple.Spotlight-Settings.extension', 'Spotlight'],
  ['Desktop', DESKTOP, 'Desktop & Dock'],
  ['Wallpaper', WALLPAPER, 'Wallpaper'],
  [
    'Notifications',
    'com.apple.Notifications-Settings.extension',
    'Notifications',
  ],
  ['Sound', 'com.apple.Sound-Settings.extension', 'Sound'],
  ['Focus', 'com.apple.Focus-Settings.extension', 'Focus'],
  ['ScreenTime', 'com.apple.Screen-Time-Settings.extension', 'Screen Time'],
  ['LockScreen', LOCK_SCREEN, 'Lock Screen'],
  [
    'PrivacySecurity',
    'com.apple.settings.PrivacySecurity.extension',
    'Privacy & Security',
  ],
  ['TouchID', 'com.apple.Touch-ID-Settings.extension', 'Touch ID & Password'],
  ['Users', 'com.apple.Users-Groups-Settings.extension', 'Users & Groups'],
  [
    'InternetAccounts',
    'com.apple.Internet-Accounts-Settings.extension',
    'Internet Accounts',
  ],
  ['GameCenter', 'com.apple.Game-Center-Settings.extension', 'Game Center'],
  ['Wallet', 'com.apple.WalletSettingsExtension', 'Wallet & Apple Pay'],
  ['Keyboard', 'com.apple.Keyboard-Settings.extension', 'Keyboard'],
  ['Mouse', 'com.apple.Mouse-Settings.extension', 'Mouse'],
  ['Trackpad', 'com.apple.Trackpad-Settings.extension', 'Trackpad'],
  [
    'PrintScan',
    'com.apple.Print-Scan-Settings.extension',
    'Printers & Scanners',
  ],
  // One the hand-written table doesn't know, on every version.
  ['GameControllers', GAME_CONTROLLERS, 'Game Controllers'],
].map(([bundle, id, name]) => ({ bundle: `${bundle}.appex`, id, name }));

const network: FixturePane = {
  bundle: 'Network.appex',
  id: NETWORK,
  name: 'Network',
  terms: { Firewall: { title: 'Firewall', index: 'block, incoming' } },
};

const displays: FixturePane = {
  bundle: 'Displays.appex',
  id: DISPLAYS,
  name: 'Displays',
  terms: { nightShiftSection: { title: 'Night Shift', index: 'blue light' } },
};

const menuBar = (name: string, background: boolean): FixturePane => ({
  bundle: 'ControlCenterSettings.appex',
  id: MENU_BAR,
  name,
  strings: {
    CLOCK: 'Clock Options',
    ...(background && {
      BG: 'Show menu bar background',
      BG_AX: 'Change show menu bar background',
    }),
  },
});

const general: FixturePane = {
  bundle: 'GeneralSettings.appex',
  id: GENERAL,
  name: 'General',
};

const screenSaver: FixturePane = {
  bundle: 'ScreenSaver.appex',
  id: SCREEN_SAVER,
  name: 'Screen Saver',
};

const home: FixturePane = {
  bundle: 'Home.appex',
  id: HOME,
  name: 'Home',
  link: false,
};

const securityImprovements: FixturePane = {
  bundle: 'BackgroundSecurityImprovements.appex',
  id: SECURITY_IMPROVEMENTS,
  name: 'Background Security Improvements',
};

const airDrop = (name: string): FixturePane => ({
  bundle: 'AirDropHandoff.appex',
  id: AIRDROP,
  name,
});

/** Each version's panes. */
export const PANES: Record<MacVersion, FixturePane[]> = {
  '13': [
    ...COMMON,
    network,
    displays,
    menuBar('Control Center', false),
    airDrop('AirDrop & Handoff'),
    screenSaver,
  ],
  '14': [
    ...COMMON,
    network,
    displays,
    menuBar('Control Center', false),
    airDrop('AirDrop & Handoff'),
    screenSaver,
  ],
  '15': [
    ...COMMON,
    network,
    displays,
    menuBar('Control Center', false),
    airDrop('AirDrop & Handoff'),
    screenSaver,
  ],
  '26': [
    ...COMMON,
    network,
    displays,
    menuBar('Menu Bar', true),
    airDrop('AirDrop & Continuity'),
    home,
    securityImprovements,
  ],
  '27': [
    ...COMMON,
    network,
    displays,
    menuBar('Menu Bar', true),
    airDrop('AirDrop & Continuity'),
    general,
    home,
    securityImprovements,
  ],
};

/** Whether a version keeps its strings in `.strings` files and declares its
 *  panes in the older form. */
export const isOlder = (version: MacVersion) =>
  version === '13' || version === '14';

const write = (file: string, value: unknown) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
};

/** One pane's extension, under `root`, as `version` lays it out. */
export function writePane(
  root: string,
  version: MacVersion,
  pane: FixturePane,
) {
  const contents = path.join(root, pane.bundle, 'Contents');
  const resources = path.join(contents, 'Resources');
  const settings = {
    ...(pane.link !== false && {
      allowsXAppleSystemPreferencesURLScheme: true,
    }),
  };
  write(
    path.join(contents, 'Info.plist'),
    isOlder(version)
      ? {
          CFBundleIdentifier: pane.id,
          NSExtension: {
            NSExtensionPointIdentifier: SETTINGS_EXTENSION_POINT,
            NSExtensionAttributes: { SettingsExtensionAttributes: settings },
          },
        }
      : {
          CFBundleIdentifier: pane.id,
          EXAppExtensionAttributes: {
            EXExtensionPointIdentifier: SETTINGS_EXTENSION_POINT,
            SettingsExtensionAttributes: settings,
          },
        },
  );
  const strings = pane.strings ?? {};
  if (isOlder(version)) {
    write(path.join(resources, 'en.lproj', 'InfoPlist.strings'), {
      CFBundleDisplayName: pane.name,
    });
    write(path.join(resources, 'en.lproj', 'Localizable.strings'), strings);
  } else {
    write(path.join(resources, 'InfoPlist.loctable'), {
      en: { CFBundleDisplayName: pane.name },
    });
    write(path.join(resources, 'Localizable.loctable'), { en: strings });
  }
  for (const [key, { title, index }] of Object.entries(pane.terms ?? {})) {
    write(
      path.join(
        resources,
        'en.lproj',
        `${pane.bundle.split('.')[0]}.searchTerms`,
      ),
      { [key]: { localizableStrings: [{ title, index }] } },
    );
  }
}

/** Every pane of `version`, under `root`. */
export function writeVersion(root: string, version: MacVersion) {
  for (const pane of PANES[version]) writePane(root, version, pane);
}
