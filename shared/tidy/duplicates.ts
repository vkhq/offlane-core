// SPDX-License-Identifier: GPL-3.0-or-later
// Disk Tidy's duplicates and similar pictures: where they are looked for,
// how files are narrowed down to copies (by size, then a hash of their two
// ends, then a hash of all of them), how pictures that look alike are
// grouped, and which one of each group is suggested to keep. The decisions
// are pure functions: the finder in src/tidy/duplicates.ts reads the disk,
// hashes and moves things to the Trash. No Electron, Node or React imports,
// so every face and the unit tests load it.
import { sizeText } from '../launcher/held';

/** The folders in the home folder copies are looked for in, in the order
 *  they are listed. Never Library: what is there belongs to apps. */
export const DUPLICATE_PLACES = [
  'Desktop',
  'Documents',
  'Downloads',
  'Pictures',
  'Movies',
  'Music',
] as const;

export type DuplicatePlace = (typeof DUPLICATE_PLACES)[number];

/**
 * The places asked for, in their own order and each once; every place when
 * none are named. Every argument is untrusted: anything that isn't a list
 * of known places is refused rather than guessed at.
 */
export function duplicatePlaces(value: unknown): DuplicatePlace[] {
  if (value === undefined) return [...DUPLICATE_PLACES];
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    !value.every((one) => DUPLICATE_PLACES.includes(one as DuplicatePlace))
  ) {
    throw new Error('Those folders can’t be looked in');
  }
  return DUPLICATE_PLACES.filter((one) => value.includes(one));
}

/** The smallest sizes a copy may be chosen to have, in bytes, and the one
 *  chosen until the person picks another. Copies of small files win back
 *  little and would fill the list. */
export const DUPLICATE_SIZES = [
  10_000, 100_000, 1_000_000, 10_000_000,
] as const;
export const DEFAULT_DUPLICATE_SIZE = 1_000_000;

/** A chosen smallest size as it is, when it is one of those offered; else
 *  the default. */
export function duplicateSize(value: unknown): number {
  return DUPLICATE_SIZES.find((one) => one === value) ?? DEFAULT_DUPLICATE_SIZE;
}

/** Pictures smaller than this are never compared by how they look: icons
 *  and thumbnails would only crowd the list. */
export const SMALLEST_PICTURE = 20_000;

/** What kinds of folder are never looked inside: an app's bundle, a
 *  library an app manages (Photos, Music, Final Cut), or a document saved
 *  as a folder. What is inside belongs together, and moving one part of it
 *  breaks the whole. */
const PACKAGES = [
  'app',
  'appex',
  'aplibrary',
  'band',
  'bundle',
  'dsym',
  'fcpbundle',
  'framework',
  'imovielibrary',
  'kext',
  'key',
  'logicx',
  'lrdata',
  'musiclibrary',
  'numbers',
  'pages',
  'photoboothlibrary',
  'photolibrary',
  'photoslibrary',
  'plugin',
  'rtfd',
  'scriptd',
  'tvlibrary',
  'xcarchive',
  'xcodeproj',
  'xcworkspace',
];

/** Folders, from the home folder, that apps manage themselves: their files
 *  are never offered, as the app would lose track of them. */
const MANAGED = [
  'Music/Music',
  'Music/iTunes',
  'Movies/TV',
  'Pictures/Photo Booth Library',
];

/** Folders that only ever hold what a tool can fetch again; copies inside
 *  them aren't the person's. */
const SKIPPED_NAMES = ['node_modules'];

const extension = (name: string) =>
  /\.([^./]+)$/.exec(name)?.[1]?.toLowerCase() ?? '';

/**
 * Whether a folder is looked inside, by its name and where it is from the
 * home folder ("Pictures/Holiday"): never a package, a managed library, or
 * a tool's own folder.
 */
export function lookInside(name: string, fromHome: string): boolean {
  if (PACKAGES.includes(extension(name))) return false;
  if (SKIPPED_NAMES.includes(name)) return false;
  return !MANAGED.some((one) => one.toLowerCase() === fromHome.toLowerCase());
}

/** The kinds of picture compared by how they look: those sharp reads on
 *  every Mac. HEIC is left out, as its pictures need a decoder Offlane
 *  doesn't ship. */
const PICTURES = ['jpg', 'jpeg', 'png', 'webp', 'tif', 'tiff', 'gif', 'avif'];

/** Whether a file is a picture compared by how it looks, by its name. */
export const isPicture = (name: string) => PICTURES.includes(extension(name));

/** One file found, as the decisions need it. `key` names it in the finder;
 *  `inode` tells two names of the same file apart from two copies. */
export interface FileFacts {
  key: string;
  /** Where it is, from the home folder: "~/Downloads/report.pdf". */
  label: string;
  bytes: number;
  modifiedMs: number;
  createdMs: number;
  inode: string;
}

/**
 * The files that may be copies of one another, by size: sets of two or
 * more of the same size, each at least the smallest size. Two names of one
 * file (a hard link) count once, as removing one wins nothing back. The
 * biggest sets come first, so the most space is found soonest.
 */
export function sameSizeSets<T extends Pick<FileFacts, 'bytes' | 'inode'>>(
  files: readonly T[],
  smallest: number,
): T[][] {
  const bySize = new Map<number, Map<string, T>>();
  for (const file of files) {
    if (file.bytes < smallest || file.bytes <= 0) continue;
    const set = bySize.get(file.bytes) ?? new Map<string, T>();
    if (!set.has(file.inode)) set.set(file.inode, file);
    bySize.set(file.bytes, set);
  }
  return [...bySize.entries()]
    .filter(([, set]) => set.size >= 2)
    .sort(([a], [b]) => b - a)
    .map(([, set]) => [...set.values()]);
}

/**
 * Splits a set of files by a key, such as a hash: those whose key is the
 * same stay together, sets of one are dropped, and a file without a key
 * (it couldn't be read) is dropped too.
 */
export function splitBy<T>(
  set: readonly T[],
  key: (file: T) => string | null,
): T[][] {
  const groups = new Map<string, T[]>();
  for (const file of set) {
    const one = key(file);
    if (one === null) continue;
    const group = groups.get(one) ?? [];
    group.push(file);
    groups.set(one, group);
  }
  return [...groups.values()].filter((group) => group.length >= 2);
}

/** How much of each end of a file the partial hash reads. */
export const PARTIAL_CHUNK = 64 * 1024;

/**
 * The parts of a file the partial hash reads: its start and its end, as
 * files that differ often share a header or a trailer but seldom both. A
 * file no larger than the two is read whole, and then its partial hash is
 * its full hash.
 */
export function partialRanges(
  bytes: number,
  chunk = PARTIAL_CHUNK,
): { start: number; length: number }[] {
  if (bytes <= 2 * chunk) return [{ start: 0, length: bytes }];
  return [
    { start: 0, length: chunk },
    { start: bytes - chunk, length: chunk },
  ];
}

/** Whether a file's partial hash already reads all of it. */
export const partialIsWhole = (bytes: number, chunk = PARTIAL_CHUNK) =>
  bytes <= 2 * chunk;

/** The size a picture is shrunk to for its difference hash: one column
 *  more than the hash is wide, as each bit compares two neighbours. */
export const DHASH_WIDTH = 9;
export const DHASH_HEIGHT = 8;

/**
 * A picture's difference hash, from its grey pixels shrunk to 9 × 8, row by
 * row: each bit says whether a pixel is brighter than the one to its right.
 * Resizing, re-saving or a small change of colour moves few bits, so
 * pictures that look alike have hashes that differ in few. Sixteen hex
 * digits; null when the pixels aren't 9 × 8.
 */
export function dHash(pixels: ArrayLike<number>): string | null {
  if (pixels.length !== DHASH_WIDTH * DHASH_HEIGHT) return null;
  let hex = '';
  let nibble = 0;
  let bits = 0;
  for (let y = 0; y < DHASH_HEIGHT; y += 1) {
    for (let x = 0; x < DHASH_WIDTH - 1; x += 1) {
      const at = y * DHASH_WIDTH + x;
      nibble = (nibble << 1) | (pixels[at] > pixels[at + 1] ? 1 : 0);
      bits += 1;
      if (bits === 4) {
        hex += nibble.toString(16);
        nibble = 0;
        bits = 0;
      }
    }
  }
  return hex;
}

const isHash = (hash: string) => /^[0-9a-f]{16}$/.test(hash);

function ones(word: number): number {
  let count = 0;
  let rest = word >>> 0;
  while (rest !== 0) {
    rest &= rest - 1;
    count += 1;
  }
  return count;
}

/** How many bits two difference hashes differ in, 0 to 64; 64 when one
 *  isn't a hash, so it is never close to anything. */
export function hashDistance(a: string, b: string): number {
  if (!isHash(a) || !isHash(b)) return 64;
  let count = 0;
  for (let at = 0; at < 16; at += 8) {
    count += ones(
      Number.parseInt(a.slice(at, at + 8), 16) ^
        Number.parseInt(b.slice(at, at + 8), 16),
    );
  }
  return count;
}

/** Pictures whose hashes differ in at most this many bits look alike. */
export const SIMILAR_DISTANCE = 6;

/**
 * Whether a hash says enough about its picture to compare: one almost all
 * the same way (a plain colour, a blank page) would look like every other
 * plain picture.
 */
export function telling(hash: string): boolean {
  if (!isHash(hash)) return false;
  const set =
    ones(Number.parseInt(hash.slice(0, 8), 16)) +
    ones(Number.parseInt(hash.slice(8), 16));
  return set >= 4 && set <= 60;
}

/** One picture, as the grouping needs it. */
export interface PictureFacts {
  key: string;
  hash: string;
  width: number;
  height: number;
  bytes: number;
  modifiedMs: number;
}

/** The order pictures are suggested to keep in: the most pixels, then the
 *  largest file, then the newest. Ties go by key, so the order is always
 *  the same. */
export function pictureKeeperOrder(a: PictureFacts, b: PictureFacts): number {
  return (
    b.width * b.height - a.width * a.height ||
    b.bytes - a.bytes ||
    b.modifiedMs - a.modifiedMs ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  );
}

/**
 * Pictures that look alike, grouped. Taken best first, each picture not
 * yet in a group starts one and gathers every other one close enough to
 * it, so every picture in a group looks like the one suggested to keep,
 * which comes first. A chain of pictures each a little different from the
 * last is never one group. Pictures whose hash says too little are left
 * out.
 */
export function similarSets<T extends PictureFacts>(
  pictures: readonly T[],
  distance = SIMILAR_DISTANCE,
): T[][] {
  const order = pictures
    .filter(({ hash }) => telling(hash))
    .sort(pictureKeeperOrder);
  const taken = new Set<number>();
  const sets: T[][] = [];
  for (let at = 0; at < order.length; at += 1) {
    if (taken.has(at)) continue;
    const keeper = order[at];
    const set = [keeper];
    for (let other = at + 1; other < order.length; other += 1) {
      if (taken.has(other)) continue;
      if (hashDistance(keeper.hash, order[other].hash) <= distance) {
        set.push(order[other]);
        taken.add(other);
      }
    }
    if (set.length >= 2) sets.push(set);
  }
  return sets;
}

/** Whether a copy is in Downloads, where a second copy of a file is most
 *  likely to have come from. */
const inDownloads = (label: string) => label.startsWith('~/Downloads/');

/**
 * The order copies are suggested to keep in: one outside Downloads before
 * one in it, then the first made, as that is most likely the one the
 * person filed. Ties go by where they are.
 */
export function copyKeeperOrder(
  a: Pick<FileFacts, 'label' | 'createdMs'>,
  b: Pick<FileFacts, 'label' | 'createdMs'>,
): number {
  return (
    Number(inDownloads(a.label)) - Number(inDownloads(b.label)) ||
    a.createdMs - b.createdMs ||
    (a.label < b.label ? -1 : a.label > b.label ? 1 : 0)
  );
}

/** What a group is: files exactly the same, or pictures that look alike. */
export type DuplicateKind = 'same' | 'similar';

export const DUPLICATE_KINDS: readonly DuplicateKind[] = ['same', 'similar'];

/** Each kind's section, as its heading and its one plain sentence. */
export const DUPLICATE_SECTIONS: Record<
  DuplicateKind,
  { title: string; why: string }
> = {
  same: {
    title: 'Duplicate Files',
    why: 'Files with exactly the same contents. Keep one of each; the others take space for nothing.',
  },
  similar: {
    title: 'Similar Pictures',
    why: 'Pictures that look alike: resized, saved again or taken one after another. Look before removing.',
  },
};

/** Why the first of a group is suggested to keep, as its row says it. */
export function keeperText(kind: DuplicateKind): string {
  return kind === 'same'
    ? 'Suggested to keep: the first one made, outside Downloads if one is.'
    : 'Suggested to keep: the largest, then the newest.';
}

/** A group's heading: "3 Copies", "4 Similar Pictures". */
export function groupTitle(kind: DuplicateKind, count: number): string {
  const many = count.toLocaleString('en-GB');
  return kind === 'same' ? `${many} Copies` : `${many} Similar Pictures`;
}

/** One file in a group, as the list shows it. Where it is stays in the
 *  core: it is named only by its id. */
export interface DuplicateFile {
  /** Names it in this scan only. */
  id: string;
  label: string;
  bytes: number;
  modifiedAt: number;
  /** The one suggested to keep: the first of its group. */
  keep: boolean;
  /** Ticked to go as the list first shows it. */
  ticked: boolean;
  /** A picture's size in pixels; absent for copies. */
  width?: number;
  height?: number;
}

/**
 * Whether a file is ticked to go as the list first shows it: the copies of
 * a file other than the one suggested to keep, as their contents stay. A
 * similar picture is never ticked at first, as it may hold something the
 * one kept doesn't.
 */
export const tickedFirst = (kind: DuplicateKind, keep: boolean) =>
  kind === 'same' && !keep;

/** One group, as its row heads it. `files` may be fewer than `count` when
 *  a group is very long. */
export interface DuplicateGroup {
  id: string;
  kind: DuplicateKind;
  title: string;
  count: number;
  /** What all of it takes. */
  bytes: number;
  /** What is won back by keeping only the one suggested. */
  spareBytes: number;
  files: DuplicateFile[];
}

/** What keeping only the first of a group (the one suggested) wins back. */
export const spareBytes = (files: readonly { bytes: number }[]) =>
  files.slice(1).reduce((total, { bytes }) => total + bytes, 0);

/**
 * Why the files ticked in a group can't all go, as a sentence; null if
 * they can. One of each group always stays: copies are found so that one
 * may be kept.
 */
export function duplicateRefusal(
  group: Pick<DuplicateGroup, 'count'>,
  ticked: number,
): string | null {
  return ticked >= group.count ? 'Keep at least one of these' : null;
}

/** How a place was when it was read. `found`: it was read. `empty`: it
 *  isn't there. `blocked`: macOS wouldn't let it be read. */
export type DuplicatePlaceState = 'found' | 'empty' | 'blocked';

/** A list of places as a sentence says it: "Desktop, Documents and
 *  Downloads". */
function listed(names: readonly string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/** What to do where macOS kept places from the finder, said with the app
 *  macOS holds responsible; null when none were. */
export function blockedText(
  app: string,
  places: readonly { place: DuplicatePlace; state: DuplicatePlaceState }[],
): string | null {
  const blocked = places
    .filter(({ state }) => state === 'blocked')
    .map(({ place }) => place);
  if (blocked.length === 0) return null;
  return `macOS hasn’t let ${app} look in ${listed(blocked)}. To look there, allow it in System Settings › Privacy & Security › Files & Folders.`;
}

/** What a finished scan found, as one line: "12 groups of copies (1.4 GB
 *  spare) and 3 groups of similar pictures." */
export function foundText(
  same: { groups: number; spareBytes: number },
  similar: { groups: number },
): string {
  if (same.groups === 0 && similar.groups === 0) {
    return 'No copies or similar pictures were found.';
  }
  const copies =
    same.groups === 0
      ? 'No copies'
      : `${same.groups === 1 ? '1 group' : `${same.groups.toLocaleString('en-GB')} groups`} of copies (${sizeText(same.spareBytes)} spare)`;
  const alike =
    similar.groups === 0
      ? 'no similar pictures'
      : `${similar.groups === 1 ? '1 group' : `${similar.groups.toLocaleString('en-GB')} groups`} of similar pictures`;
  return `${copies} and ${alike}.`;
}

/** A scan's answer: what each kind adds up to. The groups are read a page
 *  at a time with `groups`. */
export interface DuplicateReport {
  scannedAt: number;
  smallest: number;
  pictures: boolean;
  places: { place: DuplicatePlace; state: DuplicatePlaceState }[];
  same: { groups: number; files: number; spareBytes: number };
  similar: { groups: number; files: number; spareBytes: number };
  /** False where there was more than one scan looks at. */
  whole: boolean;
  text: string;
  /** Said when macOS kept a place from the scan; null otherwise. */
  blocked: string | null;
}

/** A page of groups, the most space won back first. */
export interface DuplicatePage {
  groups: DuplicateGroup[];
  total: number;
  next: number | null;
}
