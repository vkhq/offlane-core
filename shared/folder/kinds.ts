// SPDX-License-Identifier: GPL-3.0-or-later
// The sorts of things the Offlane folder's support part holds one file each
// of, and where each one's file goes. A new sort of thing is a new kind in a
// folder of its own, so an older Offlane passes it by; the folders below are
// never renamed. No Electron, Node or React imports: the app's pages load it.

/** Each sort of thing kept as one file per item in the support folder. */
export const KINDS = {
  quicklink: { folder: 'quicklinks', locked: false, split: false },
  scheme: { folder: 'schemes', locked: false, split: false },
  layout: { folder: 'layouts', locked: false, split: false },
  session: { folder: 'sessions', locked: false, split: false },
  choice: { folder: 'choices', locked: false, split: false },
  snippet: { folder: 'snippets', locked: true, split: true },
  recipe: { folder: 'recipes', locked: true, split: false },
  rule: { folder: 'rules', locked: true, split: false },
  pad: { folder: 'pad', locked: true, split: true },
  padPicture: { folder: 'pad-pictures', locked: true, split: true },
  signature: { folder: 'signatures', locked: true, split: false },
  history: { folder: 'history', locked: true, split: false },
} as const satisfies Record<
  string,
  { folder: string; locked: boolean; split: boolean }
>;

export type Kind = keyof typeof KINDS;

export const isKind = (value: unknown): value is Kind =>
  typeof value === 'string' && Object.hasOwn(KINDS, value);

/** An item's id: lower case only, so that two ids can never be one file on
 *  a disk that doesn't tell cases apart, and never a name that leaves its
 *  folder. Every id Offlane makes today fits. */
const ITEM_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A day of History, which is its file's id. */
const DAY_ID = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Whether `id` can name an item of `kind`. */
export function isItemId(kind: Kind, id: unknown): id is string {
  if (typeof id !== 'string') return false;
  if (kind !== 'history') return ITEM_ID.test(id);
  const day = DAY_ID.exec(id);
  if (!day) return false;
  const month = Number(day[2]);
  const date = Number(day[3]);
  return month >= 1 && month <= 12 && date >= 1 && date <= 31;
}

/** How a locked file's name ends, and a readable one's. */
export const LOCKED_EXTENSION = 'locked';
export const READABLE_EXTENSION = 'json';

/**
 * Where an item's file goes, relative to the support folder, with `/` between
 * the parts; null if the id can't be one of this kind's. Kinds that can pass
 * a thousand items are split over folders named by the id's first two
 * characters, and History over one folder a year.
 */
export function itemPath(kind: Kind, id: string): string | null {
  if (!isItemId(kind, id)) return null;
  const { folder, locked, split } = KINDS[kind];
  const name = `${id}.${locked ? LOCKED_EXTENSION : READABLE_EXTENSION}`;
  if (kind === 'history') return `${folder}/${id.slice(0, 4)}/${name}`;
  // An id of one character is put in a folder of its own name with a 0 after
  // it, so that every split folder's name is two characters long.
  if (split) return `${folder}/${id.slice(0, 2).padEnd(2, '0')}/${name}`;
  return `${folder}/${name}`;
}

/**
 * The kind and id a file's path names, relative to the support folder; null
 * for any path that isn't exactly where `itemPath` puts an item. Files a
 * later Offlane added, and anything else, are left alone by whoever asks.
 */
export function itemAt(relative: string): { kind: Kind; id: string } | null {
  const parts = relative.split('/');
  const kind = (Object.keys(KINDS) as Kind[]).find(
    (each) => KINDS[each].folder === parts[0],
  );
  if (!kind) return null;
  const name = parts.at(-1) ?? '';
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  const id = name.slice(0, dot);
  return itemPath(kind, id) === relative ? { kind, id } : null;
}
