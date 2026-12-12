// SPDX-License-Identifier: GPL-3.0-or-later
// offlane-raw's answers, checked before anything is made of them. The
// program reads files a person was given, so what it prints is treated as
// the file's own words: an answer that isn't one JSON object of the shape
// it promises, or holds a value out of any real camera's range, is refused
// whole, never half used.
//
// No Electron, sharp or Node import.
import type { RawFacts, RawPreview, RawPreviewFormat } from './types';

/** The most an answer may be: a few kilobytes is all a real one takes. */
export const MAX_ANSWER = 64 * 1024;

/** The longest text the program gives from a file. */
const MAX_TEXT = 200;

/** More pictures than any RAW file carries. */
const MAX_PREVIEWS = 32;

/** The most pixels a side may have, and the most a picture may: as the
 *  program refuses beyond. */
const MAX_SIDE = 1_000_000;
export const MAX_RAW_PIXELS = 268_402_689;

/** The largest file the program opens, so no preview is bigger. */
const MAX_BYTES = 1024 ** 3;

/** An answer that isn't what the program promises. */
class Malformed extends Error {}

const record = (value: unknown): Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Malformed('not an object');
  }
  return value as Record<string, unknown>;
};

/** Text from the file, or null; anything longer than the program gives,
 *  or with control characters it takes out, is refused. */
function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.length > MAX_TEXT) {
    throw new Malformed('text');
  }
  // oxlint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value)) {
    throw new Malformed('control');
  }
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/** A number in (`min`, `max`], or null. */
function number(
  value: unknown,
  max: number,
  { min = 0, whole = false, open = true } = {},
): number | null {
  if (value === null || value === undefined) return null;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    (open ? value <= min : value < min) ||
    value > max ||
    (whole && !Number.isInteger(value))
  ) {
    throw new Malformed('number');
  }
  return value;
}

const orientation = (value: unknown) =>
  number(value, 8, { min: 1, whole: true, open: false });

/** "YYYY-MM-DDTHH:MM:SS" that is a real date and time, or null. */
function dateTime(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') throw new Malformed('date');
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(value);
  if (!match) throw new Malformed('date');
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  const real = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    year < 1900 ||
    real.getUTCFullYear() !== year ||
    real.getUTCMonth() !== month - 1 ||
    real.getUTCDate() !== day ||
    real.getUTCHours() !== hour ||
    real.getUTCMinutes() !== minute ||
    real.getUTCSeconds() !== second
  ) {
    throw new Malformed('date');
  }
  return value;
}

function gps(value: unknown): RawFacts['gps'] {
  if (value === null || value === undefined) return null;
  const place = record(value);
  const lat = place.lat;
  const lon = place.lon;
  if (
    typeof lat !== 'number' ||
    typeof lon !== 'number' ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    Math.abs(lat) > 90 ||
    Math.abs(lon) > 180
  ) {
    throw new Malformed('gps');
  }
  const alt = place.alt;
  if (
    alt !== null &&
    alt !== undefined &&
    (typeof alt !== 'number' || !Number.isFinite(alt) || Math.abs(alt) > 1e5)
  ) {
    throw new Malformed('gps');
  }
  return { lat, lon, alt: typeof alt === 'number' ? alt : null };
}

const formats: readonly RawPreviewFormat[] = ['jpeg', 'bitmap', 'other'];

function previews(value: unknown): RawFacts['previews'] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_PREVIEWS) {
    throw new Malformed('previews');
  }
  return value.map((raw) => {
    const item = record(raw);
    const width = number(item.width, MAX_SIDE, { whole: true });
    const height = number(item.height, MAX_SIDE, { whole: true });
    const bytes = number(item.bytes, MAX_BYTES, { whole: true, open: false });
    if (
      width === null ||
      height === null ||
      bytes === null ||
      !formats.includes(item.format as RawPreviewFormat)
    ) {
      throw new Malformed('preview');
    }
    return { width, height, format: item.format as RawPreviewFormat, bytes };
  });
}

/** The one JSON object `output` holds, or refused. */
function oneObject(output: string): Record<string, unknown> {
  if (output.length > MAX_ANSWER) throw new Malformed('too long');
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new Malformed('not JSON');
  }
  return record(parsed);
}

/** What `identify` printed, checked; null if it isn't an answer the
 *  program gives. */
export function parseIdentify(output: string): RawFacts | null {
  try {
    const answer = oneObject(output);
    const width = number(answer.width, MAX_SIDE, { whole: true });
    const height = number(answer.height, MAX_SIDE, { whole: true });
    if ((width === null) !== (height === null)) throw new Malformed('size');
    if (width !== null && height !== null && width * height > MAX_RAW_PIXELS) {
      throw new Malformed('size');
    }
    const decodable = answer.decodable;
    if (
      decodable !== null &&
      decodable !== undefined &&
      typeof decodable !== 'boolean'
    ) {
      throw new Malformed('decodable');
    }
    return {
      make: text(answer.make),
      model: text(answer.model),
      lens: text(answer.lens),
      iso: number(answer.iso, 10_000_000),
      // No camera opens for less than a millionth of a second.
      shutter: number(answer.shutter, 100_000, { min: 1e-6, open: false }),
      aperture: number(answer.aperture, 1000),
      focalLength: number(answer.focalLength, 100_000),
      takenAt: dateTime(answer.takenAt),
      gps: gps(answer.gps),
      width,
      height,
      orientation: orientation(answer.orientation),
      previews: previews(answer.previews),
      decodable: decodable ?? null,
      decoder: text(answer.decoder),
    };
  } catch {
    return null;
  }
}

/** What `preview` printed, checked; null if it isn't an answer the
 *  program gives. */
export function parsePreview(output: string): RawPreview | null {
  try {
    const answer = oneObject(output);
    const width = number(answer.width, MAX_SIDE, { whole: true });
    const height = number(answer.height, MAX_SIDE, { whole: true });
    const bytes = number(answer.bytes, MAX_BYTES, { whole: true });
    const turn = orientation(answer.orientation) ?? 1;
    if (width === null || height === null || bytes === null) return null;
    if (width * height > MAX_RAW_PIXELS) return null;
    return { width, height, orientation: turn, bytes };
  } catch {
    return null;
  }
}

/**
 * What `render` printed, checked: the picture's size, if it says, or null
 * if it says nothing of it; undefined if it isn't an answer the program
 * gives. The TIFF it wrote is checked on its own, whatever this says.
 */
export function parseRender(
  output: string,
): { width: number; height: number } | null | undefined {
  if (output.trim() === '') return null;
  try {
    const answer = oneObject(output);
    const width = number(answer.width, MAX_SIDE, { whole: true });
    const height = number(answer.height, MAX_SIDE, { whole: true });
    if (width === null && height === null) return null;
    if (width === null || height === null) return undefined;
    if (width * height > MAX_RAW_PIXELS) return undefined;
    return { width, height };
  } catch {
    return undefined;
  }
}
