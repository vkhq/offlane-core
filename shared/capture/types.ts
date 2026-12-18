// SPDX-License-Identifier: GPL-3.0-or-later
// Captures: an area, a window or a screen taken as a picture, kept in
// Offlane's own folder until the person saves it or sends it on, and
// deleted after seven days if they don't. What a capture is on the wire,
// what may be asked for, and every decision about them that needs no disk
// or screen: which are old enough to go, where an area lies and how many
// pixels it makes. Pages are given a capture's id, never its file.
//
// Pure: no Electron, Node or React here.

/** Told to those holding the launcher scope as each capture is taken,
 *  with the capture as it is listed. */
export const CAPTURE_TOPIC = 'capture:taken';

/** A picture, or a screen recording. */
export type CaptureKind = 'picture' | 'recording';

/** What a picture was taken of: an area (picked now, picked last time, or
 *  scrolled through), a window, or a whole screen. */
export type CaptureTaken = 'area' | 'window' | 'screen';

/** A capture as it is listed: never its file. `width` and `height` are in
 *  pixels; `scale` is pixels per point of the screen it was taken on (2 on
 *  a Retina display, 1 on most others). `app` is the name of the app it
 *  shows, where that is known; `taken` what it was taken of, where that is
 *  known (a picture taken by an older Offlane says nothing of it); `at`
 *  when it was taken, in ms since 1970.
 *  A recording says how long it lasts, in `seconds`, where that is known,
 *  and is `noted` where the pointer, clicks and shortcuts were noted as it
 *  was made, so they can be shown on it afterwards. */
export interface Capture {
  id: string;
  kind: CaptureKind;
  width: number;
  height: number;
  scale: number;
  app?: string;
  taken?: CaptureTaken;
  at: number;
  seconds?: number;
  noted?: true;
}

/** What a capture is kept as: the same, with its file's name in the
 *  capture folder. Never sent to a page. */
export interface CaptureRecord extends Capture {
  file: string;
}

/** What can be taken: an area the person picks, a window they click, the
 *  screen the pointer is on, the area picked last, again, or an area the
 *  person picks and then scrolls, taken as one long picture. */
export type CaptureTarget =
  | 'area'
  | 'window'
  | 'screen'
  | 'last-area'
  | 'scrolling';

export const CAPTURE_TARGETS: readonly CaptureTarget[] = [
  'area',
  'window',
  'screen',
  'last-area',
  'scrolling',
];

export const isCaptureTarget = (value: unknown): value is CaptureTarget =>
  typeof value === 'string' &&
  (CAPTURE_TARGETS as readonly string[]).includes(value);

/** What a capture of `target` is taken of: the area picked last, and the
 *  area a scrolling capture scrolls through, are areas as any other. */
export function takenOf(target: CaptureTarget): CaptureTaken {
  return target === 'window' || target === 'screen' ? target : 'area';
}

const isCaptureTaken = (value: unknown): value is CaptureTaken =>
  value === 'area' || value === 'window' || value === 'screen';

/** How long a capture nobody saved is kept. */
export const CAPTURE_KEEP_MS = 7 * 24 * 60 * 60_000;

/** How often the capture folder is looked through for captures to delete,
 *  besides at start. */
export const CAPTURE_SWEEP_MS = 6 * 60 * 60_000;

/** The most captures kept at once; past it, the oldest go first. */
export const MAX_CAPTURES = 500;

/** The waits that can be chosen before a capture is taken, in seconds. */
export const CAPTURE_DELAYS = [0, 3, 5, 10] as const;
export type CaptureDelay = (typeof CAPTURE_DELAYS)[number];

/** What the person chose for captures taken from the launcher and by
 *  hotkey: how long to wait first, and whether a window keeps its
 *  shadow. */
export interface CaptureOptions {
  delay: CaptureDelay;
  shadow: boolean;
}

export const DEFAULT_CAPTURE_OPTIONS: CaptureOptions = {
  delay: 0,
  shadow: true,
};

export const isCaptureDelay = (value: unknown): value is CaptureDelay =>
  typeof value === 'number' &&
  (CAPTURE_DELAYS as readonly number[]).includes(value);

/** Options as stored or sent, each field checked; what is missing or wrong
 *  is the default's. */
export function captureOptionsOf(raw: unknown): CaptureOptions {
  const given = isObject(raw) ? raw : {};
  return {
    delay: isCaptureDelay(given.delay)
      ? given.delay
      : DEFAULT_CAPTURE_OPTIONS.delay,
    shadow:
      typeof given.shadow === 'boolean'
        ? given.shadow
        : DEFAULT_CAPTURE_OPTIONS.shadow,
  };
}

/** [x, y, width, height] in points, from a display's top left. */
export type Rect = [number, number, number, number];

/** An area of one display: which display, as macOS numbers it, and where
 *  on it. An area never spans two displays, as each may have its own
 *  sharpness. */
export interface Area {
  display: number;
  rect: Rect;
}

/** The largest side of a display, in points, believed: far past any made. */
const MAX_POINTS = 32_768;

/** The smallest side of an area worth taking, in points: anything smaller
 *  is a click, not a drag. */
export const MIN_AREA_POINTS = 4;

/**
 * An area as the helper picked it or as it was kept, checked: a display
 * number, and a rect of whole points with both sides at least
 * MIN_AREA_POINTS, inside the display's own size where that is given.
 * Null for anything else.
 */
export function checkArea(
  raw: unknown,
  bounds?: { width: number; height: number },
): Area | null {
  if (!isObject(raw)) return null;
  const { display, rect } = raw;
  if (!Number.isSafeInteger(display) || (display as number) < 0) return null;
  if ((display as number) > 0xffff_ffff) return null;
  if (!Array.isArray(rect) || rect.length !== 4) return null;
  if (!rect.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    return null;
  }
  const [x, y, width, height] = (rect as number[]).map(Math.round);
  if (x < 0 || y < 0 || width < MIN_AREA_POINTS || height < MIN_AREA_POINTS) {
    return null;
  }
  const most = bounds ?? { width: MAX_POINTS, height: MAX_POINTS };
  if (x + width > most.width || y + height > most.height) return null;
  return { display: display as number, rect: [x, y, width, height] };
}

/** The most pixels per point a display is believed to have. */
export const MAX_SCALE = 4;

/** The pixels an area of `rect` makes at `scale`: each side rounded, as
 *  the helper sizes the picture it asks macOS for. */
export function pixelsOf(
  rect: Rect,
  scale: number,
): { width: number; height: number } {
  return {
    width: Math.round(rect[2] * scale),
    height: Math.round(rect[3] * scale),
  };
}

/** A capture's id: a random UUID, as the store makes them. */
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const isCaptureId = (value: unknown): value is string =>
  typeof value === 'string' && ID.test(value);

/** A capture's file in the capture folder: named by its id alone, so no
 *  name from a window's title or an app ever reaches the disk. */
export const captureFileName = (id: string, kind: CaptureKind = 'picture') =>
  `${id}.${kind === 'picture' ? 'png' : 'mov'}`;

/** The most characters of an app's name kept. */
const MAX_APP = 200;

/** A capture as listed, from its record: without its file. */
export function captureOf(record: CaptureRecord): Capture {
  const { file: _file, ...capture } = record;
  return capture;
}

/** A kept record, checked as the store reads it back: one that doesn't fit
 *  is dropped, and its file then deleted as left over. */
export function checkRecord(raw: unknown): CaptureRecord | null {
  if (!isObject(raw)) return null;
  const { id, kind, width, height, scale, app, taken, at, file } = raw;
  const { seconds, noted } = raw;
  if (!isCaptureId(id)) return null;
  if (kind !== 'picture' && kind !== 'recording') return null;
  if (file !== captureFileName(id, kind)) return null;
  if (!isSide(width) || !isSide(height)) return null;
  if (typeof scale !== 'number' || !(scale > 0) || scale > MAX_SCALE) {
    return null;
  }
  if (!Number.isSafeInteger(at) || (at as number) < 0) return null;
  if (app !== undefined && (typeof app !== 'string' || app.length > MAX_APP)) {
    return null;
  }
  const lasts =
    kind === 'recording' &&
    typeof seconds === 'number' &&
    seconds >= 0 &&
    seconds <= MAX_SECONDS;
  return {
    id,
    kind,
    width: width as number,
    height: height as number,
    scale,
    ...(typeof app === 'string' && app !== '' && { app }),
    // Missing in a record kept before it was noted, and left out where it
    // isn't one known: either way the capture itself is as good, and is
    // kept, not dropped with its picture.
    ...(isCaptureTaken(taken) && { taken }),
    at: at as number,
    ...(lasts && { seconds }),
    ...(kind === 'recording' && noted === true && { noted }),
    file,
  };
}

/** The longest a recording is believed to last, in seconds. */
const MAX_SECONDS = 4 * 60 * 60;

/** A side of a picture in pixels. */
const isSide = (value: unknown) =>
  Number.isSafeInteger(value) &&
  (value as number) >= 1 &&
  (value as number) <= MAX_POINTS * MAX_SCALE;

/** An app's name as the helper said it, made safe to keep and show: no
 *  control characters, and not too long. Undefined for none. */
export function appNameOf(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const plain = raw
    .replace(/\p{Cc}/gu, '')
    .trim()
    .slice(0, MAX_APP);
  return plain === '' ? undefined : plain;
}

/**
 * Which records are to be deleted at `now`: those older than seven days,
 * those taken in the future by a clock set back (kept no longer than
 * seven days from now), and, past MAX_CAPTURES, the oldest. Returns the ids,
 * oldest first.
 */
export function expiredCaptures(
  records: readonly Pick<CaptureRecord, 'id' | 'at'>[],
  now: number,
): string[] {
  const byAge = [...records].sort((a, b) => a.at - b.at);
  const gone = new Set<string>();
  for (const record of byAge) {
    const age = now - record.at;
    if (age >= CAPTURE_KEEP_MS || age < -CAPTURE_KEEP_MS) gone.add(record.id);
  }
  const left = byAge.filter((record) => !gone.has(record.id));
  for (const record of left.slice(0, Math.max(0, left.length - MAX_CAPTURES))) {
    gone.add(record.id);
  }
  return byAge.filter((record) => gone.has(record.id)).map(({ id }) => id);
}

/** The launcher's commands, each of which can be given a hotkey. */
export const CAPTURE_COMMANDS = [
  {
    id: 'command:capture-area',
    title: 'Capture Area',
    keywords: ['screenshot', 'screen shot', 'snip', 'grab', 'region'],
  },
  {
    id: 'command:capture-window',
    title: 'Capture Window',
    keywords: ['screenshot', 'screen shot', 'snip', 'grab', 'app'],
  },
  {
    id: 'command:capture-screen',
    title: 'Capture Screen',
    keywords: ['screenshot', 'screen shot', 'grab', 'whole screen', 'display'],
  },
  {
    id: 'command:capture-last-area',
    title: 'Capture Last Area Again',
    keywords: ['screenshot', 'screen shot', 'same area', 'repeat', 'again'],
  },
  {
    id: 'command:capture-scrolling-area',
    title: 'Capture Scrolling Area',
    keywords: ['screenshot', 'long', 'full page', 'scroll', 'whole page'],
  },
] as const;

const COMMAND_TARGETS: Record<string, CaptureTarget> = {
  'command:capture-area': 'area',
  'command:capture-window': 'window',
  'command:capture-screen': 'screen',
  'command:capture-last-area': 'last-area',
  'command:capture-scrolling-area': 'scrolling',
};

/** What a launcher command takes, or null for one that isn't a
 *  capture's. */
export const captureTargetOf = (commandId: string): CaptureTarget | null =>
  Object.hasOwn(COMMAND_TARGETS, commandId) ? COMMAND_TARGETS[commandId] : null;

/** What the person is told where a capture couldn't be taken. Short, with
 *  no path or key. */
export const CAPTURE_WORDS = {
  allow: 'Allow Offlane in Screen Recording, then try again',
  busy: 'A capture is under way already',
  noArea: 'No area has been captured yet',
  failed: 'The capture couldn’t be taken',
  tooOld: 'Captures need macOS 14 or later',
  gone: 'That capture isn’t there any more',
} as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
