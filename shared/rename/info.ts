// What main tells Batch Rename's list of the files it was given, and how the
// list turns that into the files its rows are worked out from. Main names
// each file's folder by a key that can't be turned back into its path, and
// gives the names already in each folder so the list can say which new
// names are taken. No React, Node or Electron here.

import type { RenameFile } from './modes';

/** One file or folder as main found it. */
export interface RenameFileInfo {
  /** Its name on disk now, which may differ from the name it was added
   *  with in how its letters are composed. */
  name: string;
  /** The folder it is in, as a key that is the same for the same folder
   *  while the app runs. */
  folder: string;
  isFolder: boolean;
  /** Milliseconds since 1970, or null where the disk has none. */
  created: number | null;
  modified: number | null;
  /** When the photo was taken, by the camera's own clock, as milliseconds
   *  since 1970 read as if that clock were UTC (see `RenameFile.taken`);
   *  null if it says none. Absent from an older core. */
  taken?: number | null;
  /** The camera that took it ("Canon EOS R5"), or null. */
  camera?: string | null;
  /** The lens it was taken with, or null. */
  lens?: string | null;
  /** A camera RAW file whose date only the camera RAW reader, not
   *  installed, could read: its row says the Media toolkit would. */
  rawUnread?: boolean;
  /** Changes when the file is changed or another put in its place: which
   *  file it is, its size and when it was last changed, as opaque text. */
  stamp: string;
}

export interface RenameInfo {
  /** In the order asked; null for one that is no longer there. */
  files: (RenameFileInfo | null)[];
  /** The names in each folder, by key. A folder holding more than main
   *  will list is left out, and new names aren't checked against it here
   *  (renaming still never overwrites). */
  folders: Record<string, string[]>;
}

/** The most names main lists for one folder. */
export const MAX_FOLDER_NAMES = 100_000;

/** A file the list was given: its own lasting id and the name it was added
 *  with, for rows main hasn't answered for yet. */
export interface ListedFile {
  id: string;
  name: string;
}

/** What the list knows from main's answers so far: each file by its id
 *  (null for one no longer there), and the names in each folder. */
export interface KnownFiles {
  files: ReadonlyMap<string, RenameFileInfo | null>;
  folders: ReadonlyMap<string, readonly string[]>;
}

export const nothingKnown: KnownFiles = {
  files: new Map(),
  folders: new Map(),
};

/** `known` with an answer for the files `ids` (in the order they were
 *  asked for) added: newer news of a file or a folder replaces older. */
export function addAnswer(
  known: KnownFiles,
  ids: readonly string[],
  answer: RenameInfo,
): KnownFiles {
  const files = new Map(known.files);
  ids.forEach((id, index) => files.set(id, answer.files[index] ?? null));
  const folders = new Map(known.folders);
  for (const [key, names] of Object.entries(answer.folders))
    folders.set(key, names);
  return { files, folders };
}

/** A folder key no answer from main uses, one for each file. */
const unknownFolder = (id: string) => `unknown:${id}`;

/**
 * The files to work names out for, in the order given, from what main has
 * said. `seen` holds each file's stamp from when main first answered for
 * it: one whose stamp has changed since, or that is no longer there, is
 * gone. Stamps not seen before are added to `seen`, so the first answer for
 * a file is what it is held to.
 */
export function renameFiles(
  listed: readonly ListedFile[],
  known: KnownFiles,
  seen: Map<string, string>,
): RenameFile[] {
  return listed.map((file) => {
    const found = known.files.get(file.id);
    if (found === undefined) {
      // Not known yet: shown with its name, in a folder of its own, so it
      // isn't checked against other names until main says where it is.
      return { id: file.id, folder: unknownFolder(file.id), name: file.name };
    }
    if (found === null) {
      return {
        id: file.id,
        folder: unknownFolder(file.id),
        name: file.name,
        gone: true,
      };
    }
    const first = seen.get(file.id);
    if (first === undefined) seen.set(file.id, found.stamp);
    return {
      id: file.id,
      folder: found.folder,
      name: found.name,
      isFolder: found.isFolder,
      created: found.created,
      modified: found.modified,
      taken: found.taken ?? null,
      camera: found.camera ?? null,
      lens: found.lens ?? null,
      rawUnread: found.rawUnread === true,
      gone: first !== undefined && first !== found.stamp,
    };
  });
}
