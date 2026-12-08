// SPDX-License-Identifier: GPL-3.0-or-later
// Money in the calculator: what is read as a conversion, the bank's file of
// rates, and how the rates are kept and asked for. The network is a fake
// throughout.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { calcAnswer, quickAnswer } from '../../shared/launcher/calc/answer';
import {
  convertCurrency,
  currencyAnswer,
  homeCurrency,
  readCurrency,
} from '../../shared/launcher/calc/currency';
import { highlight } from '../../shared/launcher/calc/highlight';
import { numberStyle } from '../../shared/launcher/calc/numbers';
import {
  checkRates,
  MAX_RATES_BYTES,
  type Rates,
  RATES_FRESH_MS,
  RATES_RETRY_MS,
  RATES_URL,
  ratesDue,
  readRatesXml,
} from '../../shared/launcher/calc/rates';
import type { Moment } from '../../shared/launcher/calc/types';
import { checkAnswer } from '../../shared/launcher/calc/types';
import {
  ExchangeRates,
  type FetchRates,
  type RatesResponse,
} from '../../src/launcher/features/rates';

const XML = readFileSync(
  path.join(import.meta.dirname, 'fixtures/rates/eurofxref-daily.xml'),
  'utf8',
);

/** Round rates, so that the sums below can be done in the head. */
const rates: Rates = {
  date: '2026-12-04',
  perEuro: { USD: 1.25, GBP: 0.8, JPY: 160, INR: 90, CAD: 1.5, IDR: 16000 },
};

const british = numberStyle('system', 'en-GB');
const german = numberStyle('system', 'de-DE');
const american = numberStyle('system', 'en-US');

describe('what is read as money', () => {
  test('an amount and its currency, either way round, and what is asked for', () => {
    assert.deepEqual(readCurrency('USD 1k in EUR', british), {
      amount: 1000,
      from: 'USD',
      to: 'EUR',
    });
    assert.deepEqual(readCurrency('1k usd to eur', british), {
      amount: 1000,
      from: 'USD',
      to: 'EUR',
    });
    assert.deepEqual(readCurrency('€20 to yen', british), {
      amount: 20,
      from: 'EUR',
      to: 'JPY',
    });
    assert.deepEqual(readCurrency('20€ → ¥', british), {
      amount: 20,
      from: 'EUR',
      to: 'JPY',
    });
    assert.deepEqual(readCurrency('What is 5 quid in US dollars?', british), {
      amount: 5,
      from: 'GBP',
      to: 'USD',
    });
    assert.deepEqual(readCurrency('2.5 million rupees as pounds', british), {
      amount: 2_500_000,
      from: 'INR',
      to: 'GBP',
    });
  });

  test('with nothing asked for, the Region’s own currency', () => {
    assert.deepEqual(readCurrency('1.5m inr', british), {
      amount: 1_500_000,
      from: 'INR',
      to: 'GBP',
    });
    assert.equal(readCurrency('1.5m inr', german)?.to, 'EUR');
    assert.equal(readCurrency('1.5m inr', american)?.to, 'USD');
    // What is already the Region's own is given in euros, and euros there
    // in dollars.
    assert.equal(readCurrency('£20', british)?.to, 'EUR');
    assert.equal(readCurrency('20 eur', german)?.to, 'USD');
    // A Region with no currency of its own here.
    assert.equal(
      readCurrency('20 usd', numberStyle('system', 'ar-EG'))?.to,
      'EUR',
    );
  });

  test('a currency alone asks what one of it is worth', () => {
    assert.deepEqual(readCurrency('usd to eur', british), {
      amount: 1,
      from: 'USD',
      to: 'EUR',
    });
  });

  test('numbers as the Region writes them', () => {
    assert.equal(readCurrency('$1,000.50 in eur', british)?.amount, 1000.5);
    assert.equal(readCurrency('1.000,50 $ in eur', german)?.amount, 1000.5);
    assert.equal(readCurrency('1,5m inr', german)?.amount, 1_500_000);
    // A comma that groups nothing is no number where the point is decimal.
    assert.equal(readCurrency('1,5m inr', british), null);
  });

  test('a sign several currencies share is the Region’s own where it is one', () => {
    assert.equal(readCurrency('$5 in eur', american)?.from, 'USD');
    assert.equal(readCurrency('$5 in eur', german)?.from, 'USD');
    assert.equal(
      readCurrency('$5 in eur', numberStyle('system', 'en-CA'))?.from,
      'CAD',
    );
    assert.equal(
      readCurrency('5 dollars in eur', numberStyle('system', 'en-AU'))?.from,
      'AUD',
    );
    assert.equal(
      readCurrency('5 kr in eur', numberStyle('system', 'nb-NO'))?.from,
      'NOK',
    );
    assert.equal(
      readCurrency('¥500 in eur', numberStyle('system', 'zh-CN'))?.from,
      'CNY',
    );
    assert.equal(readCurrency('¥500 in eur', british)?.from, 'JPY');
  });

  test('nothing that isn’t all money', () => {
    for (const input of [
      '',
      'usd',
      '20',
      '20m',
      '2 + 2',
      '5 km in miles',
      // Weights, whatever else a pound is.
      '20 pounds',
      '20 pounds in kg',
      'pounds to kg',
      // Times of day and lengths of time.
      '10 pm in tokyo',
      '3h 20m + 45m',
      '5 usd + 3 usd in eur',
      '-5 usd in eur',
      'usd 1e400 in eur',
      `${'9'.repeat(300)} usd in eur`,
    ]) {
      assert.equal(readCurrency(input, british), null, input);
    }
    // Pounds are money where the other side is.
    assert.equal(readCurrency('20 pounds in euros', british)?.from, 'GBP');
  });

  test('the Region’s currency', () => {
    assert.equal(homeCurrency('en-GB'), 'GBP');
    assert.equal(homeCurrency('de-AT'), 'EUR');
    assert.equal(homeCurrency('en'), 'USD');
    assert.equal(homeCurrency('ja'), 'JPY');
    assert.equal(homeCurrency('ar-EG'), null);
    assert.equal(homeCurrency(undefined), null);
    assert.equal(homeCurrency('not a locale'), null);
  });
});

describe('money converted', () => {
  test('through the euro, by the day’s rates', () => {
    const convert = (amount: number, from: string, to: string) =>
      convertCurrency({ amount, from, to }, rates);
    assert.equal(convert(1000, 'USD', 'EUR'), 800);
    assert.equal(convert(20, 'EUR', 'JPY'), 3200);
    assert.equal(convert(125, 'USD', 'GBP'), 80);
    assert.equal(convert(5, 'EUR', 'EUR'), 5);
  });

  test('not without a rate for both', () => {
    assert.equal(
      convertCurrency({ amount: 1, from: 'XXX', to: 'EUR' }, rates),
      null,
    );
    assert.equal(
      convertCurrency({ amount: 1, from: 'EUR', to: 'CAT' }, rates),
      null,
    );
    // A name every object has is no currency.
    assert.equal(
      convertCurrency({ amount: 1, from: 'EUR', to: 'constructor' }, rates),
      null,
    );
  });

  test('the answer says the day the rates are of', () => {
    assert.deepEqual(currencyAnswer('USD 1k in EUR', rates, british), {
      result: '800.00 EUR',
      copy: '800.00 EUR',
      expression: '1,000 USD to EUR at the rate of 4 Dec 2026',
    });
    assert.deepEqual(currencyAnswer('1.5m inr', rates, british), {
      result: '13,333.33 GBP',
      copy: '13333.33 GBP',
      expression: '1,500,000 INR to GBP at the rate of 4 Dec 2026',
    });
    assert.deepEqual(currencyAnswer('1.5m inr', rates, german), {
      result: '16.666,67 EUR',
      copy: '16666,67 EUR',
      expression: '1.500.000 INR to EUR at the rate of 4. Dez. 2026',
    });
  });

  test('written with the coins a currency has, and more for less than one', () => {
    // The yen has no smaller coin.
    assert.equal(
      currencyAnswer('€20 to yen', rates, british)?.result,
      '3,200 JPY',
    );
    assert.equal(
      currencyAnswer('usd to eur', rates, british)?.result,
      '0.80 EUR',
    );
    assert.equal(
      currencyAnswer('usd to gbp', rates, british)?.result,
      '0.64 GBP',
    );
    assert.equal(
      currencyAnswer('1 idr in eur', rates, british)?.result,
      '0.0000625 EUR',
    );
    assert.equal(
      currencyAnswer('0 usd in eur', rates, british)?.result,
      '0.00 EUR',
    );
  });

  test('no answer where there is no rate', () => {
    assert.equal(currencyAnswer('5 chf in eur', rates, british), null);
    assert.equal(currencyAnswer('5 cat in eur', rates, british), null);
  });

  test('every answer is one that can be kept and copied', () => {
    for (const input of ['USD 1k in EUR', '€20 to yen', '1.5m inr']) {
      for (const numbers of [british, german, american]) {
        const answer = currencyAnswer(input, rates, numbers);
        assert.ok(answer, input);
        assert.deepEqual(checkAnswer(answer), answer);
      }
    }
  });

  test('a currency’s code beside a number is drawn as a unit', () => {
    assert.deepEqual(highlight('800.00 EUR', british), [
      { text: '800.00', kind: 'number' },
      { text: ' ', kind: 'text' },
      { text: 'EUR', kind: 'unit' },
    ]);
  });
});

describe('the calculator’s answer', () => {
  const moment: Moment = {
    now: Date.UTC(2026, 11, 7, 10, 0, 0),
    timeZone: 'Europe/London',
  };
  const context = { locale: 'en-GB', numbers: british, moment };
  const noEngine = () => null;

  test('money is answered with the rates, without the engine', () => {
    assert.equal(
      quickAnswer('USD 1k in EUR', { ...context, rates })?.result,
      '800.00 EUR',
    );
    assert.equal(
      calcAnswer('€20 to yen', { ...context, rates }, noEngine)?.result,
      '3,200 JPY',
    );
  });

  test('no money is answered before there are rates', () => {
    assert.equal(quickAnswer('USD 1k in EUR', context), null);
    assert.equal(
      quickAnswer('USD 1k in EUR', { ...context, rates: null }),
      null,
    );
  });

  test('times and colours are answered as they were', () => {
    for (const input of ['10 pm in tokyo', '3h 20m + 45m', '#ff0000', 'now']) {
      assert.deepEqual(
        quickAnswer(input, { ...context, rates }),
        quickAnswer(input, context),
        input,
      );
    }
  });
});

describe('the bank’s file of rates', () => {
  test('its day and every currency in it', () => {
    const read = readRatesXml(XML);
    assert.equal(read?.date, '2026-12-04');
    assert.equal(Object.keys(read?.perEuro ?? {}).length, 29);
    assert.equal(read?.perEuro.USD, 1.05);
    assert.equal(read?.perEuro.JPY, 160);
    assert.equal(read?.perEuro.IDR, 16800);
    assert.equal(read?.perEuro.ZAR, 19);
    assert.equal(Object.hasOwn(read?.perEuro ?? {}, 'EUR'), false);
  });

  test('either kind of quote', () => {
    assert.deepEqual(
      readRatesXml(
        '<Cube><Cube time="2026-12-04"><Cube currency="USD" rate="1.05"/></Cube></Cube>',
      ),
      { date: '2026-12-04', perEuro: { USD: 1.05 } },
    );
  });

  test('anything else is refused whole', () => {
    const one = (inner: string, time = '2026-12-04') =>
      `<Cube><Cube time='${time}'>${inner}</Cube></Cube>`;
    const usd = "<Cube currency='USD' rate='1.05'/>";
    for (const bad of [
      '',
      'Not found',
      '<html><body>Sign in to the network</body></html>',
      '{"USD":1.05}',
      // No day, a day that isn't one, two days.
      `<Cube><Cube>${usd}</Cube></Cube>`,
      one(usd, '2026-13-04'),
      one(usd, '2026-02-30'),
      one(usd, 'today'),
      `${one(usd)}${one(usd, '2026-12-03')}`,
      // No rates, or one that isn't a rate.
      one(''),
      one("<Cube currency='USD' rate='0'/>"),
      one("<Cube currency='USD' rate='-1.05'/>"),
      one("<Cube currency='USD' rate='1e999'/>"),
      one("<Cube currency='USD' rate='abc'/>"),
      one("<Cube currency='USD'/>"),
      one("<Cube currency='usd' rate='1.05'/>"),
      one("<Cube currency='DOLLARS' rate='1.05'/>"),
      one("<Cube currency='__proto__' rate='1.05'/>"),
      one("<Cube currency='EUR' rate='1'/>"),
      one(`${usd}${usd}`),
      // Longer than the file ever is.
      one(usd) + ' '.repeat(MAX_RATES_BYTES),
    ]) {
      assert.equal(readRatesXml(bad), null, bad.slice(0, 80));
    }
  });

  test('rates from disk are checked the same way', () => {
    assert.deepEqual(checkRates(rates), rates);
    for (const bad of [
      null,
      'rates',
      {},
      { date: '2026-12-04' },
      { date: '2026-12-04', perEuro: {} },
      { date: '2026-12-04', perEuro: { USD: '1.05' } },
      { date: '2026-12-04', perEuro: { USD: Number.NaN } },
      { date: '2026-12-04', perEuro: { EUR: 1 } },
      { date: '04/12/2026', perEuro: { USD: 1.05 } },
      { date: '1998-12-31', perEuro: { USD: 1.05 } },
    ]) {
      assert.equal(checkRates(bad), null);
    }
  });
});

describe('when the rates are asked for', () => {
  const now = Date.UTC(2026, 11, 7, 10, 0, 0);

  test('when there are none, or those held are a day old', () => {
    assert.equal(ratesDue(now, null, null), true);
    assert.equal(ratesDue(now, now - RATES_FRESH_MS, null), true);
    assert.equal(ratesDue(now, now - RATES_FRESH_MS + 1, null), false);
    assert.equal(ratesDue(now, now, null), false);
  });

  test('not soon after an ask that got nothing', () => {
    assert.equal(ratesDue(now, null, now - 1), false);
    assert.equal(ratesDue(now, null, now - RATES_RETRY_MS), true);
  });

  test('a time ahead of the clock counts for nothing', () => {
    assert.equal(ratesDue(now, now + 1000, null), true);
    assert.equal(ratesDue(now, null, now + 1000), true);
  });
});

describe('the rates kept', () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'rates-')));
  after(() => rmSync(root, { recursive: true, force: true }));
  let made = 0;
  const newFile = () => {
    made += 1;
    return path.join(root, `${made}`, 'launcher', 'rates.json');
  };

  const answerOf = (text: string, ok = true): RatesResponse => ({
    ok,
    body: (async function* body() {
      yield new TextEncoder().encode(text);
    })(),
  });

  /** A bank that answers with whatever it is told to, and counts. */
  function bank(first: string | Error = XML) {
    const state = { answer: first as string | Error, asked: [] as string[] };
    const fetch: FetchRates = async (url, init) => {
      state.asked.push(url);
      assert.equal(init.credentials, 'omit');
      assert.equal(init.redirect, 'error');
      assert.equal(init.referrerPolicy, 'no-referrer');
      if (state.answer instanceof Error) throw state.answer;
      return answerOf(state.answer);
    };
    return { state, fetch };
  }

  const start = Date.UTC(2026, 11, 7, 10, 0, 0);
  const clock = () => {
    const time = { now: start };
    return { time, now: () => time.now };
  };

  test('asked for once, of the bank, and kept on disk', async () => {
    const file = newFile();
    const { state, fetch } = bank();
    const { now } = clock();
    const kept = new ExchangeRates({ file, fetch, now });
    assert.equal(kept.current(), null);
    await kept.refresh();
    assert.deepEqual(state.asked, [RATES_URL]);
    assert.equal(kept.current()?.date, '2026-12-04');
    assert.equal(kept.current()?.perEuro.USD, 1.05);
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(saved.v, 1);
    assert.equal(saved.fetchedAt, start);
    assert.deepEqual(saved.rates, kept.current());
    // Only the person can read it, and nothing half-written is left.
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(path.dirname(file)), ['rates.json']);
  });

  test('at most once a day, however often the launcher is shown', async () => {
    const file = newFile();
    const { state, fetch } = bank();
    const { time, now } = clock();
    const kept = new ExchangeRates({ file, fetch, now });
    await Promise.all([kept.refresh(), kept.refresh(), kept.refresh()]);
    assert.equal(state.asked.length, 1);
    time.now += RATES_FRESH_MS - 1;
    await kept.refresh();
    assert.equal(state.asked.length, 1);
    time.now += 1;
    await kept.refresh();
    assert.equal(state.asked.length, 2);
  });

  test('a restart within the day asks for nothing', async () => {
    const file = newFile();
    const first = bank();
    const { time, now } = clock();
    await new ExchangeRates({ file, fetch: first.fetch, now }).refresh();
    time.now += 60 * 60 * 1000;
    const second = bank();
    const again = new ExchangeRates({ file, fetch: second.fetch, now });
    await again.refresh();
    assert.equal(second.state.asked.length, 0);
    assert.equal(again.current()?.date, '2026-12-04');
  });

  test('offline, the rates kept are used, with the day they are of', async () => {
    const file = newFile();
    const { time, now } = clock();
    await new ExchangeRates({ file, fetch: bank().fetch, now }).refresh();
    // Five days on, with no network.
    time.now += 5 * RATES_FRESH_MS;
    const offline = bank(new TypeError('fetch failed'));
    const kept = new ExchangeRates({ file, fetch: offline.fetch, now });
    await kept.load();
    assert.equal(kept.current()?.date, '2026-12-04');
    await kept.refresh();
    assert.equal(offline.state.asked.length, 1);
    const held = kept.current();
    assert.ok(held);
    assert.equal(
      currencyAnswer('USD 105 in EUR', held, british)?.expression,
      '105 USD to EUR at the rate of 4 Dec 2026',
    );
    // The bank is left alone for an hour, then asked again.
    await kept.refresh();
    assert.equal(offline.state.asked.length, 1);
    time.now += RATES_RETRY_MS;
    offline.state.answer = XML.replace('2026-12-04', '2026-12-11');
    await kept.refresh();
    assert.equal(offline.state.asked.length, 2);
    assert.equal(kept.current()?.date, '2026-12-11');
  });

  test('with no way to ask, those on disk are still read', async () => {
    const file = newFile();
    const { now } = clock();
    await new ExchangeRates({ file, fetch: bank().fetch, now }).refresh();
    const kept = new ExchangeRates({ file, now });
    await kept.refresh();
    assert.equal(kept.current()?.date, '2026-12-04');
  });

  test('an answer that isn’t the rates changes nothing', async () => {
    const { time, now } = clock();
    for (const answer of [
      '<html>Sign in to the network</html>',
      XML.replace("time='2026-12-04'", "time='soon'"),
      'x'.repeat(MAX_RATES_BYTES + 1),
    ]) {
      const file = newFile();
      await new ExchangeRates({ file, fetch: bank().fetch, now }).refresh();
      const before = readFileSync(file, 'utf8');
      time.now += RATES_FRESH_MS;
      const kept = new ExchangeRates({ file, fetch: bank(answer).fetch, now });
      await kept.refresh();
      assert.equal(kept.current()?.date, '2026-12-04');
      assert.equal(readFileSync(file, 'utf8'), before);
    }
    // An answer that says it failed, whatever comes with it.
    const file = newFile();
    const kept = new ExchangeRates({
      file,
      fetch: async () => answerOf(XML, false),
      now,
    });
    await kept.refresh();
    assert.equal(kept.current(), null);
    assert.equal(existsSync(file), false);
  });

  test('a file that isn’t what was written is not used', async () => {
    const { now } = clock();
    for (const text of [
      'not json',
      'null',
      '{"v":2,"fetchedAt":0,"rates":{"date":"2026-12-04","perEuro":{"USD":1.05}}}',
      '{"v":1,"fetchedAt":0,"rates":{"date":"2026-12-04","perEuro":{"USD":-1}}}',
    ]) {
      const file = newFile();
      await new ExchangeRates({ file, fetch: bank().fetch, now }).refresh();
      writeFileSync(file, text);
      const kept = new ExchangeRates({ file, now });
      await kept.load();
      assert.equal(kept.current(), null, text);
    }
  });

  test('cleared, nothing is left, in memory or on disk', async () => {
    const file = newFile();
    const { state, fetch } = bank();
    const { now } = clock();
    const kept = new ExchangeRates({ file, fetch, now });
    await kept.refresh();
    await kept.clear();
    assert.equal(kept.current(), null);
    assert.deepEqual(readdirSync(path.dirname(file)), []);
    // Asked for again the next time the launcher is shown.
    await kept.refresh();
    assert.equal(state.asked.length, 2);
    assert.equal(kept.current()?.date, '2026-12-04');
  });

  test('rates that arrive after a clear are not written back', async () => {
    const file = newFile();
    const { now } = clock();
    let answer: (response: RatesResponse) => void = () => {};
    const waiting = new Promise<RatesResponse>((resolve) => {
      answer = resolve;
    });
    let asked: () => void = () => {};
    const wasAsked = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const kept = new ExchangeRates({
      file,
      fetch: () => {
        asked();
        return waiting;
      },
      now,
    });
    const refreshed = kept.refresh();
    await wasAsked;
    await kept.clear();
    answer(answerOf(XML));
    await refreshed;
    assert.equal(kept.current(), null);
    assert.equal(existsSync(file), false);
  });
});
