// SPDX-License-Identifier: GPL-3.0-or-later
// Checks of what goes to the Mac helper for a scrolling capture and of each
// line it writes back, as ./checks.ts does for the other captures: each
// returns a fresh copy holding only what the protocol names, or null.
//
// Pure: no Electron, Node or React here.
import {
  MAX_FRAME_COLUMNS,
  MAX_FRAME_ROWS,
  MAX_FRAMES,
  type ScrollLine,
  type ScrollRequest,
} from './scroll';
import { MAX_LEFT_OUT } from './checks';
import { checkArea, MAX_SCALE } from './types';

type Json = Record<string, unknown>;

const BUNDLE_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

/** Keys exactly `names`, no more and no fewer. */
const only = (raw: Json, names: readonly string[]) => {
  const keys = Object.keys(raw);
  return keys.length === names.length && names.every((name) => name in raw);
};

const whole = (value: unknown, least: number, most: number): value is number =>
  Number.isSafeInteger(value) &&
  (value as number) >= least &&
  (value as number) <= most;

export function checkScrollRequest(
  raw: Json,
  checkPath: (value: unknown) => string | null,
): ScrollRequest | null {
  if (!only(raw, ['display', 'rect', 'folder', 'leaveOut'])) return null;
  const area = checkArea(raw);
  const folder = checkPath(raw.folder);
  const { leaveOut } = raw;
  if (!area || !folder) return null;
  if (!Array.isArray(leaveOut) || leaveOut.length > MAX_LEFT_OUT) return null;
  if (
    !leaveOut.every(
      (id) => typeof id === 'string' && id.length <= 255 && BUNDLE_ID.test(id),
    )
  ) {
    return null;
  }
  return {
    display: area.display,
    rect: area.rect,
    folder,
    leaveOut: [...(leaveOut as string[])],
  };
}

/** A line of a scrolling capture, or null for one that doesn't fit. */
export function checkScrollLine(raw: Json): ScrollLine | null {
  switch (raw.type) {
    case 'shown': {
      if (!only(raw, ['type', 'app'])) return null;
      if (raw.app === null) return { type: 'shown', app: null };
      if (typeof raw.app !== 'string' || raw.app.length > 1000) return null;
      return { type: 'shown', app: raw.app };
    }
    case 'frame': {
      if (!only(raw, ['type', 'seq', 'width', 'height', 'scale', 'scrolled'])) {
        return null;
      }
      const { seq, width, height, scale, scrolled } = raw;
      if (!whole(seq, 0, MAX_FRAMES * 4)) return null;
      if (!whole(width, 1, MAX_FRAME_COLUMNS)) return null;
      if (!whole(height, 1, MAX_FRAME_ROWS)) return null;
      if (typeof scale !== 'number' || !(scale >= 1) || scale > MAX_SCALE) {
        return null;
      }
      if (
        scrolled !== null &&
        !whole(scrolled, -MAX_FRAME_ROWS, MAX_FRAME_ROWS)
      ) {
        return null;
      }
      return { type: 'frame', seq, width, height, scale, scrolled };
    }
    case 'finish':
    case 'cancel':
    case 'bottom':
    case 'scroll-refused':
      return only(raw, ['type']) ? { type: raw.type } : null;
    default:
      return null;
  }
}
