// macOS's System Settings panes: which there are is read from the Mac (see
// settingsOptions.ts), and this table only adds to them, by extension id.
// Each pane opens by its extension's id, from the extensions in
// /System/Library/ExtensionKit/Extensions. The table is also what is listed
// when the Mac's panes can't be read at all, so the launcher never loses its
// Settings rows. No Electron, Node or React imports, so main, the launcher
// page and the unit tests all load it.
import { type OptionPlace, settingWords } from './settingsKeywords';
import type { LauncherItem } from './types';

/** Extension id and name. A pane listed here that the Mac lacks isn't
 *  listed, and one the Mac has that isn't here is listed under its own
 *  name. The words each is found by are in settingsKeywords.ts. */
const PANES: readonly (readonly [id: string, name: string])[] = [
  ['com.apple.systempreferences.AppleIDSettings', 'Apple Account'],
  ['com.apple.Family-Settings.extension', 'Family'],
  ['com.apple.wifi-settings-extension', 'Wi-Fi'],
  ['com.apple.BluetoothSettings', 'Bluetooth'],
  ['com.apple.Network-Settings.extension', 'Network'],
  ['com.apple.NetworkExtensionSettingsUI.NESettingsUIExtension', 'VPN'],
  ['com.apple.Battery-Settings.extension', 'Battery'],
  ['com.apple.systempreferences.GeneralSettings', 'General'],
  ['com.apple.SystemProfiler.AboutExtension', 'About'],
  ['com.apple.Software-Update-Settings.extension', 'Software Update'],
  ['com.apple.settings.Storage', 'Storage'],
  ['com.apple.AirDrop-Handoff-Settings.extension', 'AirDrop & Continuity'],
  ['com.apple.LoginItems-Settings.extension', 'Login Items & Extensions'],
  ['com.apple.Localization-Settings.extension', 'Language & Region'],
  ['com.apple.Date-Time-Settings.extension', 'Date & Time'],
  ['com.apple.Sharing-Settings.extension', 'Sharing'],
  ['com.apple.Startup-Disk-Settings.extension', 'Startup Disk'],
  ['com.apple.Time-Machine-Settings.extension', 'Time Machine'],
  ['com.apple.Transfer-Reset-Settings.extension', 'Transfer or Reset'],
  ['com.apple.Profiles-Settings.extension', 'Device Management'],
  ['com.apple.Accessibility-Settings.extension', 'Accessibility'],
  ['com.apple.Appearance-Settings.extension', 'Appearance'],
  ['com.apple.ControlCenter-Settings.extension', 'Menu Bar'],
  ['com.apple.Siri-Settings.extension', 'Siri'],
  ['com.apple.Spotlight-Settings.extension', 'Spotlight'],
  ['com.apple.Desktop-Settings.extension', 'Desktop & Dock'],
  ['com.apple.Displays-Settings.extension', 'Displays'],
  ['com.apple.Wallpaper-Settings.extension', 'Wallpaper'],
  ['com.apple.Notifications-Settings.extension', 'Notifications'],
  ['com.apple.Sound-Settings.extension', 'Sound'],
  ['com.apple.Focus-Settings.extension', 'Focus'],
  ['com.apple.Screen-Time-Settings.extension', 'Screen Time'],
  ['com.apple.Lock-Screen-Settings.extension', 'Lock Screen'],
  ['com.apple.settings.PrivacySecurity.extension', 'Privacy & Security'],
  ['com.apple.Touch-ID-Settings.extension', 'Touch ID & Password'],
  ['com.apple.Users-Groups-Settings.extension', 'Users & Groups'],
  ['com.apple.Internet-Accounts-Settings.extension', 'Internet Accounts'],
  ['com.apple.Game-Center-Settings.extension', 'Game Center'],
  ['com.apple.WalletSettingsExtension', 'Wallet & Apple Pay'],
  ['com.apple.Keyboard-Settings.extension', 'Keyboard'],
  ['com.apple.Mouse-Settings.extension', 'Mouse'],
  ['com.apple.Trackpad-Settings.extension', 'Trackpad'],
  ['com.apple.Print-Scan-Settings.extension', 'Printers & Scanners'],
];

/** Panes that are part of System Settings itself on some versions of
 *  macOS rather than an extension of their own, as General is before macOS
 *  27: listed whatever the Mac's extensions say. */
const BUILT_IN = new Set(['com.apple.systempreferences.GeneralSettings']);

const PREFIX = 'setting:';
const ids = new Set<string>(PANES.map(([id]) => PREFIX + id));
const names = new Map(PANES.map(([id, name]) => [id, name] as const));

/** Whether an item id names a pane that is listed in the table here. */
export const isSettingId = (itemId: string) => ids.has(itemId);

/** Whether an item id names a pane rather than an option inside one: a pane's
 *  is its extension's id alone, and an option's adds its spot after `?` or
 *  `/`. Whether the pane is on this Mac is the provider's to say. */
export const isPaneId = (itemId: string) => /^setting:[\w.-]+$/.test(itemId);

/** Whether an item id is written as a System Settings row's: a pane's, or
 *  an option's with its spot after `?` or its title after `/`. Whether it
 *  is still on this Mac is the provider's to say. */
export const isSettingRowId = (itemId: string) =>
  /^setting:[\w.-]+(?:[?/][\w.-]+)?$/.test(itemId);

/**
 * A name for a System Settings row that is no longer on this Mac, made from
 * its id alone, as nothing else of it is kept: the table's name for a pane,
 * else the words of its extension's id; an option's title from its id
 * ("show-menu-bar-background" is "Show menu bar background"), or the words
 * of its spot ("nightShiftSection" is "Night shift section"). Null for an id
 * that isn't a row's.
 */
export function settingTitleFromId(itemId: string): string | null {
  if (!isSettingRowId(itemId)) return null;
  const [, pane = '', mark, rest = ''] =
    /^setting:([^?/]+)(?:([?/])(.*))?$/.exec(itemId) ?? [];
  const sentence = (words: string) => {
    const text = words.trim().replace(/\s+/g, ' ').toLowerCase();
    return text ? text.charAt(0).toUpperCase() + text.slice(1) : null;
  };
  if (mark === '/') return sentence(rest.replace(/[-_.]+/g, ' '));
  if (mark === '?') {
    return sentence(
      rest.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[-_.]+/g, ' '),
    );
  }
  const known = names.get(pane);
  if (known) return known;
  const words = pane
    .replace(/^com\.apple\./, '')
    .replace(/\.extension$/i, '')
    .replace(/-?Settings?\b/g, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[-_.]+/g, ' ')
    .trim();
  return words || null;
}

/** What opens a pane: System Settings' own link to it. */
export const settingUrl = (itemId: string) =>
  `x-apple.systempreferences:${itemId.slice(PREFIX.length)}`;

/** The table's name for a pane, if the table has it. */
export const tableName = (paneId: string) => names.get(paneId);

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
  actions: [
    'open',
    'set-alias',
    'set-hotkey',
    'pin',
    'unpin',
    'hide-item',
    'reset-ranking',
  ],
});

/** The words each pane of the table gets where only the table is known. */
const tableWords = settingWords(new Set(names.keys()));

/** The table's panes as rows: what is listed when the Mac's panes can't be
 *  read, and what a launcher page lists until it is told the Mac's. */
export const settingItems: LauncherItem[] = PANES.map(([id, name]) =>
  paneRow(id, name, tableWords.get(PREFIX + id) ?? []),
);

/** The panes the Mac has, from those found: with those the table marks as
 *  built in, or the table's own where none was found. */
export function panesHere(found: readonly PaneName[]): Set<string> {
  if (found.length === 0) return new Set(names.keys());
  return new Set([...found.map(({ id }) => id), ...BUILT_IN]);
}

/**
 * The rows of the panes this Mac has (`found`, as read from its extensions),
 * each under the Mac's own name, with the words settingWords gives it among
 * the panes and `options` the Mac has, and the table's name as a word where
 * the Mac names it otherwise ("Menu Bar" finds Control Center on a Mac that
 * calls it that). Panes the table marks as built in are added where the Mac
 * has no extension for them. Where nothing was found, as when the Mac's
 * panes couldn't be read, the table's rows. `iconOf` gives a pane's icon,
 * if it has one, and `macos` is the Mac's major version, where known.
 */
export function paneItems(
  found: readonly PaneName[],
  iconOf: (paneId: string) => LauncherItem['icon'] = () => undefined,
  options: readonly OptionPlace[] = [],
  macos: number | null = null,
): LauncherItem[] {
  if (found.length === 0) return settingItems;
  const words = settingWords(panesHere(found), options, undefined, macos);
  const rows: LauncherItem[] = [];
  const seen = new Set<string>();
  const add = (id: string, name: string) => {
    seen.add(id);
    const known = names.get(id);
    const otherName =
      known && known.toLowerCase() !== name.toLowerCase() ? known : '';
    rows.push(
      paneRow(
        id,
        name,
        [...(words.get(PREFIX + id) ?? []), otherName],
        iconOf(id),
      ),
    );
  };
  for (const { id, name } of found) {
    if (!seen.has(id)) add(id, name);
  }
  for (const [id, name] of PANES) {
    if (BUILT_IN.has(id) && !seen.has(id)) add(id, name);
  }
  return rows;
}
