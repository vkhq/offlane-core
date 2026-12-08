// SPDX-License-Identifier: GPL-3.0-or-later
// The argument lists the archive program macOS ships is run with: one to
// make an archive, one to list what is in one, and one to extract it. No
// Electron, Node or React import, so the unit tests read them as they are.
import type { CreateFormat } from './formats';

/** The archive program every Mac has. Nothing else is ever run for an
 *  archive: what it can't read, Offlane says it can't. */
export const ARCHIVER = '/usr/bin/bsdtar';

/** One thing to put in an archive: its name, and the folder it is in. */
export interface ArchiveItem {
  dir: string;
  name: string;
}

/**
 * Makes `output` from `items`, each at the top of the archive under its own
 * name. A name is given as "./name", so one starting with "-" is never read
 * as an option nor one starting with "@" as an archive to copy from, and
 * the "./" is taken off again as it is written. Finder's own files and the
 * Mac-only metadata beside each file are left out: they are clutter
 * anywhere else the archive is opened.
 *
 * A password is given on the command line, where another program of this
 * user could read it while the run lasts: the archive program takes it no
 * other way without a terminal.
 */
export function createArgs({
  output,
  format,
  items,
  passphrase = '',
  leaveOut = [],
}: {
  output: string;
  format: CreateFormat;
  items: readonly ArchiveItem[];
  passphrase?: string;
  /** Names, with `*` for any run of letters, never to go in: the folder
   *  the archive itself is being written in, if it is among the items. */
  leaveOut?: readonly string[];
}): string[] {
  return [
    '-c',
    '-f',
    output,
    ...format.flags,
    ...(passphrase && format.locks
      ? ['--options', 'zip:encryption=aes256', '--passphrase', passphrase]
      : []),
    '--no-mac-metadata',
    ...['.DS_Store', ...leaveOut].flatMap((name) => ['--exclude', name]),
    // Symlinks keep where they point, "./" and all.
    '-s',
    ',^\\./,,S',
    ...items.flatMap(({ dir, name }) => ['-C', dir, `./${name}`]),
  ];
}

/**
 * Lists the names in `archive`, one a line. A passphrase is always given,
 * and never an empty one, which the program refuses: without one it asks
 * on the terminal, again and again.
 */
export const listArgs = ({
  archive,
  passphrase,
}: {
  archive: string;
  passphrase: string;
}): string[] => ['-t', '-f', archive, '--passphrase', passphrase];

/**
 * Extracts `archive` into `folder`, naming each thing as it is written.
 * Nothing lets it write outside the folder: absolute names, ".." and
 * writing through a link are all refused unless asked for, and they never
 * are here.
 */
export const extractArgs = ({
  archive,
  folder,
  passphrase,
}: {
  archive: string;
  folder: string;
  passphrase: string;
}): string[] => [
  '-x',
  '-v',
  '-f',
  archive,
  '-C',
  folder,
  '--passphrase',
  passphrase,
];

/** Whether a line the program writes while extracting names one thing it
 *  has written, or tried to. */
export const namesEntry = (line: string): boolean => line.startsWith('x ');
