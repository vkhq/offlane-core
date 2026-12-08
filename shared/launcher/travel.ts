// SPDX-License-Identifier: GPL-3.0-or-later
// Travel time in the launcher: "drive to Heathrow" typed in the search gives
// a row that opens a view with how long the journey takes, asked of Apple
// Maps through the Mac helper. What is read from what is typed, how an
// answer is written and what is said when there is none are decided here;
// asking is main's. No Electron, Node or React imports, so every face, main
// and the unit tests load it.
import { type NumberStyle, writeNumber } from './calc/numbers';

/** How the journey is made: by car, on foot, or by public transport. */
export type TravelMode = 'car' | 'walk' | 'transit';

export const TRAVEL_MODES: readonly TravelMode[] = ['car', 'walk', 'transit'];

export const isTravelMode = (value: unknown): value is TravelMode =>
  TRAVEL_MODES.includes(value as TravelMode);

/** A journey to ask about. `from` is null for from where the Mac is. */
export interface TravelQuestion {
  mode: TravelMode;
  from: string | null;
  to: string;
}

/** The longest place name read, in characters. */
export const MAX_PLACE = 200;

/** What the view's filter is called, and each of its choices. */
export const TRAVEL_BY_LABEL = 'By';
export const TRAVEL_MODE_LABELS: Record<TravelMode, string> = {
  car: 'Car',
  walk: 'On Foot',
  transit: 'Public Transport',
};

/** The words that name each way of travelling, as typed. */
const MODE_WORDS: Record<string, TravelMode> = {
  drive: 'car',
  driving: 'car',
  car: 'car',
  walk: 'walk',
  walking: 'walk',
  foot: 'walk',
  transit: 'transit',
  train: 'transit',
  bus: 'transit',
  tube: 'transit',
  subway: 'transit',
  metro: 'transit',
};

/** The words that say "from where the Mac is". */
const HERE = new Set(['here', 'my location', 'current location']);

// Control characters and line breaks: no place has them.
const CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;

/** A place as typed, made tidy: null for one that can't be a place. */
function placeOf(text: string): string | null {
  const place = text.trim().replace(/\s+/g, ' ');
  if (place === '' || place.length > MAX_PLACE || CONTROL.test(place)) {
    return null;
  }
  return place;
}

/** Where from, as typed: null for here, undefined for no place at all. */
function fromOf(text: string | undefined): string | null | undefined {
  if (text === undefined) return null;
  const place = placeOf(text);
  if (place === null) return undefined;
  return HERE.has(place.toLowerCase()) ? null : place;
}

function question(
  mode: TravelMode | undefined,
  from: string | undefined,
  to: string,
): TravelQuestion | null {
  const start = fromOf(from);
  const end = placeOf(to);
  if (!mode || start === undefined || end === null) return null;
  if (HERE.has(end.toLowerCase())) return null;
  return { mode, from: start, to: end };
}

const WORDS = Object.keys(MODE_WORDS).join('|');
// "drive to Heathrow", "walk from the station to the British Museum", "how
// long to drive to Leeds".
const LEADING = new RegExp(
  `^(?:how long (?:does it take )?(?:to )?)?(${WORDS})\\s+(?:from\\s+(.+?)\\s+)?to\\s+(.+)$`,
  'i',
);
// "travel time to Heathrow", "travel time from Leeds to York by train".
const ASKED = new RegExp(
  `^(?:travel time|journey time|directions)\\s+(?:from\\s+(.+?)\\s+)?to\\s+(.+?)(?:\\s+(?:by|on)\\s+(${WORDS}))?$`,
  'i',
);
// "Leeds to York by car", "from Leeds to York on foot".
const TRAILING = new RegExp(
  `^(?:from\\s+)?(.+?)\\s+to\\s+(.+?)\\s+(?:by|on)\\s+(${WORDS})$`,
  'i',
);

/**
 * The journey asked about in what is typed in the launcher's search, or
 * null where it asks about none. Only a few plain shapes are read, so that
 * nothing else typed is taken for one.
 */
export function readTravel(input: string): TravelQuestion | null {
  const text = input.trim();
  if (text.length > 2 * MAX_PLACE + 40) return null;
  const mode = (word: string | undefined) =>
    word === undefined ? undefined : MODE_WORDS[word.toLowerCase()];
  const leading = LEADING.exec(text);
  if (leading) return question(mode(leading[1]), leading[2], leading[3]);
  const asked = ASKED.exec(text);
  if (asked) {
    return question(
      asked[3] === undefined ? 'car' : mode(asked[3]),
      asked[1],
      asked[2],
    );
  }
  const trailing = TRAILING.exec(text);
  if (trailing) return question(mode(trailing[3]), trailing[1], trailing[2]);
  return null;
}

/**
 * The places held in the view's own field: "Heathrow", or "from Leeds to
 * York". Without "from" first, all of it is where to; null for nothing.
 */
export function readPlaces(
  text: string,
): Pick<TravelQuestion, 'from' | 'to'> | null {
  const both = /^from\s+(.+?)\s+to\s+(.+)$/i.exec(text.trim());
  const from = both ? fromOf(both[1]) : null;
  const to = placeOf(both ? both[2] : text);
  if (from === undefined || to === null || HERE.has(to.toLowerCase())) {
    return null;
  }
  return { from, to };
}

/** The view's field for a journey: what readPlaces reads back. */
export const placesText = ({ from, to }: Pick<TravelQuestion, 'from' | 'to'>) =>
  from === null ? to : `from ${from} to ${to}`;

/** A journey's key: one answer is kept for each. */
export const travelKey = ({ mode, from, to }: TravelQuestion) =>
  `${mode}\n${(from ?? '').toLowerCase()}\n${to.toLowerCase()}`;

const VERB: Record<TravelMode, string> = {
  car: 'Drive',
  walk: 'Walk',
  transit: 'Public Transport',
};

/** The row offered in the search: "Drive to Heathrow". */
export function travelRowTitle({ mode, from, to }: TravelQuestion): string {
  return from === null
    ? `${VERB[mode]} to ${to}`
    : `${VERB[mode]} from ${from} to ${to}`;
}

const BY: Record<TravelMode, string> = {
  car: 'by car',
  walk: 'on foot',
  transit: 'by public transport',
};

/** How long a journey takes, in whole minutes: "1 h 5 min", "2 d 3 h". A
 *  journey of under a minute is said to take one. */
export function writeDuration(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const left = minutes % 60;
    return left === 0 ? `${hours} h` : `${hours} h ${left} min`;
  }
  const days = Math.floor(hours / 24);
  const left = hours % 24;
  return left === 0 ? `${days} d` : `${days} d ${left} h`;
}

/** The regions whose roads are measured in miles. */
const MILES = new Set(['US', 'GB', 'LR', 'MM']);

/** Whether a locale measures roads in miles. */
export function usesMiles(locale: string | undefined): boolean {
  if (!locale) return false;
  try {
    const region = new Intl.Locale(locale).maximize().region;
    return region !== undefined && MILES.has(region);
  } catch {
    return false;
  }
}

/** How far a journey is: "24.1 km", "850 m", "15 mi". */
export function writeDistance(
  metres: number,
  locale: string | undefined,
  numbers: NumberStyle,
): string {
  const write = (value: number, places: number) =>
    writeNumber(value, numbers, { maximumFractionDigits: places });
  if (usesMiles(locale)) {
    const miles = metres / 1609.344;
    return `${write(Math.max(miles, 0.1), miles < 10 ? 1 : 0)} mi`;
  }
  if (metres < 1000) return `${write(Math.round(metres / 10) * 10, 0)} m`;
  const km = metres / 1000;
  return `${write(km, km < 10 ? 1 : 0)} km`;
}

/** What Apple Maps answered: a journey, or why there is none. */
export type TravelAnswer =
  | {
      status: 'found';
      seconds: number;
      metres: number;
      /** The places as Maps knows them. */
      from: string;
      to: string;
    }
  /** No place of that name was found: which end. */
  | { status: 'no-place'; end: 'from' | 'to' }
  /** Both were found, with no way between them this way. */
  | { status: 'no-route' }
  /** From here, where macOS won't say where the Mac is. */
  | { status: 'no-location' };

/** The answer's title: "38 min by car". */
export const travelTitle = (
  answer: Extract<TravelAnswer, { status: 'found' }>,
  mode: TravelMode,
) => `${writeDuration(answer.seconds)} ${BY[mode]}`;

/** Why there is no answer, in a plain sentence. */
export function travelProblem(
  answer: Exclude<TravelAnswer, { status: 'found' }>,
  journey: TravelQuestion,
): string {
  switch (answer.status) {
    case 'no-place':
      return `Maps found no place called “${answer.end === 'from' ? journey.from : journey.to}”.`;
    case 'no-route':
      return `Maps found no way there ${BY[journey.mode]}.`;
    case 'no-location':
      return 'Offlane can’t tell where this Mac is. Allow Location Services for Offlane in System Settings › Privacy & Security, or type where from: “from Leeds to York”.';
  }
}

/** What is said when Maps couldn't be asked: offline, say. */
export const TRAVEL_FAILED =
  'The travel time couldn’t be found. Check you are online, then try again.';

/** What is said where nothing can ask Maps. */
export const TRAVEL_NOT_HERE = 'Travel time can’t be found on this Mac.';

/** The wait after typing in the view before Maps is asked, in ms. */
export const TRAVEL_WAIT_MS = 600;

/** How long an answer is kept for the same journey, in ms: traffic changes. */
export const TRAVEL_KEPT_MS = 5 * 60_000;

/** The most answers kept at once. */
export const MAX_TRAVEL_KEPT = 20;

const FLAG: Record<TravelMode, string> = { car: 'd', walk: 'w', transit: 'r' };

/** The journey in the Maps app: from here where no start is given. */
export function mapsLink({ mode, from, to }: TravelQuestion): string {
  const query = new URLSearchParams();
  if (from !== null) query.set('saddr', from);
  query.set('daddr', to);
  query.set('dirflg', FLAG[mode]);
  return `maps://?${query.toString()}`;
}

/** The row's item id in the search, and in the view. */
export const TRAVEL_ROW_ID = 'travel:typed';
export const TRAVEL_ANSWER_ID = 'travel:answer';

/** Whether an item id is one of travel time's. */
export const isTravelId = (id: string) =>
  id === TRAVEL_ROW_ID || id === TRAVEL_ANSWER_ID;
