// SPDX-License-Identifier: GPL-3.0-or-later
// System Settings' extensions as each version of macOS lays them out, written
// by hand into a temporary folder: which panes there are, what each is called
// and in which files its strings are. 15, 26 and 27 follow what the Settings
// probe found on GitHub's Mac images: binary `.loctable` files (written here
// as the JSON plutil turns them into), `.searchTerms` in each language's
// folder, General an extension only on 27, Control Center named Menu Bar from
// 26, a Screen Saver pane only on 15. 13 and 14 follow what the probe read
// from Apple's installers of them: no Spotlight pane, its options in Siri &
// Spotlight, which on 13 is in System Settings' own folder of panes rather
// than with the others; Transfer or Reset not opened by link, as it is
// reached from General; and several search-terms entries under one spot in
// Keyboard. Their strings are written here in the older form, the
// `NSExtension` declaration and a `.strings` file in each language's
// folder, which the reader still takes where a pane has no `.loctable`. No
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
export const SIRI = 'com.apple.Siri-Settings.extension';
export const SPOTLIGHT = 'com.apple.Spotlight-Settings.extension';
export const TRANSFER_RESET = 'com.apple.Transfer-Reset-Settings.extension';
export const KEYBOARD = 'com.apple.Keyboard-Settings.extension';

/** A build of each version, as the reader is told it. */
export const BUILDS: Record<MacVersion, string> = {
  '13': '22H730',
  '14': '23J631',
  '15': '24G325',
  '26': '25A1',
  '27': '26A434',
};

/** A search-terms entry: its title and its words. */
export interface FixtureTerm {
  title: string;
  index?: string;
}

/** A pane as a version has it. */
export interface FixturePane {
  bundle: string;
  id: string;
  name: string;
  /** Whether it may be opened by link: all but Home. */
  link?: boolean;
  /** Whether it is in System Settings' own folder of panes. */
  plugIn?: boolean;
  /** Its search terms, by spot: an entry, or several. */
  terms?: Record<string, FixtureTerm | FixtureTerm[]>;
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
  ['Profiles', 'com.apple.Profiles-Settings.extension', 'Device Management'],
  [
    'Accessibility',
    'com.apple.Accessibility-Settings.extension',
    'Accessibility',
  ],
  ['Appearance', APPEARANCE, 'Appearance'],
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

/** Transfer or Reset: a pane of its own, opened by link, from 15. */
const transferReset = (link: boolean): FixturePane => ({
  bundle: 'TransferResetExtension.appex',
  id: TRANSFER_RESET,
  name: 'Transfer or Reset',
  link,
});

/** Siri's pane, by the name each version gives it; on 13 in System
 *  Settings' own folder. */
const siri = (name: string, plugIn = false): FixturePane => ({
  bundle: 'SiriPreferenceExtension.appex',
  id: SIRI,
  name,
  plugIn,
});

const spotlight: FixturePane = {
  bundle: 'Spotlight.appex',
  id: SPOTLIGHT,
  name: 'Spotlight',
};

/** Keyboard, with two entries under one spot, as every version has; and
 *  from 14 the key repeat rate among its strings too. */
const keyboard = (repeatRate: boolean): FixturePane => ({
  bundle: 'KeyboardSettings.appex',
  id: KEYBOARD,
  name: 'Keyboard',
  terms: {
    Keyboard: [
      { title: 'Set up Bluetooth keyboard', index: 'Bluetooth, devices' },
      {
        title: 'Keyboard sensitivity',
        index: 'keys, delay, key repeat, repeat, rate',
      },
    ],
    Dictation: { title: 'Dictation', index: 'dictate, listen' },
  },
  ...(repeatRate && { strings: { RATE: 'Key repeat rate' } }),
});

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
    transferReset(false),
    siri('Siri & Spotlight', true),
    keyboard(false),
  ],
  '14': [
    ...COMMON,
    network,
    displays,
    menuBar('Control Center', false),
    airDrop('AirDrop & Handoff'),
    screenSaver,
    transferReset(false),
    siri('Siri & Spotlight'),
    keyboard(true),
  ],
  '15': [
    ...COMMON,
    transferReset(true),
    siri('Apple Intelligence & Siri'),
    spotlight,
    keyboard(true),
    network,
    displays,
    menuBar('Control Center', false),
    airDrop('AirDrop & Handoff'),
    screenSaver,
  ],
  '26': [
    ...COMMON,
    transferReset(true),
    siri('Apple Intelligence & Siri'),
    spotlight,
    keyboard(true),
    network,
    displays,
    menuBar('Menu Bar', true),
    airDrop('AirDrop & Continuity'),
    home,
    securityImprovements,
  ],
  '27': [
    ...COMMON,
    transferReset(true),
    siri('Apple Intelligence & Siri'),
    spotlight,
    keyboard(true),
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
  if (pane.terms) {
    write(
      path.join(
        resources,
        'en.lproj',
        `${pane.bundle.split('.')[0]}.searchTerms`,
      ),
      Object.fromEntries(
        Object.entries(pane.terms).map(([key, entries]) => [
          key,
          { localizableStrings: [entries].flat() },
        ]),
      ),
    );
  }
}

/** Every pane of `version`, under `root`, and those in System Settings'
 *  own folder under `plugIns` (`root` too where it isn't given). */
export function writeVersion(
  root: string,
  version: MacVersion,
  plugIns = root,
) {
  for (const pane of PANES[version]) {
    writePane(pane.plugIn ? plugIns : root, version, pane);
  }
}
