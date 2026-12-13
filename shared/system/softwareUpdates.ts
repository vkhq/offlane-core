// SPDX-License-Identifier: GPL-3.0-or-later
// Software Updates: what macOS has waiting to install, as
// `softwareupdate --list` prints it. It asks Apple's servers, so it is run
// only once its row is run, and it may take a while. Nothing is installed
// from here: System Settings does that. Pure: what was printed is passed
// in, so it is tested from fixed texts. No Electron, Node or React
// imports.
import type { GridCell } from '../launcher/views';
import { bytes } from './gauges';

/** The program, and how it is asked. */
export const SOFTWARE_UPDATE_FILE = '/usr/sbin/softwareupdate';
export const SOFTWARE_UPDATE_ARGS: readonly string[] = ['--list'];

/** How long it may take, as it asks Apple's servers, and the most it may
 *  print. */
export const SOFTWARE_UPDATE_LIMIT_MS = 120_000;
export const SOFTWARE_UPDATE_MAX_BYTES = 256 * 1024;

/** The System Settings pane updates are installed from. */
export const SOFTWARE_UPDATE_SETTING =
  'x-apple.systempreferences:com.apple.Software-Update-Settings.extension';

/** One update waiting. */
export interface SoftwareUpdate {
  /** Its label, which tells two of the same title apart. */
  label: string;
  title: string;
  version: string | null;
  /** Its size in bytes, where it is said. */
  size: number | null;
  /** Installing it restarts the Mac. */
  restarts: boolean;
  recommended: boolean;
}

/**
 * What `softwareupdate --list` printed to its output: for each update, a
 * line `* Label: <label>` and, under it, `Title: …, Version: …, Size:
 * 123456K, Recommended: YES, Action: restart,`. Its heading, and that it
 * found nothing, go only to its error output, so an output with no update
 * in it, from a check that ended well, is a Mac up to date.
 */
export function readSoftwareUpdates(text: string): SoftwareUpdate[] {
  const updates: SoftwareUpdate[] = [];
  const lines = text.split('\n');
  for (const [at, line] of lines.entries()) {
    const label = /^\s*\*\s*Label:\s*(.+?)\s*$/.exec(line)?.[1];
    if (!label) continue;
    const details = lines[at + 1] ?? '';
    const field = (name: string) =>
      new RegExp(`(?:^|,)\\s*${name}:\\s*([^,]*)`, 'i')
        .exec(details.trim())?.[1]
        .trim() ?? null;
    const size = /^(\d+)\s*K(?:iB)?$/i.exec(field('Size') ?? '')?.[1];
    updates.push({
      label,
      title: field('Title') || label,
      version: field('Version') || null,
      size: size === undefined ? null : Number(size) * 1024,
      restarts: /restart/i.test(field('Action') ?? ''),
      recommended: /^yes$/i.test(field('Recommended') ?? ''),
    });
  }
  return updates;
}

/** An update's cell: its name, then its version where the name doesn't say
 *  it, its size, and whether it restarts the Mac, a short column each; two
 *  of the same name are told apart by label. */
export function updateCell(
  update: SoftwareUpdate,
  id: string,
  all: readonly SoftwareUpdate[],
): GridCell {
  const twin = all.some((one) => one !== update && one.title === update.title);
  const { title, version } = update;
  return {
    id,
    title: twin ? `${title} (${update.label})` : title,
    glyph: update.title.slice(0, 1).toUpperCase() || '?',
    keys: [{ keys: ['↵'], action: 'open', label: 'Open Software Update' }],
    command: 'softwareupdate --list',
    bar: {
      share: 0,
      columns: [
        version && !title.includes(version) ? version : '',
        update.size === null ? '' : bytes(update.size),
        update.restarts ? 'Needs a restart' : '',
      ],
    },
  };
}
