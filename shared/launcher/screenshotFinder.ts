// SPDX-License-Identifier: GPL-3.0-or-later
// Screenshot Finder's screen, as the core decides it: a grid of the
// screenshots and screen recordings found, newest first under how long ago
// they were taken, the choices its filter offers and the times each one
// means, what its keys do, and which old ones Clear Out Old Screenshots
// moves to the Trash. The faces only draw what this gives. No Electron,
// Node or React imports.
import type {
  CaptureItem,
  CaptureKind,
  FoundCapture,
  KnownCapture,
} from './screenshots';
import type { ActionId } from './types';
import type { GridCell, GridKey, GridSection, ViewFilter } from './views';

export const SCREENSHOT_FINDER_COMMAND = {
  id: 'command:screenshot-finder',
  title: 'Screenshot Finder',
  keywords: [
    'screenshots',
    'screen recordings',
    'capture',
    'text in picture',
    'screen grab',
  ],
} as const;

export const CLEAR_OUT_COMMAND = {
  id: 'command:clear-out-screenshots',
  title: 'Clear Out Old Screenshots',
  keywords: ['delete', 'trash', 'tidy', 'clean up', 'remove', 'old captures'],
} as const;

/** How many thumbnails are in each row of the grid. */
export const CAPTURE_COLUMNS = 4;

/** How many captures the grid asks the index for at a time. */
export const CAPTURE_PAGE = 120;

/** The most captures one grid shows, however often more are asked for: a
 *  grid of them, with the longest names, stays under what one answer on
 *  the socket may hold. Past it, a search or the filter narrows them. */
export const CAPTURE_MOST = 1800;

/** How tall a thumbnail is made, in pixels. */
export const CAPTURE_THUMBNAIL_PX = 144;

// ---- Times

const DAY_MS = 86_400_000;

/** The first moment of the day a time is in, by this Mac's clock. */
export function dayStart(time: number): number {
  const at = new Date(time);
  return new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
}

/**
 * The first moment of the week a time is in. `firstDay` is the day weeks
 * start on, as Date counts them (0 is Sunday); Monday where it isn't one.
 * Days are counted on the calendar, not in hours, so a week with a clock
 * change in it still starts at midnight.
 */
export function weekStart(time: number, firstDay = 1): number {
  const first =
    Number.isInteger(firstDay) && firstDay >= 0 && firstDay <= 6 ? firstDay : 1;
  const at = new Date(time);
  const back = (at.getDay() - first + 7) % 7;
  return new Date(
    at.getFullYear(),
    at.getMonth(),
    at.getDate() - back,
  ).getTime();
}

/** The day weeks start on where a language is spoken, as Date counts days
 *  (0 is Sunday); Monday where that can't be told. */
export function weekFirstDay(locale: string): number {
  try {
    const place = new Intl.Locale(locale) as Intl.Locale & {
      getWeekInfo?: () => { firstDay?: number };
      weekInfo?: { firstDay?: number };
    };
    // Counted from Monday as 1 to Sunday as 7.
    const day = (place.getWeekInfo?.() ?? place.weekInfo)?.firstDay;
    return typeof day === 'number' && day >= 1 && day <= 7 ? day % 7 : 1;
  } catch {
    return 1;
  }
}

/** How long ago a capture was taken, as the grid groups them. */
export type CaptureAge = 'today' | 'week' | 'older';

/** Which group a capture taken at `created` is in now. One with a time
 *  still to come (a clock put back) counts as today's. */
export function captureAge(
  created: number,
  now: number,
  firstDay = 1,
): CaptureAge {
  if (created >= dayStart(now)) return 'today';
  return created >= weekStart(now, firstDay) ? 'week' : 'older';
}

// ---- The filter

/** The filter's choices: every capture, those of a time, or of a kind. */
export const CAPTURE_FILTERS = [
  { value: 'all', label: 'All Screenshots' },
  { value: 'today', label: 'Today' },
  { value: 'week', label: 'This Week' },
  { value: 'older', label: 'Older' },
  { value: 'picture', label: 'Pictures' },
  { value: 'recording', label: 'Recordings' },
] as const;

export type CaptureFilter = (typeof CAPTURE_FILTERS)[number]['value'];

/** The choice of what to show (⌘P). */
export const captureFilter = (): ViewFilter => ({
  label: 'Show',
  options: CAPTURE_FILTERS.map((option) => ({ ...option })),
  value: 'all',
});

/** What a choice of the filter asks the index for. */
export interface CaptureBounds {
  kind?: CaptureKind;
  /** Taken at or after this time, and before that one. */
  since?: number;
  before?: number;
}

/**
 * What a filter's choice means now: Today is since midnight, This Week is
 * since the week began (today too), and Older is everything before this
 * week. Anything that isn't a choice shows all, as All Screenshots does.
 */
export function filterBounds(
  filter: string | undefined,
  now: number,
  firstDay = 1,
): CaptureBounds {
  switch (filter) {
    case 'today':
      return { since: dayStart(now) };
    case 'week':
      return { since: weekStart(now, firstDay) };
    case 'older':
      return { before: weekStart(now, firstDay) };
    case 'picture':
    case 'recording':
      return { kind: filter };
    default:
      return {};
  }
}

// ---- Cells

const PREFIX = 'capture:';

/** The cell at the end of a grid that has more to show. */
export const MORE_CAPTURES_ID = 'capture:more';

export const captureItemId = (id: number) => `${PREFIX}${id}`;

/** The capture an item id names, by the index's number for it, or "more"
 *  for the cell that shows more; null for any other id. Whether there is
 *  such a capture is for whoever holds the index to say. */
export function captureOf(itemId: unknown): number | 'more' | null {
  if (typeof itemId !== 'string' || !itemId.startsWith(PREFIX)) return null;
  if (itemId === MORE_CAPTURES_ID) return 'more';
  const digits = itemId.slice(PREFIX.length);
  if (!/^[1-9]\d{0,15}$/.test(digits)) return null;
  const id = Number(digits);
  return Number.isSafeInteger(id) ? id : null;
}

const PICTURE_PREFIX = 'capture-picture:';

/** The key a capture's thumbnail is asked for by. Its size is part of it,
 *  so that a file written again is drawn again. */
export const captureThumbnailKey = (item: Pick<CaptureItem, 'id' | 'size'>) =>
  `${PICTURE_PREFIX}${item.id}.${item.size}`;

/** The capture a thumbnail's key names; null for any other key. */
export function thumbnailOf(key: unknown): number | null {
  if (typeof key !== 'string') return null;
  const match = /^capture-picture:([1-9]\d{0,15})\.\d{1,16}$/.exec(key);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) ? id : null;
}

const AGE_TITLES: Record<CaptureAge, string> = {
  today: 'Today',
  week: 'Earlier This Week',
  older: 'Older',
};

const cellOf = (item: CaptureItem): GridCell => ({
  id: captureItemId(item.id),
  title: item.name,
  icon: { type: 'cached', key: captureThumbnailKey(item) },
});

/**
 * The grid's cells: the captures in the order given (newest first), under
 * how long ago each was taken, and a last cell that shows more where there
 * are more to show.
 */
export function captureSections(
  items: readonly CaptureItem[],
  now: number,
  firstDay = 1,
  more = false,
): GridSection[] {
  const sections: GridSection[] = [];
  let age: CaptureAge | null = null;
  for (const item of items) {
    const its = captureAge(item.created, now, firstDay);
    if (its !== age) {
      age = its;
      sections.push({ title: AGE_TITLES[its], cells: [] });
    }
    sections.at(-1)?.cells.push(cellOf(item));
  }
  if (more && sections.length > 0) {
    sections.push({
      cells: [{ id: MORE_CAPTURES_ID, title: 'Show More', glyph: '…' }],
    });
  }
  return sections;
}

/** What the grid says when it has no cells. */
export const NO_CAPTURES = 'No Screenshots Found';

/** What the grid's keys do to the selected thumbnail. */
export const CAPTURE_KEYS: readonly GridKey[] = [
  { keys: ['↵'], action: 'open', label: 'Open' },
  { keys: ['⌘', '↵'], action: 'reveal', label: 'Show in Finder' },
  { keys: ['⌘', 'C'], action: 'copy-file', label: 'Copy' },
  { keys: ['⌘', 'Y'], action: 'quick-look', label: 'Quick Look' },
];

/** What can be done to a capture, the first being what ↵ does; a tool it
 *  is sent to is offered beside these, one for each there is. */
export const CAPTURE_ACTIONS: readonly ActionId[] = [
  'open',
  'reveal',
  'quick-look',
  'copy-file',
];

/** The tools a capture can be sent to: those that make it smaller or into
 *  another format, for a picture and for a recording. */
export const CAPTURE_TOOLS: Record<CaptureKind, readonly string[]> = {
  picture: ['compress-images', 'convert-images'],
  recording: ['compress-video', 'convert-video'],
};

/** Every tool a capture of either kind can be sent to. */
export const ALL_CAPTURE_TOOLS: readonly string[] = [
  ...CAPTURE_TOOLS.picture,
  ...CAPTURE_TOOLS.recording,
];

// ---- Clearing out

/** How old a screenshot must be to be cleared out, to choose from. */
export const CLEAR_OUT_AGES = [
  { value: '7', label: '1 Week', days: 7 },
  { value: '30', label: '1 Month', days: 30 },
  { value: '90', label: '3 Months', days: 90 },
  { value: '180', label: '6 Months', days: 180 },
  { value: '365', label: '1 Year', days: 365 },
] as const;

/** The age chosen at first. */
export const CLEAR_OUT_DEFAULT = '30';

/** The time before which a capture is old enough, for a choice of age;
 *  null for anything that isn't one of the choices. */
export function clearOutBefore(age: unknown, now: number): number | null {
  const chosen = CLEAR_OUT_AGES.find(({ value }) => value === age);
  return chosen ? now - chosen.days * DAY_MS : null;
}

/**
 * The captures clearing out moves to the Trash: of those the index keeps,
 * which are all captures of the screen, the ones taken before `before`.
 * Screenshots only, unless recordings were asked for too. One with no
 * sensible time is never picked: how old it is can't be said.
 */
export function clearOutPicks(
  known: readonly KnownCapture[],
  before: number,
  recordings: boolean,
): KnownCapture[] {
  return known.filter(
    (one) =>
      Number.isFinite(one.created) &&
      one.created > 0 &&
      one.created < before &&
      (one.kind === 'picture' || (recordings && one.kind === 'recording')),
  );
}

/**
 * Whether the file at a capture's path is still the capture the index
 * keeps: the same kind, made at the same time, and not written since. A
 * file put there in its place is no screen capture, and is left alone.
 */
export const stillThatCapture = (
  known: KnownCapture,
  found: FoundCapture | null,
): boolean =>
  found !== null &&
  found.path === known.path &&
  found.kind === known.kind &&
  found.created === known.created &&
  found.modified === known.modified &&
  found.size === known.size;

/** How many there are, in words: "1 screenshot", "132 screenshots and
 *  recordings". */
export function capturesText(
  picks: readonly Pick<KnownCapture, 'kind'>[],
): string {
  const count = picks.length;
  const pictures = picks.filter(({ kind }) => kind === 'picture').length;
  const what =
    pictures === count
      ? count === 1
        ? 'screenshot'
        : 'screenshots'
      : pictures === 0
        ? count === 1
          ? 'recording'
          : 'recordings'
        : 'screenshots and recordings';
  return `${count.toLocaleString('en-GB')} ${what}`;
}

/** What is asked before any is moved: "Move 132 screenshots to the Trash?
 *  ↵ again". */
export const clearOutQuestion = (
  picks: readonly Pick<KnownCapture, 'kind'>[],
) => `Move ${capturesText(picks)} to the Trash? ↵ again`;

/** What is said once it is done: how many went, and how many couldn't. */
export function clearedOutText(moved: number, left: number): string {
  const went = moved === 1 ? '1 was' : `${moved.toLocaleString('en-GB')} were`;
  if (left === 0) return `${went} moved to the Trash.`;
  const stayed =
    left === 1
      ? '1 couldn’t be'
      : `${left.toLocaleString('en-GB')} couldn’t be`;
  return moved === 0
    ? `${stayed} moved to the Trash.`
    : `${went} moved to the Trash. ${stayed}.`;
}
