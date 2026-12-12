// SPDX-License-Identifier: GPL-3.0-or-later
// Whether the image worker can turn to LibRaw for a RAW file macOS can't
// open. The worker can't look at the toolkits itself: main says, with each
// job, where offlane-raw is, or, where it isn't, what would bring it (the
// Media toolkit installed, or updated). Only on Macs it is built for; on
// others there is nothing to say and macOS's words stand alone.
//
// No Electron or sharp import.
import { RAW_UNREADABLE } from '../os-image';

/** LibRaw, as the worker may use it for a job. */
export type RawAccess =
  | { program: string }
  | { offer: 'install' | 'update' }
  | null;

/** What a person is told when macOS can't open a RAW file and LibRaw
 *  could, once the Media toolkit has it. */
export const RAW_INSTALL = `${RAW_UNREADABLE} The Media toolkit can: install it from Settings.`;
export const RAW_UPDATE = `${RAW_UNREADABLE} The Media toolkit can: update it in Settings.`;

/** The words for a RAW file macOS can't open, where LibRaw isn't there to
 *  try. */
export function unreadableWords(access: RawAccess): string {
  if (access && 'offer' in access) {
    return access.offer === 'install' ? RAW_INSTALL : RAW_UPDATE;
  }
  return RAW_UNREADABLE;
}

/** How main finds out, as compose.ts sets it once the toolkits are known;
 *  nothing until then. */
let find: () => RawAccess = () => null;

/** Tells the image pool how to find LibRaw for each job. */
export function setRawAccess(next: () => RawAccess): void {
  find = next;
}

/** LibRaw as it is now: looked up as each job starts, so installing or
 *  removing the Media toolkit applies at once. Never throws. */
export function currentRawAccess(): RawAccess {
  try {
    return find();
  } catch {
    return null;
  }
}
