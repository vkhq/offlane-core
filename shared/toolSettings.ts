// SPDX-License-Identifier: GPL-3.0-or-later
// The settings each tool was last run with, as the main window reads them
// to start a new page from, and the order a page's values come from. No
// Electron, Node or React imports, so main, the preload, the page and the
// unit tests load it.
import { rememberable } from './launcher/launch';
import {
  defaultValues,
  type Options,
  parseValues,
  type SettingValue,
} from './tools';

export const TOOL_SETTINGS_IPC = {
  /** page → main: what every tool was last run with, of what it keeps. */
  all: 'tool-settings:all',
} as const;

/** By tool id, then option key. */
export type RememberedSettings = Record<string, Record<string, SettingValue>>;

/** What the main window's preload exposes as `window.toolSettings`. */
export interface ToolSettingsApi {
  all(): Promise<RememberedSettings>;
}

/**
 * The values a tool's page starts with, by key, in this order: what its tab
 * holds (where a History session and a launcher's values are put, as the
 * tab opens), then what the tool was last run with, then the defaults. Only
 * what may be remembered is taken from the last run (never a password, a
 * file, a text, a time or a box drawn on a file), and only as the options
 * now take it.
 */
export function startingValues(
  options: Options,
  held: Readonly<Record<string, SettingValue>> | undefined,
  remembered: Readonly<Record<string, SettingValue>> | undefined,
): Record<string, SettingValue> {
  const defaults = defaultValues(options) as Record<string, SettingValue>;
  const values = { ...defaults };
  for (const key of Object.keys(options)) {
    if (!remembered || !Object.hasOwn(remembered, key)) continue;
    if (!rememberable(options, key)) continue;
    // One the options no longer offer is let go, for the default.
    const parsed = parseValues(options, {
      ...defaults,
      [key]: remembered[key],
    }) as Record<string, SettingValue>;
    if (parsed[key] === remembered[key]) values[key] = remembered[key];
  }
  for (const key of Object.keys(options)) {
    if (held && Object.hasOwn(held, key)) values[key] = held[key];
  }
  return values;
}

/** The settings Reset to Defaults puts back: those that may be
 *  remembered, the rest being the file's own. */
export const resettable = (options: Options) =>
  Object.keys(options).filter((key) => rememberable(options, key));

/** Whether any of those differs from its default. A language from the
 *  Mac that must be chosen has no default of its own (the page picks the
 *  person's), so it counts only where another does. */
export function differsFromDefaults(
  options: Options,
  values: Readonly<Record<string, SettingValue>>,
): boolean {
  const defaults = defaultValues(options) as Record<string, SettingValue>;
  return resettable(options).some((key) => {
    const setting = options[key];
    if (setting.kind === 'macChoice' && !setting.automatic) return false;
    return values[key] !== defaults[key];
  });
}

/** `values` with those put back to their defaults. */
export function resetValues(
  options: Options,
  values: Readonly<Record<string, SettingValue>>,
): Record<string, SettingValue> {
  const defaults = defaultValues(options) as Record<string, SettingValue>;
  const next = { ...values };
  for (const key of resettable(options)) next[key] = defaults[key];
  return next;
}
