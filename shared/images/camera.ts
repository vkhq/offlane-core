// SPDX-License-Identifier: GPL-3.0-or-later
// A photo's camera and exposure in words, from the details a camera writes
// (EXIF, or what the camera RAW reader says of a RAW file): "Canon EOS R5",
// "1/250 s · f/4 · ISO 400". The words come from the file, so they are
// cleaned of anything that can't be shown or put in a file name, and kept
// short.
//
// Pure: no Electron, Node or React imports.

/** The most characters a camera's or lens's name is given. */
export const MAX_NAME = 64;

/** Control characters, and the line and paragraph separators. */
const UNSHOWN =
  // oxlint-disable-next-line no-control-regex
  /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu;

/** Text from a file as it can be shown: without what can't be seen or
 *  would turn the line round, its spaces made one, and no longer than
 *  MAX_NAME; null if nothing is left. */
export function shownText(text: string | null | undefined): string | null {
  if (typeof text !== 'string') return null;
  const clean = text.replace(UNSHOWN, ' ').replace(/\s+/gu, ' ').trim();
  if (clean === '') return null;
  const chars = [...clean];
  return chars.length > MAX_NAME
    ? `${chars
        .slice(0, MAX_NAME - 1)
        .join('')
        .trimEnd()}…`
    : clean;
}

/**
 * A camera's name as people say it, from its maker and model: the model
 * alone where it already starts with the maker's name ("Canon EOS R5"),
 * else the maker's first word before it ("SONY ILCE-7M4", "NIKON Z 8",
 * "Apple iPhone 15 Pro"). Null when neither is known.
 */
export function cameraName(
  make: string | null | undefined,
  model: string | null | undefined,
): string | null {
  const maker = shownText(make);
  const named = shownText(model);
  if (!named) return maker;
  const first = maker?.split(' ')[0];
  if (!first || named.toLowerCase().startsWith(first.toLowerCase())) {
    return named;
  }
  return shownText(`${first} ${named}`);
}

/** A shutter speed as cameras show it: "1/250 s" under a second, "2 s" or
 *  "0.5 s" otherwise. */
export function shutterText(seconds: number): string {
  if (seconds < 0.3) return `1/${Math.round(1 / seconds)} s`;
  const rounded =
    seconds < 10 ? Math.round(seconds * 10) / 10 : Math.round(seconds);
  return `${rounded} s`;
}

/** An f-number as cameras show it: "f/4", "f/2.8". */
export const apertureText = (fNumber: number) =>
  `f/${Math.round(fNumber * 10) / 10}`;

/** The exposure, of what is known: "1/250 s · f/4 · ISO 400"; null if
 *  nothing is. */
export function exposureText({
  shutter,
  aperture,
  iso,
}: {
  shutter?: number | null;
  aperture?: number | null;
  iso?: number | null;
}): string | null {
  const parts = [
    shutter && shutter > 0 && shutterText(shutter),
    aperture && aperture > 0 && apertureText(aperture),
    iso && iso > 0 && `ISO ${Math.round(iso)}`,
  ].filter((part): part is string => !!part);
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** A picture's size in megapixels, as cameras are sold: "45 MP", "12.2 MP"
 *  below 20. */
export function megapixelsText(width: number, height: number): string {
  const mp = (width * height) / 1_000_000;
  return `${mp < 20 ? Math.round(mp * 10) / 10 : Math.round(mp)} MP`;
}

const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

/** When a photo was taken, by the camera's own clock ("2026-12-12T09:30:05"),
 *  as a day: "12 Dec 2026". Null for anything that isn't such a time. */
export function takenText(taken: string | null | undefined): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}$/.exec(taken ?? '');
  if (!match) return null;
  const month = MONTHS[Number(match[2]) - 1];
  return month ? `${Number(match[3])} ${month} ${match[1]}` : null;
}
