// SPDX-License-Identifier: GPL-3.0-or-later
// Money from one currency into another, as the calculator reads it: "USD 1k
// in EUR", "€20 to yen", "1.5m inr". Text and a day's rates in, an answer
// out, with the day the rates are of said beside it: they may be days old
// when the Mac has been offline. Nothing is read as money unless all of it
// is, so that "20 pounds in kg" stays a weight. No Electron, Node or React
// imports.
import { MAX_INPUT, plainNumbers } from './nl';
import { type NumberStyle, writeNumber } from './numbers';
import type { Rates } from './rates';
import type { CalcOutcome } from './types';

/** What the others are counted in. */
const EURO = 'EUR';

/** A name that is one currency wherever the Mac is. */
const NAMES: Record<string, string> = {
  euro: 'EUR',
  euros: 'EUR',
  '€': 'EUR',
  'us dollar': 'USD',
  'us dollars': 'USD',
  'american dollar': 'USD',
  'american dollars': 'USD',
  us$: 'USD',
  buck: 'USD',
  bucks: 'USD',
  pound: 'GBP',
  pounds: 'GBP',
  'british pound': 'GBP',
  'british pounds': 'GBP',
  'pound sterling': 'GBP',
  'pounds sterling': 'GBP',
  sterling: 'GBP',
  quid: 'GBP',
  '£': 'GBP',
  yen: 'JPY',
  'japanese yen': 'JPY',
  'jp¥': 'JPY',
  yuan: 'CNY',
  'chinese yuan': 'CNY',
  renminbi: 'CNY',
  rmb: 'CNY',
  'cn¥': 'CNY',
  元: 'CNY',
  rupee: 'INR',
  rupees: 'INR',
  'indian rupee': 'INR',
  'indian rupees': 'INR',
  '₹': 'INR',
  won: 'KRW',
  'korean won': 'KRW',
  'south korean won': 'KRW',
  '₩': 'KRW',
  lira: 'TRY',
  'turkish lira': 'TRY',
  '₺': 'TRY',
  shekel: 'ILS',
  shekels: 'ILS',
  'israeli shekel': 'ILS',
  'israeli shekels': 'ILS',
  '₪': 'ILS',
  franc: 'CHF',
  francs: 'CHF',
  'swiss franc': 'CHF',
  'swiss francs': 'CHF',
  zloty: 'PLN',
  zlotys: 'PLN',
  złoty: 'PLN',
  'polish zloty': 'PLN',
  zł: 'PLN',
  forint: 'HUF',
  forints: 'HUF',
  'hungarian forint': 'HUF',
  koruna: 'CZK',
  korunas: 'CZK',
  'czech koruna': 'CZK',
  'czech crown': 'CZK',
  'czech crowns': 'CZK',
  kč: 'CZK',
  leu: 'RON',
  lei: 'RON',
  'romanian leu': 'RON',
  krona: 'SEK',
  kronor: 'SEK',
  'swedish krona': 'SEK',
  'swedish kronor': 'SEK',
  'swedish crown': 'SEK',
  'swedish crowns': 'SEK',
  'norwegian krone': 'NOK',
  'norwegian kroner': 'NOK',
  'norwegian crown': 'NOK',
  'norwegian crowns': 'NOK',
  'danish krone': 'DKK',
  'danish kroner': 'DKK',
  'danish crown': 'DKK',
  'danish crowns': 'DKK',
  'icelandic krona': 'ISK',
  'icelandic kronur': 'ISK',
  'australian dollar': 'AUD',
  'australian dollars': 'AUD',
  a$: 'AUD',
  au$: 'AUD',
  'canadian dollar': 'CAD',
  'canadian dollars': 'CAD',
  c$: 'CAD',
  ca$: 'CAD',
  'new zealand dollar': 'NZD',
  'new zealand dollars': 'NZD',
  nz$: 'NZD',
  'hong kong dollar': 'HKD',
  'hong kong dollars': 'HKD',
  hk$: 'HKD',
  'singapore dollar': 'SGD',
  'singapore dollars': 'SGD',
  s$: 'SGD',
  'mexican peso': 'MXN',
  'mexican pesos': 'MXN',
  mx$: 'MXN',
  'philippine peso': 'PHP',
  'philippine pesos': 'PHP',
  '₱': 'PHP',
  real: 'BRL',
  reais: 'BRL',
  'brazilian real': 'BRL',
  'brazilian reais': 'BRL',
  r$: 'BRL',
  rand: 'ZAR',
  'south african rand': 'ZAR',
  baht: 'THB',
  'thai baht': 'THB',
  '฿': 'THB',
  ringgit: 'MYR',
  'malaysian ringgit': 'MYR',
  rupiah: 'IDR',
  'indonesian rupiah': 'IDR',
};

/** A name several currencies go by: the Mac's own where it is one of them,
 *  else the first. */
const SHARED: Record<string, readonly string[]> = {
  $: ['USD', 'AUD', 'CAD', 'NZD', 'HKD', 'SGD', 'MXN'],
  dollar: ['USD', 'AUD', 'CAD', 'NZD', 'HKD', 'SGD'],
  dollars: ['USD', 'AUD', 'CAD', 'NZD', 'HKD', 'SGD'],
  '¥': ['JPY', 'CNY'],
  peso: ['MXN', 'PHP'],
  pesos: ['MXN', 'PHP'],
  krone: ['NOK', 'DKK'],
  kroner: ['NOK', 'DKK'],
  kr: ['SEK', 'NOK', 'DKK', 'ISK'],
  crown: ['SEK', 'NOK', 'DKK', 'CZK', 'ISK'],
  crowns: ['SEK', 'NOK', 'DKK', 'CZK', 'ISK'],
};

/** Names that are something else with only a number before them: a weight.
 *  They are money where the other side of the question is. */
const ONLY_BESIDE_MONEY = new Set(['pound', 'pounds']);

/** The currency of each Region that has one of those above. Where the euro
 *  is used comes after. */
const REGIONS: Record<string, string> = {
  US: 'USD',
  GB: 'GBP',
  JP: 'JPY',
  CH: 'CHF',
  LI: 'CHF',
  CA: 'CAD',
  AU: 'AUD',
  NZ: 'NZD',
  CN: 'CNY',
  HK: 'HKD',
  SG: 'SGD',
  IN: 'INR',
  KR: 'KRW',
  MX: 'MXN',
  BR: 'BRL',
  ZA: 'ZAR',
  SE: 'SEK',
  NO: 'NOK',
  DK: 'DKK',
  IS: 'ISK',
  PL: 'PLN',
  CZ: 'CZK',
  HU: 'HUF',
  RO: 'RON',
  TR: 'TRY',
  IL: 'ILS',
  ID: 'IDR',
  MY: 'MYR',
  PH: 'PHP',
  TH: 'THB',
};

const EURO_REGIONS = new Set(
  'AD AT BE BG CY DE EE ES FI FR GR HR IE IT LT LU LV MC ME MT NL PT SI SK SM VA XK'.split(
    ' ',
  ),
);

/** Every code a name above stands for: those whose letters are shown as a
 *  unit beside a number. */
const CODES: ReadonlySet<string> = new Set([
  ...Object.values(NAMES),
  ...Object.values(SHARED).flat(),
]);

/** Whether a word is a currency's code, as an answer writes it. */
export const isCurrencyCode = (word: string) => CODES.has(word);

/** Small words a name in Title Case keeps in lower case. */
const SMALL_WORDS = new Set(['of', 'and', 'the']);

/** A currency's name in full, plural and in Title Case, as a card shows it
 *  under an amount ("US Dollars", "Euros", "Japanese Yen"); undefined for a
 *  code that names none. */
export function currencyName(code: string): string | undefined {
  if (!isCurrencyCode(code)) return undefined;
  try {
    const name = new Intl.NumberFormat('en', {
      style: 'currency',
      currency: code,
      currencyDisplay: 'name',
    })
      // Two of something takes the plural name in English.
      .formatToParts(2)
      .find((part) => part.type === 'currency')?.value;
    if (!name || name === code) return undefined;
    return name
      .split(' ')
      .map((word) =>
        SMALL_WORDS.has(word)
          ? word
          : word.charAt(0).toUpperCase() + word.slice(1),
      )
      .join(' ');
  } catch {
    return undefined;
  }
}

/** The currency of the Mac's Region, if it is one there may be rates for. */
export function homeCurrency(locale: string | undefined): string | null {
  let region: string | undefined;
  try {
    // "en" alone says no Region: the likeliest one is taken.
    region = new Intl.Locale(locale ?? '').maximize().region;
  } catch {
    return null;
  }
  if (!region) return null;
  if (EURO_REGIONS.has(region)) return EURO;
  return Object.hasOwn(REGIONS, region) ? REGIONS[region] : null;
}

/** The currency a name, a sign or a code stands for, in lower case; null
 *  for anything else. */
function currencyOf(name: string, home: string | null): string | null {
  if (Object.hasOwn(NAMES, name)) return NAMES[name];
  if (Object.hasOwn(SHARED, name)) {
    const among = SHARED[name];
    return home !== null && among.includes(home) ? home : among[0];
  }
  // Any code may be typed: whether there is a rate for it is asked later.
  return /^[a-z]{3}$/.test(name) ? name.toUpperCase() : null;
}

/** What a number is multiplied by, written against it ("1.5m") or after it
 *  as a word. Beside money, "m" is a million. */
const SHORT: Record<string, number> = {
  k: 1e3,
  m: 1e6,
  mn: 1e6,
  b: 1e9,
  bn: 1e9,
};
const WORDS: Record<string, number> = {
  thousand: 1e3,
  million: 1e6,
  billion: 1e9,
  trillion: 1e12,
};

const NUMBER = '(\\d+(?:\\.\\d+)?|\\.\\d+)';
const AMOUNT = `${NUMBER}(?:(k|m|mn|b|bn)(?![a-z])|\\s*(thousand|million|billion|trillion)(?![a-z]))?`;
const AMOUNT_FIRST = new RegExp(`^${AMOUNT}\\s*(.+)$`);
const AMOUNT_LAST = new RegExp(`^(.*?[^\\d.\\s])\\s*${AMOUNT}$`);

/** More than anybody has. */
const MAX_AMOUNT = 1e15;

function amountOf(
  number: string,
  short: string | undefined,
  word: string | undefined,
): number | null {
  const value =
    Number(number) * (short ? SHORT[short] : word ? WORDS[word] : 1);
  return Number.isFinite(value) && value <= MAX_AMOUNT ? value : null;
}

interface Money {
  amount: number;
  code: string;
  /** The name it was typed by. */
  name: string;
}

/** One side of the question, an amount and its currency either way round:
 *  "usd 1k", "1k usd", "€20", "20 euros". */
function moneyOf(side: string, home: string | null): Money | null {
  const first = AMOUNT_FIRST.exec(side);
  const last = first ? null : AMOUNT_LAST.exec(side);
  const [number, short, word] = first?.slice(1, 4) ?? last?.slice(2, 5) ?? [];
  const name = (first?.[4] ?? last?.[1])?.trim();
  if (number === undefined || name === undefined) return null;
  const amount = amountOf(number, short, word);
  const code = currencyOf(name, home);
  return amount === null || code === null ? null : { amount, code, name };
}

/** A conversion, as read. */
export interface CurrencyReading {
  amount: number;
  from: string;
  to: string;
}

/**
 * What is typed, read as money to convert. With no currency asked for, it
 * is the Region's own, or failing that the euro or the dollar: whichever
 * the amount isn't in already. Null for anything that isn't all money.
 */
export function readCurrency(
  input: string,
  numbers: NumberStyle,
): CurrencyReading | null {
  if (input.length > MAX_INPUT) return null;
  const home = homeCurrency(numbers.locale);
  const text = plainNumbers(
    input
      .trim()
      .toLowerCase()
      .replace(/^(?:what(?:'s|’s| is)|whats|how much is|convert)\s+/, '')
      .replace(/\s*[?=]\s*$/, '')
      .replace(/\s*(?:→|->|=>)\s*/g, ' to ')
      .replace(/\s+/g, ' '),
    numbers,
  );
  const asked = /^(.+?) (?:in|to|into|as|is how many|are how many) (.+)$/.exec(
    text,
  );
  if (!asked) {
    const money = moneyOf(text, home);
    if (!money || ONLY_BESIDE_MONEY.has(money.name)) return null;
    const to = [home, EURO, 'USD'].find(
      (code) => code !== null && code !== money.code,
    );
    return to ? { amount: money.amount, from: money.code, to } : null;
  }
  const to = currencyOf(asked[2], home);
  if (to === null) return null;
  // "usd to eur" asks what one is worth.
  const from = currencyOf(asked[1], home);
  const money =
    from === null
      ? moneyOf(asked[1], home)
      : { amount: 1, code: from, name: asked[1] };
  return money && { amount: money.amount, from: money.code, to };
}

/** An amount of one currency in another, by a day's rates; null where
 *  there is no rate for one of them. */
export function convertCurrency(
  { amount, from, to }: CurrencyReading,
  { perEuro }: Rates,
): number | null {
  const rate = (code: string) =>
    code === EURO ? 1 : Object.hasOwn(perEuro, code) ? perEuro[code] : null;
  const [source, target] = [rate(from), rate(to)];
  if (source === null || target === null) return null;
  const value = (amount / source) * target;
  return Number.isFinite(value) ? value : null;
}

/** How many digits a currency's smallest coin has after the decimal sign:
 *  two for most, none for the yen. */
function minorDigits(code: string): number {
  try {
    return (
      new Intl.NumberFormat('en', {
        style: 'currency',
        currency: code,
      }).resolvedOptions().maximumFractionDigits ?? 2
    );
  } catch {
    return 2;
  }
}

/** The most digits after the decimal sign for an amount below one. */
const MAX_PLACES = 8;

/** How many digits are written after the decimal sign: the currency's own,
 *  and for an amount below one enough to say something of it. */
function placesFor(value: number, code: string): [min: number, max: number] {
  const minor = minorDigits(code);
  const size = Math.abs(value);
  if (size === 0 || size >= 1) return [minor, minor];
  // Four digits that count: 0.9213, 0.00005231.
  const needed = Math.ceil(-Math.log10(size)) + 3;
  return [minor, Math.max(minor, Math.min(MAX_PLACES, needed))];
}

/** A day as the Region writes it, short: "4 Dec 2026". */
function writeDay(date: string, locale: string | undefined): string {
  const [year, month, day] = date.split('-').map(Number);
  const options: Intl.DateTimeFormatOptions = {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  };
  const at = Date.UTC(year, month - 1, day);
  try {
    return new Intl.DateTimeFormat(locale, options).format(at);
  } catch {
    return new Intl.DateTimeFormat('en-GB', options).format(at);
  }
}

/**
 * The answer to a question of money, by the rates given: the amount in the
 * currency asked for, and beside what was worked out, the day the rates
 * are of. Null if what is typed isn't such a question, or there is no rate
 * for one of its currencies.
 */
export function currencyAnswer(
  input: string,
  rates: Rates,
  numbers: NumberStyle,
): CalcOutcome | null {
  const reading = readCurrency(input, numbers);
  if (!reading) return null;
  const value = convertCurrency(reading, rates);
  if (value === null) return null;
  const [minimumFractionDigits, maximumFractionDigits] = placesFor(
    value,
    reading.to,
  );
  const write = (useGrouping: boolean) =>
    `${writeNumber(value, numbers, {
      minimumFractionDigits,
      maximumFractionDigits,
      useGrouping,
    })} ${reading.to}`;
  const amount = writeNumber(reading.amount, numbers, {
    maximumFractionDigits: 4,
  });
  return {
    result: write(true),
    copy: write(false),
    expression: `${amount} ${reading.from} to ${reading.to} at the rate of ${writeDay(rates.date, numbers.locale)}`,
  };
}
