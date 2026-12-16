// SPDX-License-Identifier: GPL-3.0-or-later
// Which part of the Offlane folder saves each setting that goes with it. A
// setting is saved by one part only: were it saved by two, each would take
// the other's older value back in turn, and a change made on one Mac could
// be undone by a file that was never meant to hold it. A few settings are
// saved in an item kind's own files, as one thing each; the settings part
// leaves those out, and saves the rest of what goes with the folder (see
// ./register.ts). No Electron, Node or React imports.
import type { Choice } from './launcherItems';
import { APP_SETTINGS, LAUNCHER_FIELDS, LAUNCHER_SETTINGS } from './register';

/** A setting by where it is kept: the app's settings, the launcher's, or
 *  a field of the launcher's own file and the part of it meant. */
export type SettingName = `app.${string}` | `launcher.${string}`;

/** The settings each choice's file holds, so no other part saves them.
 *  Translate's pairs and Character Finder's characters are not settings,
 *  and are in no other part. */
export const CHOICE_SETTINGS: Readonly<Record<Choice, readonly SettingName[]>> =
  {
    translate: [],
    characters: [],
    'dictation-words': ['launcher.speakToTypeVocabulary'],
    'scheme-in-use': ['launcher.schemes.chosen', 'launcher.schemes.appearance'],
  };

/** The settings saved by an item kind's files, by kind. */
export const SAVED_BY_KINDS: Readonly<Record<string, readonly SettingName[]>> =
  {
    choice: Object.values(CHOICE_SETTINGS).flat(),
  };

/** Every setting that goes with the folder: what the register says moves
 *  or is this Mac's own, and the colour scheme in use. */
export function folderSettings(): SettingName[] {
  const names: SettingName[] = [];
  for (const [name, placed] of Object.entries(APP_SETTINGS)) {
    if (placed.belongs !== 'never') names.push(`app.${name}`);
  }
  for (const [name, placed] of Object.entries(LAUNCHER_SETTINGS)) {
    if (placed.belongs !== 'never') names.push(`launcher.${name}`);
  }
  if (LAUNCHER_FIELDS.schemes.belongs !== 'never') {
    names.push('launcher.schemes.chosen', 'launcher.schemes.appearance');
  }
  return names;
}

/** What the settings part saves: every setting that goes with the folder
 *  that no item kind saves. */
export function settingsPartNames(): SettingName[] {
  const elsewhere = new Set(Object.values(SAVED_BY_KINDS).flat());
  return folderSettings().filter((name) => !elsewhere.has(name));
}

/** Each setting's parts, by name: the settings part and every kind. One
 *  saved by more than one is a mistake the tests look for. */
export function partsSaving(): Map<SettingName, string[]> {
  const parts = new Map<SettingName, string[]>();
  const add = (part: string, names: readonly SettingName[]) => {
    for (const name of names)
      parts.set(name, [...(parts.get(name) ?? []), part]);
  };
  add('settings', settingsPartNames());
  for (const [kind, names] of Object.entries(SAVED_BY_KINDS)) add(kind, names);
  return parts;
}
