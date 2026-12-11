// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  sumAnswer,
  type Work,
  writeAnswer,
} from '../../shared/launcher/calc/answer';
import {
  looksNumeric,
  readCalculation,
  separatorsOf,
} from '../../shared/launcher/calc/nl';
import { numberStyle } from '../../shared/launcher/calc/numbers';
import { checkAnswer } from '../../shared/launcher/calc/types';

/** What each unit is of the one its kind is counted in: metres, kilograms,
 *  litres, square metres, metres a second. */
const FACTORS: Record<string, number> = {
  m: 1,
  cm: 0.01,
  km: 1000,
  inch: 0.0254,
  ft: 0.3048,
  yd: 0.9144,
  mi: 1609.344,
  kg: 1,
  g: 0.001,
  lb: 0.45359237,
  oz: 0.028349523125,
  stone: 6.35029318,
  l: 1,
  ml: 0.001,
  gallon: 3.785411784,
  floz: 0.0295735295625,
  sqm: 1,
  sqft: 0.09290304,
  kph: 1 / 3.6,
  mph: 0.44704,
};

/**
 * A stand-in for the maths engine, which the launcher's page loads and these
 * tests don't: an amount and its unit, as a bare amount is read, given in
 * the unit asked for. Temperatures are plain sums, worked out by hand below.
 */
const work: Work = ({ code, to }) => {
  const match = /^(-?\d+(?:\.\d+)?) ([a-z]+)$/i.exec(code.replace(/^- /, '-'));
  if (!match || !to) return null;
  return (Number(match[1]) * FACTORS[match[2]]) / FACTORS[to.name];
};

const answerTo = (typed: string, locale: string) =>
  sumAnswer(typed, { numbers: numberStyle('system', locale) }, work);

/** Regions that measure in US units, and some that measure in metric. */
const REGIONS = ['en-US', 'en-GB', 'en-IN'];

describe('an amount alone is given in its counterpart', () => {
  const rows: [typed: string, result: string, expression: string][] = [
    ['6ft', '1.8288 m', '6 ft to meter'],
    ['6 ft', '1.8288 m', '6 ft to meter'],
    ['6 feet', '1.8288 m', '6 ft to meter'],
    ["6'", '1.8288 m', '6 ft to meter'],
    ['5kg', '11.0231 lb', '5 kg to pound'],
    ['5 kilograms', '11.0231 lb', '5 kg to pound'],
    ['11 lb', '4.9895 kg', '11 lb to kilogram'],
    ['12 in', '30.48 cm', '12 in to centimeter'],
    ['30 cm', '11.811 in', '30 cm to inch'],
    ['2 m', '6.5617 ft', '2 m to foot'],
    ['100 yd', '91.44 m', '100 yd to meter'],
    ['5 km', '3.1069 mi', '5 km to mile'],
    ['26.2 mi', '42.1648 km', '26.2 mi to kilometer'],
    ['8 oz', '226.7962 g', '8 oz to gram'],
    ['100 g', '3.5274 oz', '100 g to ounce'],
    ['12 st', '76.2035 kg', '12 st to kilogram'],
    ['3 gal', '11.3562 l', '3 gal to liter'],
    ['2 l', '0.5283 gal', '2 l to gallon'],
    ['500 ml', '16.907 fl oz', '500 ml to fl oz'],
    ['16 fl oz', '473.1765 ml', '16 fl oz to milliliter'],
    ['100 sq ft', '9.2903 m²', '100 ft² to m²'],
    ['60 mph', '96.5606 km/h', '60 mph to km/h'],
    ['-5 kg', '-11.0231 lb', '-5 kg to pound'],
  ];
  for (const locale of REGIONS) {
    for (const [typed, result, expression] of rows) {
      test(`${typed} in ${locale}`, () => {
        assert.ok(looksNumeric(typed), 'looks like a sum');
        const answer = answerTo(typed, locale);
        assert.deepEqual(
          answer && { result: answer.result, expression: answer.expression },
          { result, expression },
        );
        // What the page hands back is checked as any answer is.
        assert.deepEqual(checkAnswer(answer), answer);
      });
    }
  }

  test('what was worked out reads as the same sum when typed again', () => {
    const read = (typed: string) =>
      readCalculation(typed, separatorsOf('en-US'));
    for (const [typed, , expression] of rows) {
      const again = read(expression);
      assert.equal(again?.worthwhile, true, expression);
      assert.equal(again?.to?.label, read(typed)?.to?.label, expression);
    }
  });
});

describe('a temperature alone is given on the other scale', () => {
  const read = (typed: string) => readCalculation(typed, separatorsOf('en-GB'));

  test('72f is in degrees Celsius', () => {
    for (const typed of ['72f', '72 f', '72°F', '72 fahrenheit']) {
      const reading = read(typed);
      assert.equal(reading?.code, '((72) - 32) * 5 / 9', typed);
      assert.equal(reading?.expression, '72 °F to celsius');
      assert.equal(reading?.suffix, '°C');
      assert.equal(reading?.worthwhile, true);
    }
    const numbers = numberStyle('system', 'en-US');
    const reading = read('72f');
    assert.ok(reading);
    assert.equal(
      writeAnswer(((72 - 32) * 5) / 9, reading, numbers)?.result,
      '22.2222 °C',
    );
  });

  test('a temperature in Celsius is in Fahrenheit, below zero too', () => {
    const reading = read('-40 c');
    assert.equal(reading?.code, '(-40) * 9 / 5 + 32');
    assert.equal(reading?.expression, '-40 °C to fahrenheit');
    assert.equal(reading?.suffix, '°F');
  });

  test('kelvin has no counterpart', () => {
    assert.equal(read('300 kelvin')?.worthwhile ?? false, false);
  });
});

describe('what is left as it was', () => {
  test('units with no counterpart do nothing alone', () => {
    for (const locale of REGIONS) {
      for (const typed of [
        '5 GB',
        '3 s',
        '20 kWh',
        '90 deg',
        '45 min',
        '100 W',
        '5 knots',
        '2 bar',
      ]) {
        assert.equal(answerTo(typed, locale), null, `${typed} in ${locale}`);
      }
    }
  });

  test('a unit asked for is the one given', () => {
    for (const locale of REGIONS) {
      const reading = readCalculation('6ft to cm', separatorsOf(locale));
      assert.equal(reading?.expression, '6 ft → cm');
      assert.deepEqual(reading?.to, { name: 'cm', label: 'cm' });
      assert.equal(answerTo('6ft to cm', locale)?.result, '182.88 cm');
    }
  });

  test('more than an amount is worked out as before', () => {
    const read = (typed: string) =>
      readCalculation(typed, separatorsOf('en-US'));
    assert.equal(read('5 ft 10 in')?.expression, '(5 ft + 10 in)');
    assert.equal(read('2 kg * 3')?.expression, '2 kg × 3');
    assert.equal(read('5 km 2'), null);
  });

  test('an amount asked for outright stays as it is', () => {
    const reading = readCalculation('= 5 km', separatorsOf('en-US'));
    assert.equal(reading?.expression, '5 km');
    assert.equal(reading?.to, undefined);
  });

  test('a plain number, however large, is no amount', () => {
    assert.equal(answerTo('5k', 'en-US'), null);
    assert.equal(answerTo('42', 'en-US'), null);
  });
});
