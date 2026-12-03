// The rows offered for a folder held on its own: use the files of one kind
// directly inside it, or everything inside it and its subfolders. Worked out
// as it is held, and changed only in place as its subfolders are counted, so
// no row moves. No Electron, Node or React imports, so main and the unit
// tests load it.
import type { FileKind } from '../fileKinds';
import {
  countOf,
  heldInsideKey,
  type HeldRow,
  heldRowId,
  kindCounts,
  MAX_HELD,
} from './held';
import { theFiles } from './heldRows';

/** The order kinds are offered in: those with tools first. */
const KINDS: readonly FileKind[] = ['video', 'audio', 'image', 'pdf', 'file'];

/** What was found directly inside, as far as the rows need it. */
export interface FolderTop {
  kinds: readonly FileKind[];
  /** There were more than were read. */
  more: boolean;
  /** Folders directly inside it. */
  subfolders: number;
}

/** What was found in its subfolders too, once it is known. */
export type FolderDeep =
  | { state: 'counting' }
  | {
      state: 'counted';
      kinds: readonly FileKind[];
      more: boolean;
      stopped: boolean;
    };

/** "48 videos, 3 images": what was found, by kind, the most first. */
function whatFound(kinds: readonly FileKind[]): string {
  return kindCounts(kinds)
    .sort((a, b) => b[1] - a[1] || KINDS.indexOf(a[0]) - KINDS.indexOf(b[0]))
    .map(([kind, count]) => countOf(count, kind))
    .join(', ');
}

/**
 * The rows for what is inside a folder: one for each kind of file directly
 * inside it ("Use the 12 videos inside"), then, if it has subfolders, one
 * for everything inside it and them, which says what it found once that is
 * counted. More of a kind than can be held at once: the first that can.
 */
export function folderRows(
  holdId: string,
  top: FolderTop,
  deep: FolderDeep | null,
): HeldRow[] {
  const counts = new Map(kindCounts(top.kinds));
  const rows: HeldRow[] = KINDS.flatMap((kind): HeldRow[] => {
    const count = counts.get(kind);
    if (!count) return [];
    const taken = Math.min(count, MAX_HELD);
    const first = count > MAX_HELD || top.more;
    return [
      {
        id: heldRowId(holdId, heldInsideKey(kind)),
        inside: kind,
        title: first
          ? `Use the first ${countOf(taken, kind).replace(/^\d+/, taken.toLocaleString('en-GB'))} inside`
          : `Use ${theFiles(taken, kind)} inside`,
        section: 'now',
        does: 'run',
      },
    ];
  });
  if (top.subfolders > 0 && deep) rows.push(deepRow(holdId, top, deep));
  return rows;
}

function deepRow(holdId: string, top: FolderTop, deep: FolderDeep): HeldRow {
  const row: HeldRow = {
    id: heldRowId(holdId, heldInsideKey('all')),
    inside: 'all',
    title: 'Use what’s inside and in subfolders',
    section: 'now',
    does: 'run',
  };
  if (deep.state === 'counting') {
    return { ...row, blocked: { reason: 'Still looking in its subfolders…' } };
  }
  if (deep.kinds.length === 0) {
    return { ...row, blocked: { reason: 'Nothing in it or its subfolders' } };
  }
  // Found nothing the rows above don't already offer.
  if (
    deep.kinds.length === top.kinds.length &&
    !deep.more &&
    !deep.stopped &&
    !top.more
  ) {
    return { ...row, blocked: { reason: 'Nothing more in its subfolders' } };
  }
  const found = whatFound(deep.kinds);
  return {
    ...row,
    detail: deep.more
      ? `the first ${found}`
      : deep.stopped
        ? `${found} found in 2 seconds`
        : found,
  };
}

/**
 * A folder's rows as they are, with its subfolders' row as it is now
 * counted: in place, so nothing moves under the selection.
 */
export function countedRows(
  rows: readonly HeldRow[],
  holdId: string,
  top: FolderTop,
  deep: FolderDeep,
): HeldRow[] {
  const id = heldRowId(holdId, heldInsideKey('all'));
  return rows.map((row) => (row.id === id ? deepRow(holdId, top, deep) : row));
}
