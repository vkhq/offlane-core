// SPDX-License-Identifier: GPL-3.0-or-later
// Camera RAW files by their names: the endings cameras and phones save them
// with. A name is only ever a second sign: the image tools tell a RAW file
// by its bytes first (src/images/raw/detect.ts), and take the name into
// account only for the kinds that are plain TIFF files inside. Pages and
// the launcher, which see names before bytes, use this list to offer the
// image tools for these files, so it is the one list everywhere.
//
// Pure: no Electron, Node or React imports.

/** The endings of camera RAW files, in lower case, without the dot. */
export const RAW_EXTENSIONS = [
  '3fr',
  'arw',
  'cr2',
  'cr3',
  'crw',
  'dcr',
  'dng',
  'erf',
  'fff',
  'gpr',
  'iiq',
  'kdc',
  'mef',
  'mos',
  'mrw',
  'nef',
  'nrw',
  'orf',
  'pef',
  'raf',
  'rw2',
  'rwl',
  'sr2',
  'srf',
  'srw',
  'x3f',
] as const;

export type RawExtension = (typeof RAW_EXTENSIONS)[number];

/** A name's ending, in lower case and without the dot; empty if it has
 *  none. A name that is only a dot and an ending (".nef") has none. */
export function endingOf(name: string): string {
  const base = name.slice(name.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

/** A name's ending if it is a camera RAW file's, in any case, else null. */
export function rawExtensionOf(name: string): RawExtension | null {
  const ending = endingOf(name);
  return (RAW_EXTENSIONS as readonly string[]).includes(ending)
    ? (ending as RawExtension)
    : null;
}

/** Whether a file's name is a camera RAW file's. */
export const isRawName = (name: string) => rawExtensionOf(name) !== null;
