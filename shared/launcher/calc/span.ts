// SPDX-License-Identifier: GPL-3.0-or-later
// Lengths of time added up: "3h 20m + 45m" is 4 h 5 min, where the maths
// engine would say 4.0833 hours. Text in, text out, without the engine. No
// imports, so main, the launcher page and the unit tests all load it.

/** Lengths of time, added up. */
export interface SpanSum {
  seconds: number;
  /** Whether days were typed: 30 hours stay hours unless they were. */
  days: boolean;
  /** For people: what it was read as. */
  expression: string;
}

const MINUTE = 60;
const HOUR = 3600;
const DAY = 86_400;

/** Each unit's seconds and label, by the names it goes by. "m" is here as
 *  minutes, and is metres unless another unit of time is beside it. */
const UNITS: [RegExp, seconds: number, label: string][] = [
  [/^(?:s|secs?|seconds?)$/, 1, 's'],
  [/^(?:m|mins?|minutes?)$/, MINUTE, 'min'],
  [/^(?:h|hrs?|hours?)$/, HOUR, 'h'],
  [/^(?:d|days?)$/, DAY, 'day'],
  [/^(?:wks?|weeks?)$/, 7 * DAY, 'week'],
];

/** More than anyone adds up: a thousand years. */
const MAX_SECONDS = 1000 * 365 * DAY;

type Token =
  | { kind: 'number'; value: number; text: string }
  | { kind: 'unit'; seconds: number; label: string; word: string }
  | { kind: 'op'; text: '+' | '-' | '*' | '/' };

const TOKEN = /\s*(?:(\d+(?:\.\d+)?|\.\d+)|([a-z]+)|([-+*/]))/y;

function split(text: string): Token[] | null {
  const tokens: Token[] = [];
  let at = 0;
  while (at < text.length) {
    TOKEN.lastIndex = at;
    const match = TOKEN.exec(text);
    if (!match) return null;
    const [, number, word, op] = match;
    if (number) {
      tokens.push({ kind: 'number', value: Number(number), text: number });
    } else if (word === 'x') {
      tokens.push({ kind: 'op', text: '*' });
    } else if (word === 'and') {
      // "1 hour and 15 min": nothing but a breath.
    } else if (word) {
      const unit = UNITS.find(([pattern]) => pattern.test(word));
      if (!unit) return null;
      tokens.push({ kind: 'unit', seconds: unit[1], label: unit[2], word });
    } else {
      tokens.push({ kind: 'op', text: op as '+' | '-' | '*' | '/' });
    }
    at = TOKEN.lastIndex;
  }
  return tokens;
}

const count = (text: string, label: string) =>
  label === 'day' || label === 'week'
    ? `${text} ${label}${text === '1' ? '' : 's'}`
    : `${text} ${label}`;

/**
 * Reads lengths of time with sums between them: "3h 20m + 45m", "1h 30m x 3",
 * "2 days - 5 hours". Numbers are plain by now, a point for the decimal.
 * Null for anything else, a lone length of time included: there is nothing
 * to work out in one.
 */
export function readSpanSum(input: string): SpanSum | null {
  const text = input
    .trim()
    .toLowerCase()
    .replace(/^=+\s*/, '')
    .replace(/\s*[?=]$/, '')
    .replace(/[−–—]/g, '-')
    .replace(/[×∗⋅·]/g, '*')
    .replace(/÷/g, '/')
    .replace(/\bplus\b/g, '+')
    .replace(/\bminus\b/g, '-')
    .replace(/\b(?:times|multiplied by)\b/g, '*')
    .replace(/\bdivided by\b/g, '/')
    .replace(/,(?=\s)/g, ' ');
  const tokens = split(text);
  if (!tokens || !tokens.some(({ kind }) => kind === 'op')) return null;
  // "20m + 45m" is metres: minutes need a unit of time that is nothing else.
  const timely = tokens.some(
    (token) => token.kind === 'unit' && token.word !== 'm',
  );
  if (!timely) return null;

  let at = 0;
  const said: string[] = [];
  /** "3h 20m": amounts side by side, as one. */
  const span = (): number | null => {
    let seconds = 0;
    const parts: string[] = [];
    for (;;) {
      const [amount, unit] = [tokens[at], tokens[at + 1]];
      if (amount?.kind !== 'number' || unit?.kind !== 'unit') break;
      seconds += amount.value * unit.seconds;
      parts.push(count(amount.text, unit.label));
      at += 2;
    }
    if (parts.length === 0) return null;
    said.push(parts.join(' '));
    return seconds;
  };
  /** A length of time, some number of times over or shared out. */
  const term = (): number | null => {
    let seconds: number | null;
    const [first, second] = [tokens[at], tokens[at + 1]];
    if (first?.kind === 'number' && second?.kind === 'op') {
      // "3 x 1h 30m"
      if (second.text !== '*') return null;
      at += 2;
      said.push(first.text, '×');
      const each = span();
      seconds = each === null ? null : first.value * each;
    } else seconds = span();
    while (seconds !== null) {
      const [op, by] = [tokens[at], tokens[at + 1]];
      if (op?.kind !== 'op' || (op.text !== '*' && op.text !== '/')) break;
      // A length of time times another is no length of time.
      if (by?.kind !== 'number' || tokens[at + 2]?.kind === 'unit') return null;
      if (op.text === '/' && by.value === 0) return null;
      seconds = op.text === '*' ? seconds * by.value : seconds / by.value;
      said.push(op.text === '*' ? '×' : '÷', by.text);
      at += 2;
    }
    return seconds;
  };

  let total = term();
  while (total !== null && at < tokens.length) {
    const op = tokens[at];
    if (op.kind !== 'op' || (op.text !== '+' && op.text !== '-')) return null;
    at += 1;
    said.push(op.text === '+' ? '+' : '−');
    const next = term();
    total = next === null ? null : total + (op.text === '+' ? next : -next);
  }
  if (total === null || !(Math.abs(total) <= MAX_SECONDS)) return null;
  return {
    seconds: total,
    days: tokens.some((token) => token.kind === 'unit' && token.seconds >= DAY),
    expression: said.join(' '),
  };
}

/** A length of time as it is shown: "4 h 5 min", "2 days 8 h", "−15 min".
 *  Seconds are shown only where there are some. */
export function writeSpan(
  { seconds, days }: Pick<SpanSum, 'seconds' | 'days'>,
  decimal = '.',
): string {
  // To the millisecond, which is finer than anything typed.
  let rest = Math.round(Math.abs(seconds) * 1000) / 1000;
  const take = (size: number) => {
    const whole = Math.floor(rest / size);
    rest = Math.round((rest - whole * size) * 1000) / 1000;
    return whole;
  };
  const parts: string[] = [];
  const whole = days ? take(DAY) : 0;
  if (whole) parts.push(count(String(whole), 'day'));
  const hours = take(HOUR);
  if (hours) parts.push(`${hours} h`);
  const minutes = take(MINUTE);
  if (minutes) parts.push(`${minutes} min`);
  if (rest) parts.push(`${String(rest).replace('.', decimal)} s`);
  if (parts.length === 0) return '0 min';
  return (seconds < 0 ? '−' : '') + parts.join(' ');
}
