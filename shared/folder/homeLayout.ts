// SPDX-License-Identifier: GPL-3.0-or-later
// Home's layout, as the app passes it on to the core to keep with this
// Mac's own settings in the Offlane folder: which tiles Home shows, in
// their order, each with its size and whether it is hidden. It says only
// how Home is laid out, never what a tile shows. Whatever gives it, the app
// or a folder, is untrusted, so it is checked field by field. No Electron,
// Node or React imports.

/** The sizes a tile can be. */
export const TILE_SIZES = ['small', 'medium', 'large'] as const;
export type TileSize = (typeof TILE_SIZES)[number];

/** One tile on Home. */
export interface HomeTile {
  /** Which tile: a tool's id, or one of Home's own ("clock"). */
  id: string;
  size?: TileSize;
  /** Kept in the layout, but not shown. */
  hidden?: boolean;
}

/** Home's layout, version 1. */
export interface HomeLayout {
  v: 1;
  /** The tiles in the order they are shown, each once. */
  tiles: HomeTile[];
}

/** The most tiles a layout holds: far more than Home could show. */
export const MAX_TILES = 200;

const TILE_ID = /^[a-z0-9][a-z0-9:.-]{0,127}$/;
const TILE_KEYS: ReadonlySet<string> = new Set(['id', 'size', 'hidden']);
const LAYOUT_KEYS: ReadonlySet<string> = new Set(['v', 'tiles']);

const isPlain = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;

const onlyKeys = (
  value: Record<string, unknown>,
  keys: ReadonlySet<string>,
): boolean => Object.keys(value).every((key) => keys.has(key));

function readTile(raw: unknown): HomeTile | null {
  if (!isPlain(raw) || !onlyKeys(raw, TILE_KEYS)) return null;
  const { id, size, hidden } = raw;
  if (typeof id !== 'string' || !TILE_ID.test(id)) return null;
  if (
    size !== undefined &&
    !(TILE_SIZES as readonly unknown[]).includes(size)
  ) {
    return null;
  }
  if (hidden !== undefined && typeof hidden !== 'boolean') return null;
  const tile: HomeTile = { id };
  if (size !== undefined) tile.size = size as TileSize;
  if (hidden !== undefined) tile.hidden = hidden;
  return tile;
}

/**
 * A layout as it is kept, made anew from `raw`, or null where any part of
 * it isn't one: a field this version doesn't know, a tile without a sound
 * id or with an unknown size, the same tile twice, or too many. Nothing is
 * left out quietly, so the app learns at once that a layout wasn't kept,
 * and one from a later Offlane stays in the folder as it was.
 */
export function readHomeLayout(raw: unknown): HomeLayout | null {
  if (!isPlain(raw) || !onlyKeys(raw, LAYOUT_KEYS) || raw.v !== 1) {
    return null;
  }
  if (!Array.isArray(raw.tiles) || raw.tiles.length > MAX_TILES) return null;
  const seen = new Set<string>();
  const tiles: HomeTile[] = [];
  for (const each of raw.tiles) {
    const tile = readTile(each);
    if (!tile || seen.has(tile.id)) return null;
    seen.add(tile.id);
    tiles.push(tile);
  }
  return { v: 1, tiles };
}
