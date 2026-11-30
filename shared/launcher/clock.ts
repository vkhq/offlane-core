// Clock time in a time zone, and calendar days. A time is worked with as what
// clocks read ("wall time"), kept as if it were UTC. No Electron, Node or
// React imports, so main, the launcher page and the unit tests all load it.

export const DAY = 86_400_000;

/** A calendar day, as the UTC midnight that starts it. */
export type Day = number;

/** What clocks in a zone read at a moment, as if it were UTC. */
export function wallTime(at: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    calendar: 'gregory',
    numberingSystem: 'latn',
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(at);
  const get = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value);
  return Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
}

/** When clocks in a zone read `wall`. */
export function momentOf(wall: number, timeZone: string): number {
  // Twice: the zone's offset may differ between the guess and the answer.
  let at = wall;
  for (let pass = 0; pass < 2; pass += 1) {
    at += wall - wallTime(at, timeZone);
  }
  return at;
}

/** A wall time as the locale writes it, in Latin digits; or only the first
 *  `part` of it ("month"). */
export function formatWall(
  wall: number,
  locale: string | undefined,
  options: Intl.DateTimeFormatOptions,
  part?: Intl.DateTimeFormatPartTypes,
): string {
  const all = {
    ...options,
    timeZone: 'UTC',
    calendar: 'gregory',
    numberingSystem: 'latn',
  };
  let format;
  try {
    format = new Intl.DateTimeFormat(locale, all);
  } catch {
    format = new Intl.DateTimeFormat('en-US', all);
  }
  const text = part
    ? (format.formatToParts(wall).find(({ type }) => type === part)?.value ??
      '')
    : format.format(wall);
  // Plain spaces: what is copied is pasted anywhere.
  return text.replace(/\s/g, ' ');
}

/** A day some months on, or its month's last if it hasn't that many. */
export function addMonths(day: Day, months: number): Day {
  const from = new Date(day);
  const month = from.getUTCMonth() + months;
  const last = new Date(
    Date.UTC(from.getUTCFullYear(), month + 1, 0),
  ).getUTCDate();
  return Date.UTC(
    from.getUTCFullYear(),
    month,
    Math.min(from.getUTCDate(), last),
  );
}
