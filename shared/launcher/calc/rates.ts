// SPDX-License-Identifier: GPL-3.0-or-later
// The exchange rates the calculator converts money with: the European
// Central Bank's daily reference rates, each a currency's worth of one euro
// on the day they were set. Read here from the bank's XML and from the copy
// kept on disk, neither taken on trust, and never asked for more than once a
// day. No Electron, Node or React imports.

/** A day's rates. */
export interface Rates {
  /** The day the rates were set: "2026-12-04". */
  date: string;
  /** How much of each currency one euro is, by its three-letter code. The
   *  euro itself is not among them. */
  perEuro: Record<string, number>;
}

/** Where the day's rates are published: free, with no key. */
export const RATES_URL =
  'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml';

/** Longer than the file ever is: it has some thirty currencies. */
export const MAX_RATES_BYTES = 64 * 1024;

/** More currencies than are ever published. */
const MAX_CURRENCIES = 100;

/** How long rates are used before they are asked for again. */
export const RATES_FRESH_MS = 24 * 60 * 60 * 1000;

/** How long the bank is left alone after it didn't answer. */
export const RATES_RETRY_MS = 60 * 60 * 1000;

const CODE = /^[A-Z]{3}$/;

/** A day that there is, written as the bank writes it. */
function isDay(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    year >= 1999 &&
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

/** A rate that money can be converted with. */
const isRate = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

/** Rates from anywhere, checked: a real day, and codes with rates above
 *  nothing. Null for anything else. */
export function checkRates(value: unknown): Rates | null {
  if (!value || typeof value !== 'object') return null;
  const { date, perEuro } = value as Record<string, unknown>;
  if (!isDay(date) || !perEuro || typeof perEuro !== 'object') return null;
  const entries = Object.entries(perEuro as Record<string, unknown>);
  if (entries.length === 0 || entries.length > MAX_CURRENCIES) return null;
  const checked: Record<string, number> = {};
  for (const [code, rate] of entries) {
    // The euro is what the others are counted in, never one of them.
    if (!CODE.test(code) || code === 'EUR' || !isRate(rate)) return null;
    checked[code] = rate;
  }
  return { date, perEuro: checked };
}

/** One attribute of a tag, in either kind of quote. */
const attribute = (tag: string, name: string): string | undefined =>
  new RegExp(`\\s${name}\\s*=\\s*(?:'([^']*)'|"([^"]*)")`)
    .exec(tag)
    ?.slice(1)
    .find((value) => value !== undefined);

/**
 * The day's rates, read from the bank's XML: the one day it holds, and a
 * rate for each currency under it. Only those tags are looked at, so no XML
 * reader is needed. Null for anything that isn't that file, whole.
 */
export function readRatesXml(xml: string): Rates | null {
  if (xml.length > MAX_RATES_BYTES) return null;
  const perEuro: Record<string, unknown> = {};
  const days: string[] = [];
  for (const [tag] of xml.matchAll(/<Cube\b[^<>]*>/g)) {
    const time = attribute(tag, 'time');
    if (time !== undefined) days.push(time);
    const currency = attribute(tag, 'currency');
    if (currency === undefined) continue;
    // A currency given twice is a file that can't be relied on.
    if (Object.hasOwn(perEuro, currency)) return null;
    const rate = attribute(tag, 'rate') ?? '';
    perEuro[currency] = /^\d+(?:\.\d+)?$/.test(rate) ? Number(rate) : null;
  }
  return days.length === 1 ? checkRates({ date: days[0], perEuro }) : null;
}

/**
 * Whether the rates should be asked for now: not while those held were
 * fetched within the day, nor soon after an ask that got nothing. A time
 * later than now is a clock that was changed, and counts for nothing.
 */
export function ratesDue(
  now: number,
  fetchedAt: number | null,
  askedAt: number | null,
): boolean {
  const within = (at: number | null, ms: number) =>
    at !== null && now >= at && now - at < ms;
  return !within(fetchedAt, RATES_FRESH_MS) && !within(askedAt, RATES_RETRY_MS);
}
