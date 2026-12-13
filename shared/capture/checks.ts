// SPDX-License-Identifier: GPL-3.0-or-later
// Checks of what goes to the Mac helper for a capture and of what it
// answers, as shared/helper/checks.ts does for its other commands: each
// returns a fresh copy holding only what the protocol names, or null.
//
// Pure: no Electron, Node or React here.
import type {
  CapturePicked,
  CaptureShot,
  HelperRequests,
  HelperResults,
} from '../helper/protocol';
import { appNameOf, checkArea, MAX_SCALE, pixelsOf } from './types';

type Json = Record<string, unknown>;

/** The most bundle ids left out of a capture. */
export const MAX_LEFT_OUT = 16;

const BUNDLE_ID = /^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Keys exactly `names`, no more and no fewer. */
const only = (raw: Json, names: readonly string[]) => {
  const keys = Object.keys(raw);
  return keys.length === names.length && names.every((name) => name in raw);
};

/** A window's number, as macOS gives them. */
const isWindowNumber = (value: unknown): value is number =>
  Number.isSafeInteger(value) &&
  (value as number) > 0 &&
  (value as number) <= 0xffff_ffff;

/** The bundle ids left out, each a plain dotted id. */
export function leftOut(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_LEFT_OUT) return null;
  if (!raw.every((id) => typeof id === 'string' && id.length <= 255)) {
    return null;
  }
  return (raw as string[]).every((id) => BUNDLE_ID.test(id))
    ? [...(raw as string[])]
    : null;
}

export function checkPickRequest(
  raw: Json,
): HelperRequests['capture-pick'] | null {
  if (!only(raw, ['mode', 'leaveOut'])) return null;
  if (raw.mode !== 'area' && raw.mode !== 'window') return null;
  const ids = leftOut(raw.leaveOut);
  return ids ? { mode: raw.mode, leaveOut: ids } : null;
}

/** What to take, checked. */
export function checkShot(raw: unknown): CaptureShot | null {
  if (!isObject(raw)) return null;
  switch (raw.kind) {
    case 'area': {
      if (!only(raw, ['kind', 'display', 'rect'])) return null;
      const area = checkArea(raw);
      return area ? { kind: 'area', ...area } : null;
    }
    case 'window':
      if (!only(raw, ['kind', 'window', 'shadow'])) return null;
      if (!isWindowNumber(raw.window) || typeof raw.shadow !== 'boolean') {
        return null;
      }
      return { kind: 'window', window: raw.window, shadow: raw.shadow };
    case 'screen':
      return only(raw, ['kind']) ? { kind: 'screen' } : null;
    default:
      return null;
  }
}

export function checkTakeRequest(
  raw: Json,
  checkPath: (value: unknown) => string | null,
): HelperRequests['capture-take'] | null {
  if (!only(raw, ['target', 'out', 'leaveOut'])) return null;
  const target = checkShot(raw.target);
  const out = checkPath(raw.out);
  const ids = leftOut(raw.leaveOut);
  if (!target || !out || !out.endsWith('.png') || !ids) return null;
  return { target, out, leaveOut: ids };
}

/** What was picked: within its display for an area. */
export function checkPicked(
  raw: Json,
  request: HelperRequests['capture-pick'],
): HelperResults['capture-pick'] | null {
  if (!only(raw, ['picked'])) return null;
  const { picked } = raw;
  if (picked === null) return { picked: null };
  if (!isObject(picked)) return null;
  if (request.mode === 'window') {
    if (picked.kind !== 'window' || !only(picked, ['kind', 'window'])) {
      return null;
    }
    return isWindowNumber(picked.window)
      ? { picked: { kind: 'window', window: picked.window } }
      : null;
  }
  if (picked.kind !== 'area') return null;
  if (!only(picked, ['kind', 'display', 'rect', 'bounds'])) return null;
  const bounds = picked.bounds;
  if (!isObject(bounds) || !only(bounds, ['width', 'height'])) return null;
  const width = bounds.width;
  const height = bounds.height;
  if (!isSide(width) || !isSide(height)) return null;
  const area = checkArea(picked, { width, height });
  if (!area) return null;
  const answer: CapturePicked = {
    kind: 'area',
    ...area,
    bounds: { width, height },
  };
  return { picked: answer };
}

const isSide = (value: unknown): value is number =>
  Number.isSafeInteger(value) &&
  (value as number) >= 1 &&
  (value as number) <= 32_768;

/** A picture taken: of an area, the size its rect makes at its scale,
 *  give or take a pixel for rounding. */
export function checkTaken(
  raw: Json,
  request: HelperRequests['capture-take'],
): HelperResults['capture-take'] | null {
  if (!only(raw, ['width', 'height', 'scale', 'app'])) return null;
  const { width, height, scale } = raw;
  const most = 32_768 * MAX_SCALE;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)) {
    return null;
  }
  if ((width as number) < 1 || (height as number) < 1) return null;
  if ((width as number) > most || (height as number) > most) return null;
  if (typeof scale !== 'number' || !(scale >= 1) || scale > MAX_SCALE) {
    return null;
  }
  if (raw.app !== null && typeof raw.app !== 'string') return null;
  const { target } = request;
  if (target.kind === 'area') {
    const made = pixelsOf(target.rect, scale);
    if (
      Math.abs(made.width - (width as number)) > 1 ||
      Math.abs(made.height - (height as number)) > 1
    ) {
      return null;
    }
  }
  return {
    width: width as number,
    height: height as number,
    scale,
    app: appNameOf(raw.app) ?? null,
  };
}
