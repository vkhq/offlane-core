// SPDX-License-Identifier: GPL-3.0-or-later
// The names of the streams in a compound file: the container Office used
// for its documents before 2007, and still uses for a newer one locked
// with a password, whose real document is then a stream called
// EncryptedPackage. Only the directory is read, by following its chain of
// sectors through the file's allocation table; no stream is opened. Every
// number in the file is checked, and how much is read has a limit, so a
// damaged or hostile file gives null rather than a wrong answer.
//
// Pure over a function that reads part of the file, so tests give it bytes.

/** Reads `length` bytes at `position`; fewer at the file's end. */
export type ReadAt = (position: number, length: number) => Promise<Buffer>;

/** A compound file's first bytes. */
export const COMPOUND_SIGNATURE = Buffer.from([
  0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1,
]);

/** Sector numbers that end a chain, or are no sector at all. */
const LAST_SECTOR = 0xfffffffa;

/** The most directory sectors read: far more than a document has. */
const MOST_DIRECTORY_SECTORS = 64;

/** The most sectors of the allocation table's own list read past the
 *  header's. */
const MOST_LIST_SECTORS = 64;

/** A directory entry's kind: a stream of bytes. */
const STREAM = 2;

/**
 * The names of the streams anywhere in the compound file `read` reads, or
 * null if it isn't one, or can't be followed.
 */
export async function compoundStreamNames(
  read: ReadAt,
): Promise<Set<string> | null> {
  const header = await read(0, 512);
  if (
    header.length < 512 ||
    !header.subarray(0, 8).equals(COMPOUND_SIGNATURE)
  ) {
    return null;
  }
  const shift = header.readUInt16LE(0x1e);
  // Version 3 files have sectors of 512 bytes, version 4 of 4,096.
  if (shift !== 9 && shift !== 12) return null;
  const size = 1 << shift;
  const perSector = size / 4;
  const sectorAt = (sector: number) => (sector + 1) * size;

  /** Where the allocation table's `index`th sector is, from the header's
   *  list, then the list's own sectors. */
  const tableSector = async (index: number): Promise<number | null> => {
    if (index < 109) return header.readUInt32LE(0x4c + index * 4);
    let rest = index - 109;
    let sector = header.readUInt32LE(0x44);
    for (let hops = 0; hops < MOST_LIST_SECTORS; hops += 1) {
      if (sector >= LAST_SECTOR) return null;
      const list = await read(sectorAt(sector), size);
      if (list.length < size) return null;
      if (rest < perSector - 1) return list.readUInt32LE(rest * 4);
      rest -= perSector - 1;
      sector = list.readUInt32LE((perSector - 1) * 4);
    }
    return null;
  };

  /** The sector after `sector` in its chain, as the table says. */
  const next = async (sector: number): Promise<number | null> => {
    const table = await tableSector(Math.floor(sector / perSector));
    if (table === null || table >= LAST_SECTOR) return null;
    const entry = await read(sectorAt(table) + (sector % perSector) * 4, 4);
    return entry.length === 4 ? entry.readUInt32LE(0) : null;
  };

  const names = new Set<string>();
  const seen = new Set<number>();
  let sector = header.readUInt32LE(0x30);
  while (sector < LAST_SECTOR) {
    // A chain that loops, or runs on, is damaged.
    if (seen.has(sector) || seen.size >= MOST_DIRECTORY_SECTORS) return null;
    seen.add(sector);
    const entries = await read(sectorAt(sector), size);
    if (entries.length < size) return null;
    for (let at = 0; at < size; at += 128) {
      const length = entries.readUInt16LE(at + 0x40);
      const kind = entries[at + 0x42];
      // The name's length counts its ending, in bytes of UTF-16.
      if (kind !== STREAM || length < 2 || length > 64 || length % 2) continue;
      names.add(entries.toString('utf16le', at, at + length - 2));
    }
    const following = await next(sector);
    if (following === null) return null;
    sector = following;
  }
  return names;
}
