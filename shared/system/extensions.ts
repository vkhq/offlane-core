// SPDX-License-Identifier: GPL-3.0-or-later
// Extensions: what has installed itself into macOS, from what
// `systemextensionsctl list` prints, with the app each came with where it
// is installed. It prints a count line, then for each kind a line starting
// "---", a heading line, and a line of tab-separated fields for each
// extension: enabled ("*" or empty), active ("*" or empty), team,
// "bundle.id (version)", name, "[state]". Read only. Pure: no Electron,
// Node or React, so the core and the unit tests load it.

/** The program, and what it is asked. */
export const EXTENSIONS_FILE = '/usr/bin/systemextensionsctl';
export const EXTENSIONS_ARGS: readonly string[] = ['list'];

/** How long it may take, and the most it may print. */
export const EXTENSIONS_LIMIT_MS = 10_000;
export const EXTENSIONS_MAX_BYTES = 1024 * 1024;

/** Where each is allowed or turned off. */
export const EXTENSIONS_SETTING =
  'x-apple.systempreferences:com.apple.LoginItems-Settings.extension';

/** One extension, as it was listed. */
export interface SystemExtension {
  /** The kind, as its "---" line named it. */
  kind: string;
  enabled: boolean;
  active: boolean;
  team: string;
  bundleId: string;
  version: string | null;
  name: string;
  /** Its state, without the brackets: "activated enabled". */
  state: string;
}

/** Reads the list. Lines that aren't an extension's are passed over. */
export function readExtensions(text: string): SystemExtension[] {
  const found: SystemExtension[] = [];
  let kind = '';
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith('---')) {
      // Newer macOS adds "(Go to 'System Settings > …')" after the kind.
      kind = line
        .replace(/^-+\s*/, '')
        .trim()
        .split(/\s/)[0];
      continue;
    }
    const fields = line.split('\t');
    if (fields.length < 6 || /^enabled\b/i.test(line.trim())) continue;
    const [enabled, active, team, bundle, name, ...rest] = fields;
    const named = /^(\S+)(?:\s+\((.*)\))?$/.exec(bundle.trim());
    if (!named) continue;
    found.push({
      kind,
      enabled: enabled.trim() === '*',
      active: active.trim() === '*',
      team: team.trim(),
      bundleId: named[1],
      version: named[2]?.trim() || null,
      name: name.trim() || named[1],
      state: rest
        .join(' ')
        .trim()
        .replace(/^\[|\]$/g, '')
        .trim(),
    });
  }
  return found;
}

/** A kind, as a section's title: "Network" for
 *  "com.apple.system_extension.network_extension". */
export function kindTitle(kind: string): string {
  const last = kind.split('.').at(-1) ?? kind;
  switch (last) {
    case 'network_extension':
      return 'Network';
    case 'driver_extension':
      return 'Drivers';
    case 'endpoint_security_extension':
      return 'Security';
    default: {
      const words = last
        .replace(/_extension$/, '')
        .split('_')
        .filter(Boolean);
      return words.length > 0
        ? words.map((word) => word[0].toUpperCase() + word.slice(1)).join(' ')
        : 'Other';
    }
  }
}

/** Its state, in plain words. */
export function stateText(one: SystemExtension): string {
  const state = one.state.toLowerCase();
  if (state.includes('waiting for user')) return 'Waiting for you to allow it';
  if (state.includes('uninstall')) return 'Removed when the Mac restarts';
  if (state.includes('terminated')) return 'Stopped';
  if (one.enabled && one.active) return 'On';
  if (one.enabled) return 'Allowed, not running';
  return 'Off';
}

/** An installed app, as the launcher knows it. */
export interface InstalledApp {
  name: string;
  bundleId: string;
}

/**
 * The app an extension came with: the installed app whose bundle id its
 * own begins with, the longest such. Null where none is installed.
 */
export function appOf(
  bundleId: string,
  apps: readonly InstalledApp[],
): InstalledApp | null {
  let best: InstalledApp | null = null;
  for (const app of apps) {
    if (!app.bundleId || !bundleId.startsWith(`${app.bundleId}.`)) continue;
    if (!best || app.bundleId.length > best.bundleId.length) best = app;
  }
  return best;
}
