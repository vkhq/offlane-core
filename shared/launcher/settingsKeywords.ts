// SPDX-License-Identifier: GPL-3.0-or-later
// Other words System Settings' rows are found by, written by hand: the words
// people use for a pane or an option that its own name doesn't hold. Each
// names what it is for (a pane, or an option inside one by its spot) and,
// where that differs between versions of macOS, what stands in for it. On a
// given Mac a word goes to the first of these the Mac has, and to nothing if
// it has none, so it never points at something that isn't there. No
// Electron, Node or React imports, so main, the pages and the tests load it.

/** What a word may point at: a pane by its extension's id, or an option in
 *  it by the spot it opens at. */
export interface SettingTarget {
  pane: string;
  key?: string;
}

/** Words, and what they are for, best first. */
export interface SettingKeyword {
  words: string;
  targets: readonly SettingTarget[];
  /** The first major version of macOS that has what the words are for,
   *  where that isn't every version Offlane runs on. On an older one the
   *  words go nowhere, as there is nothing there for them to find. */
  since?: number;
}

/**
 * The major version of macOS a build is of ("22H730" is 13, "26A434" is
 * 27), from the number it starts with, which is the version of its kernel:
 * nine more than macOS's up to macOS 15, and one less from macOS 26, when
 * macOS took the year's number. Null for a build that isn't one.
 */
export function macosOfBuild(build: string): number | null {
  const found = /^(\d{2})[A-Z]/.exec(build);
  if (!found) return null;
  const kernel = Number(found[1]);
  if (kernel < 20) return null;
  return kernel <= 24 ? kernel - 9 : kernel + 1;
}

const ACCESSIBILITY = 'com.apple.Accessibility-Settings.extension';
const APPEARANCE = 'com.apple.Appearance-Settings.extension';
const GENERAL = 'com.apple.systempreferences.GeneralSettings';
const LOCK_SCREEN = 'com.apple.Lock-Screen-Settings.extension';
const NETWORK = 'com.apple.Network-Settings.extension';
const SCREEN_SAVER = 'com.apple.ScreenSaver-Settings.extension';
const SIRI = 'com.apple.Siri-Settings.extension';
const WALLPAPER = 'com.apple.Wallpaper-Settings.extension';

/** Words for one pane, on every version that has it. */
const pane = (id: string, words: string): SettingKeyword => ({
  words,
  targets: [{ pane: id }],
});

/** The words, in no particular order. */
export const SETTING_KEYWORDS: readonly SettingKeyword[] = [
  pane('com.apple.systempreferences.AppleIDSettings', 'icloud apple id'),
  pane('com.apple.Family-Settings.extension', 'sharing'),
  pane('com.apple.wifi-settings-extension', 'wifi wireless internet'),
  pane('com.apple.BluetoothSettings', 'headphones airpods'),
  pane(NETWORK, 'ethernet internet dns proxy'),
  // The firewall is set in Network on every version Offlane runs on.
  pane(NETWORK, 'firewall'),
  pane('com.apple.Battery-Settings.extension', 'energy power charging'),
  pane('com.apple.SystemProfiler.AboutExtension', 'mac version serial'),
  pane('com.apple.Software-Update-Settings.extension', 'macos upgrade'),
  pane('com.apple.settings.Storage', 'disk space'),
  pane('com.apple.AirDrop-Handoff-Settings.extension', 'handoff airplay'),
  pane('com.apple.LoginItems-Settings.extension', 'startup launch'),
  pane('com.apple.Localization-Settings.extension', 'locale'),
  pane('com.apple.Date-Time-Settings.extension', 'clock timezone'),
  pane('com.apple.Sharing-Settings.extension', 'file sharing remote login'),
  pane('com.apple.Startup-Disk-Settings.extension', 'boot'),
  pane('com.apple.Time-Machine-Settings.extension', 'backup'),
  // Transfer or Reset is a pane that opens by link from macOS 15; before,
  // it is only reached from General.
  {
    words: 'erase',
    targets: [
      { pane: 'com.apple.Transfer-Reset-Settings.extension' },
      { pane: GENERAL },
    ],
  },
  pane('com.apple.Profiles-Settings.extension', 'profiles mdm'),
  pane(ACCESSIBILITY, 'voiceover zoom'),
  pane(APPEARANCE, 'dark mode light accent'),
  pane('com.apple.ControlCenter-Settings.extension', 'control center'),
  // Apple Intelligence came with macOS 15, set in what was Siri's pane.
  { words: 'apple intelligence', targets: [{ pane: SIRI }], since: 15 },
  // Spotlight has a pane of its own from macOS 15; before, its options
  // are in Siri & Spotlight.
  {
    words: 'search indexing',
    targets: [
      { pane: 'com.apple.Spotlight-Settings.extension' },
      { pane: SIRI },
    ],
  },
  pane('com.apple.Desktop-Settings.extension', 'mission control stage manager'),
  pane(
    'com.apple.Displays-Settings.extension',
    'monitor resolution night shift',
  ),
  pane(WALLPAPER, 'desktop background'),
  // A pane of its own on older versions of macOS; later, set from
  // Wallpaper's Screen Saver… button, or failing that in Wallpaper or Lock
  // Screen.
  {
    words: 'screen saver',
    targets: [
      { pane: SCREEN_SAVER },
      { pane: WALLPAPER, key: 'ScreenSaver' },
      { pane: WALLPAPER },
      { pane: LOCK_SCREEN },
    ],
  },
  pane('com.apple.Notifications-Settings.extension', 'alerts'),
  pane(
    'com.apple.Sound-Settings.extension',
    'volume audio output input microphone',
  ),
  pane('com.apple.Focus-Settings.extension', 'do not disturb'),
  pane('com.apple.Screen-Time-Settings.extension', 'limits'),
  pane(LOCK_SCREEN, 'sleep password'),
  pane('com.apple.settings.PrivacySecurity.extension', 'permissions filevault'),
  pane('com.apple.Touch-ID-Settings.extension', 'fingerprint login'),
  pane('com.apple.Users-Groups-Settings.extension', 'accounts'),
  pane(
    'com.apple.Internet-Accounts-Settings.extension',
    'mail google exchange',
  ),
  pane('com.apple.WalletSettingsExtension', 'cards payment'),
  pane('com.apple.Keyboard-Settings.extension', 'shortcuts dictation input'),
  pane('com.apple.Mouse-Settings.extension', 'scroll pointer'),
  pane('com.apple.Trackpad-Settings.extension', 'gestures scroll'),
  pane('com.apple.Print-Scan-Settings.extension', 'printing'),
];

/** An option as the words are given to it: its id, and where it is. */
export interface OptionPlace {
  id: string;
  paneId: string;
  anchor?: string;
}

/** Whether a word is for something this major version of macOS has, by its
 *  `since`. Where the version isn't known, it is taken to have it. */
export const isOnMacos = (keyword: SettingKeyword, macos: number | null) =>
  keyword.since === undefined || macos === null || macos >= keyword.since;

/**
 * The row each word goes to on this Mac, by its id, with the words it gets:
 * the first target the Mac has. A pane target needs the pane among `panes`;
 * an option target needs an option of that pane opened at that spot. A
 * word with no target here goes nowhere, as does one for something that
 * came after `macos`, this Mac's major version, where it is known.
 */
export function settingWords(
  panes: ReadonlySet<string>,
  options: readonly OptionPlace[] = [],
  keywords: readonly SettingKeyword[] = SETTING_KEYWORDS,
  macos: number | null = null,
): Map<string, string[]> {
  const spots = new Map<string, string>();
  for (const option of options) {
    if (option.anchor === undefined) continue;
    const place = `${option.paneId}?${option.anchor}`;
    if (!spots.has(place)) spots.set(place, option.id);
  }
  const words = new Map<string, string[]>();
  for (const keyword of keywords) {
    if (!keyword.words.trim() || !isOnMacos(keyword, macos)) continue;
    for (const target of keyword.targets) {
      const id =
        target.key === undefined
          ? panes.has(target.pane)
            ? `setting:${target.pane}`
            : undefined
          : spots.get(`${target.pane}?${target.key}`);
      if (id === undefined) continue;
      words.set(id, [...(words.get(id) ?? []), keyword.words]);
      break;
    }
  }
  return words;
}
