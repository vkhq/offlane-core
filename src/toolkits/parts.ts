// SPDX-License-Identifier: GPL-3.0-or-later
//
// The parts downloaded engines are made of: each program (whisper.cpp,
// Tesseract and the others) and each model or language file it runs, as
// this project publishes them in its own toolkit releases. A part is
// installed, checked, updated and removed on its own, so a second model
// never downloads its program again; a model belongs to its program, and
// removing the program removes it too.
//
// What each part is lives in ./publishedParts.ts. This file says what a
// part looks like, and holds the decisions about installing one as pure
// functions, so they can be tested without a download.
//
// No Electron import.
import type { DownloadPart } from '../../shared/engines';
import type { ToolkitCheck } from './catalog';

/** How a file is pinned: by its SHA-256, or, for files whose release lists
 *  only that, by Git's hash of it (SHA-1 of "blob <size>\0" and the file). */
export type PartHash = { sha256: string } | { gitSha1: string };

/** One file of a part, as its release has it. */
export type PartFile = {
  /** Its name in the release. */
  name: string;
  /** Its name once installed, inside the part's folder. */
  as: string;
  /** Bytes. */
  size: number;
  hash: PartHash;
  /** A zip of the program's files, unpacked into the part's folder. */
  unpack?: boolean;
  /**
   * The names it is published under, in order, when it was too big to be
   * one file there: the pieces are joined as they download, and the whole
   * is checked.
   */
  pieces?: string[];
  /** Each piece's length but the last's: PIECE_BYTES unless given. */
  pieceBytes?: number;
};

/** A part this project publishes. */
export type PublishedPart = {
  id: string;
  name: string;
  role: DownloadPart['role'];
  /** The program part that runs it; null for a program. */
  program: string | null;
  /** As the sheet shows it. */
  version: string;
  /** The release it comes from; another release is an update. */
  release: string;
  licence: { name: string; url: string };
  madeBy: string;
  /** The "<os>-<arch>" it is built for, or "any" for files every Mac can
   *  use (models, and WebAssembly). */
  targets: readonly string[];
  files: PartFile[];
  /** Paths inside the part's folder that must be there once installed. */
  contents: string[];
  /** Of those, the programs: made runnable and checked before use. */
  programs?: Record<string, string>;
  /** Programs run once unpacked, which must answer as expected. */
  checks?: ToolkitCheck[];
};

/** Where every release of the toolkits is downloaded from. */
export const RELEASES_HOST = 'github.com/vkhq/offlane-toolkits';

/** Each piece of a file split on the host is this long, but the last. */
export const PIECE_BYTES = 1_900_000_000;

/** What a file of `release` called `name` is downloaded from. */
export const releaseUrl = (release: string, name: string) =>
  `https://${RELEASES_HOST}/releases/download/${encodeURIComponent(release)}/${encodeURIComponent(name)}`;

/** Space kept free beyond what an install takes, so the Mac isn't left
 *  with a full disk. */
export const SPARE_BYTES = 1024 ** 3;

/** A zip is counted as taking this many times its size once unpacked. */
const UNPACKED_FACTOR = 4;

/** Whether `part` is published for `target`. */
export const partFor = (part: PublishedPart, target: string) =>
  part.targets.includes('any') || part.targets.includes(target);

/** The part as a row of the download sheet. Its SHA-256 is that of its
 *  first file, or empty where its release gives only Git's hash. */
export function downloadPart(part: PublishedPart): DownloadPart {
  const [first] = part.files;
  return {
    id: part.id,
    name: part.name,
    role: part.role,
    version: part.version,
    bytes: partBytes(part),
    licence: part.licence,
    madeBy: part.madeBy,
    sha256: first && 'sha256' in first.hash ? first.hash.sha256 : '',
  };
}

/** Everything a part downloads, in bytes. */
export const partBytes = (part: PublishedPart) =>
  part.files.reduce((sum, file) => sum + file.size, 0);

/**
 * The bytes an install needs free before it starts: what is still to come
 * of each file (`have` says how much of one is already on disk, from an
 * interrupted download), room to unpack a program, and SPARE_BYTES.
 */
export function spaceNeeded(
  parts: readonly PublishedPart[],
  have: (part: PublishedPart, file: PartFile) => number = () => 0,
): number {
  let total = SPARE_BYTES;
  for (const part of parts) {
    for (const file of part.files) {
      total += Math.max(0, file.size - Math.min(have(part, file), file.size));
      if (file.unpack) total += file.size * UNPACKED_FACTOR;
    }
  }
  return total;
}

/**
 * Which piece of a split file byte `offset` falls in, and where in that
 * piece, so an interrupted download asks for the rest of it; null once the
 * file is whole. A file in one piece is piece 0.
 */
export function pieceAt(
  file: PartFile,
  offset: number,
): { index: number; offset: number } | null {
  if (offset >= file.size) return null;
  if (!file.pieces || file.pieces.length === 0) return { index: 0, offset };
  const each = file.pieceBytes ?? PIECE_BYTES;
  const index = Math.floor(offset / each);
  if (index >= file.pieces.length) return null;
  return { index, offset: offset - index * each };
}

/** Whether a split file's pieces add up to its size, each but the last
 *  full and the last no longer: a release that says otherwise is refused. */
export function piecesFit(file: PartFile): boolean {
  const count = file.pieces?.length ?? 0;
  if (count === 0) return true;
  const each = file.pieceBytes ?? PIECE_BYTES;
  const last = file.size - (count - 1) * each;
  return each > 0 && last > 0 && last <= each;
}

/** The bytes of a split file's piece `index`; a whole file's size. */
export const pieceLength = (file: PartFile, index: number) =>
  file.pieces && file.pieces.length > 0
    ? Math.min(
        file.pieceBytes ?? PIECE_BYTES,
        file.size - index * (file.pieceBytes ?? PIECE_BYTES),
      )
    : file.size;

/**
 * The parts to install for `ids`, programs first, each once, leaving out
 * any not published for `target`; an id no part has is refused, so a page
 * can't make main fetch something it made up.
 */
export function installOrder(
  catalog: readonly PublishedPart[],
  ids: readonly string[],
  target: string,
): PublishedPart[] {
  const wanted = new Set(ids);
  const found = catalog.filter(
    (part) => wanted.has(part.id) && partFor(part, target),
  );
  if (found.length !== wanted.size) {
    throw new Error('That download isn’t offered for this Mac.');
  }
  return [
    ...found.filter((part) => part.program === null),
    ...found.filter((part) => part.program !== null),
  ];
}

/** The parts removing `id` takes away: itself and, for a program, every
 *  part it runs. */
export const removedWith = (
  catalog: readonly PublishedPart[],
  id: string,
): string[] => [
  id,
  ...catalog.filter((part) => part.program === id).map((part) => part.id),
];

/** The folder, relative to the engines' root, a part lives in: inside
 *  its program's, so removing a program's folder removes its models. */
export const partDir = (part: Pick<PublishedPart, 'id' | 'program'>) =>
  part.program ? `${part.program}/${part.id}` : `${part.id}/${part.id}`;
