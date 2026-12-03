// What main reads for a tool page when it is given files by a drop or ⌘V
// (see src/shared/pageInput.ts): a dropped folder's files, and the files or
// picture on the clipboard. A picture is written to a file of its own in
// the system's temporary folder, as recordings are, and swept after a day.
//
// No Electron import: the clipboard is passed in, so unit tests load it.
import { randomUUID } from 'node:crypto';
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

import {
  type FolderEntry,
  filesInFolder,
  isPackageName,
  MAX_PAGE_FILES,
  MAX_PASTED_IMAGE_BYTES,
  pastedImageName,
} from '../shared/pageInput';

/** Paths found, and how many other things were left out. */
export interface FoundFiles {
  paths: string[];
  left: number;
}

/**
 * The files `given` stands for, in order, each once: a file as it is, a
 * folder as the files directly inside it (see filesInFolder). Packages,
 * links and what can't be read are left out and counted, as is anything
 * past `limit`.
 */
export function expandPaths(
  given: readonly string[],
  limit = MAX_PAGE_FILES,
): FoundFiles {
  const paths: string[] = [];
  const seen = new Set<string>();
  let left = 0;
  const add = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    if (paths.length < limit) paths.push(file);
    else left += 1;
  };
  for (const item of given) {
    let stats;
    try {
      stats = lstatSync(item);
    } catch {
      left += 1;
      continue;
    }
    if (stats.isFile()) add(item);
    else if (!stats.isDirectory() || isPackageName(path.basename(item))) {
      left += 1;
    } else {
      let entries: FolderEntry[];
      try {
        entries = readdirSync(item, { withFileTypes: true }).map((entry) => ({
          name: entry.name,
          kind: entry.isFile()
            ? 'file'
            : entry.isDirectory()
              ? 'folder'
              : entry.isSymbolicLink()
                ? 'link'
                : 'other',
        }));
      } catch {
        left += 1;
        continue;
      }
      const inside = filesInFolder(entries, limit - paths.length);
      left += inside.left;
      for (const name of inside.names) add(path.join(item, name));
    }
  }
  return { paths, left };
}

/** Pictures pasted on a tool page, until a tool has run on them. */
export class PastedImages {
  constructor(private dir: string) {}

  /** Writes a PNG in a folder of its own; its path. */
  save(png: Uint8Array, when = new Date()): string {
    if (png.byteLength === 0) throw new Error('The picture is empty.');
    if (png.byteLength > MAX_PASTED_IMAGE_BYTES) {
      throw new Error('The picture is too large to add.');
    }
    const folder = path.join(this.dir, randomUUID());
    // The person's only: it may be of anything.
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const file = path.join(folder, pastedImageName(when));
    writeFileSync(file, png, { mode: 0o600 });
    return file;
  }

  /** Removes pictures pasted more than `maxAgeMs` ago. */
  sweep(maxAgeMs = 24 * 60 * 60 * 1000, now = Date.now()) {
    let folders: string[];
    try {
      folders = readdirSync(this.dir);
    } catch {
      return; // None pasted yet.
    }
    for (const folder of folders) {
      const full = path.join(this.dir, folder);
      try {
        if (now - statSync(full).mtimeMs > maxAgeMs) {
          rmSync(full, { recursive: true, force: true });
        }
      } catch {
        // Gone already, or not ours to remove.
      }
    }
  }
}

/** The clipboard, as a paste reads it. */
export interface PasteSource {
  /** Whether it is marked not to be read: a password, say. */
  concealed(): Promise<boolean>;
  /** The files Finder put there, by path; none where that can't be had. */
  filePaths(): string[];
  /** Its picture as PNG, or 'too-big' over `max` bytes, or null. */
  readPng(max: number): Promise<Uint8Array | 'too-big' | null>;
}

/**
 * What a ⌘V on a tool page gives: the files copied (a folder as its files),
 * else a picture, written to a file. Nothing at all from a clipboard marked
 * concealed, transient or made up for the person.
 */
export async function readPaste(
  source: PasteSource,
  images: PastedImages,
  limit = MAX_PAGE_FILES,
): Promise<FoundFiles & { concealed?: true; tooBig?: true }> {
  // If that can't be told, it is taken to be.
  if (await source.concealed().catch(() => true))
    return { paths: [], left: 0, concealed: true };
  const copied = source.filePaths();
  if (copied.length > 0) return expandPaths(copied, limit);
  const png = await source.readPng(MAX_PASTED_IMAGE_BYTES);
  if (png === 'too-big') return { paths: [], left: 0, tooBig: true };
  if (!png) return { paths: [], left: 0 };
  images.sweep();
  return { paths: [images.save(png)], left: 0 };
}
