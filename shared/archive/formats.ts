// SPDX-License-Identifier: GPL-3.0-or-later
// The archives Offlane makes and reads, by name. All of them go through the
// archive program macOS ships, so nothing is bundled for them. No Electron,
// Node or React import: the app's pages read this too.

/** One kind of archive Create Archive makes. */
export interface CreateFormat {
  /** As its option names it. */
  label: string;
  /** What the archive's name ends with, without the dot. */
  ext: string;
  /** What tells the archive program to write it. */
  flags: readonly string[];
  /** Whether it can be locked with a password. */
  locks: boolean;
}

/** What Create Archive offers, the first as it starts. The tar kinds are
 *  written as pax, which keeps long names and exact times. */
export const CREATE_FORMATS: readonly CreateFormat[] = [
  { label: 'ZIP', ext: 'zip', flags: ['--format', 'zip'], locks: true },
  { label: '7z', ext: '7z', flags: ['--format', '7zip'], locks: false },
  {
    label: 'TAR.GZ',
    ext: 'tar.gz',
    flags: ['--format', 'pax', '--gzip'],
    locks: false,
  },
  {
    label: 'TAR.XZ',
    ext: 'tar.xz',
    flags: ['--format', 'pax', '--xz'],
    locks: false,
  },
  {
    label: 'TAR.ZST',
    ext: 'tar.zst',
    flags: ['--format', 'pax', '--zstd'],
    locks: false,
  },
];

/** The formats as an option lists them. */
export const CREATE_LABELS: string[] = CREATE_FORMATS.map(({ label }) => label);

/** The formats that can be locked with a password, as an option names them. */
export const LOCKING_LABELS: string[] = CREATE_FORMATS.filter(
  ({ locks }) => locks,
).map(({ label }) => label);

/** The format an option's value names; the first for anything else. */
export const createFormat = (label: unknown): CreateFormat =>
  CREATE_FORMATS.find((format) => format.label === label) ?? CREATE_FORMATS[0];

/** What an archive Extract Archive reads may end with, the longest first,
 *  so "tar.gz" is found before "gz" could be. */
export const ARCHIVE_ENDINGS: readonly string[] = [
  'tar.gz',
  'tar.bz2',
  'tar.xz',
  'tar.zst',
  'tar.lz4',
  'cpio',
  'tbz2',
  'tzst',
  'zip',
  'rar',
  'tar',
  'tgz',
  'tbz',
  'txz',
  'iso',
  'xar',
  '7z',
];

/** The ending of `name` that says it is an archive, or null. */
function endingOf(name: string): string | null {
  const lower = name.toLowerCase();
  return ARCHIVE_ENDINGS.find((ending) => lower.endsWith(`.${ending}`)) ?? null;
}

/** Whether a file is an archive Offlane reads, by its name. */
export const isArchiveName = (name: string): boolean => endingOf(name) !== null;

/** What a folder or archive is called when its own name can't be used. */
export const FALLBACK_NAME = 'Archive';

/** A name without what would hide it or make it a folder part. */
const usable = (name: string) =>
  name.replace(/[/\0]/g, '').replace(/^[.\s]+/u, '');

/**
 * The folder an archive is extracted into, from the archive's name: the
 * name without its ending ("Photos.tar.gz" gives "Photos"), or without its
 * last extension when it has none of those known. Never empty, hidden or a
 * folder part.
 */
export function archiveStem(name: string): string {
  const ending = endingOf(name);
  const cut = ending
    ? name.slice(0, -ending.length - 1)
    : name.replace(/\.[^.]*$/, '');
  return usable(cut) || FALLBACK_NAME;
}

/**
 * What an archive of these things is called unless the person names it:
 * after the one thing it holds (a file without its extension, a folder by
 * its whole name), or "Archive" for several.
 */
export function archiveName(
  items: readonly { name: string; folder: boolean }[],
): string {
  if (items.length !== 1) return FALLBACK_NAME;
  const [{ name, folder }] = items;
  const cut = folder ? name : name.replace(/(?!^)\.[^.]*$/, '');
  return usable(cut) || FALLBACK_NAME;
}
