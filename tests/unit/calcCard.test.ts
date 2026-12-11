// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { calcParts } from '../../shared/launcher/calc/answer';
import { currencyName } from '../../shared/launcher/calc/currency';
import { type CalcSpan, highlight } from '../../shared/launcher/calc/highlight';
import { separatorsOf } from '../../shared/launcher/calc/nl';
import { readTime } from '../../shared/launcher/calc/time';
import type { CalcAnswer } from '../../shared/launcher/calc/types';
import {
  fullNameOfLabel,
  fullNameOfUnit,
  unitNames,
} from '../../shared/launcher/calc/units';
import { calcRow } from '../../shared/launcher/commands';

const separators = separatorsOf('en-US');

const kinds = (spans: CalcSpan[]) =>
  spans
    .filter((span) => span.text.trim() !== '')
    .map((span) => `${span.kind}:${span.text.trim()}`);

const answer = (result: string, expression: string): CalcAnswer => ({
  result,
  copy: result.replace(/,/g, ''),
  expression,
});

const cardOf = (result: string, expression: string) =>
  calcParts(answer(result, expression), separators).card;

describe('a conversion as a card', () => {
  test('6 ft to meter: the amount, the connector, and both names', () => {
    const card = cardOf('1.8288 m', '6 ft to meter');
    assert.ok(card);
    assert.deepEqual(kinds(card.left), [
      'number:6',
      'unit:ft',
      'connector:to',
      'unit:meter',
    ]);
    assert.deepEqual(kinds(card.right), ['number:1.8288', 'unit:m']);
    assert.equal(card.leftName, 'Feet');
    assert.equal(card.rightName, 'Meters');
    // The parts of each half, joined, are what is shown.
    assert.equal(card.left.map((span) => span.text).join(''), '6 ft to meter');
    assert.equal(card.right.map((span) => span.text).join(''), '1.8288 m');
  });

  test('a unit asked for has an arrow for its connector', () => {
    const card = cardOf('182.88 cm', '6 ft → cm');
    assert.deepEqual(kinds(card?.left ?? []), [
      'number:6',
      'unit:ft',
      'connector:→',
      'unit:cm',
    ]);
    assert.equal(card?.leftName, 'Feet');
    assert.equal(card?.rightName, 'Centimeters');
  });

  test('names in full for units of every kind', () => {
    const rows: [
      result: string,
      expression: string,
      from: string,
      to: string,
    ][] = [
      ['11.0231 lb', '5 kg to pound', 'Kilograms', 'Pounds'],
      ['16.907 fl oz', '500 ml to fl oz', 'Milliliters', 'Fluid Ounces'],
      ['9.2903 m²', '100 ft² to m²', 'Square Feet', 'Square Meters'],
      [
        '96.5606 km/h',
        '60 mph to km/h',
        'Miles per Hour',
        'Kilometers per Hour',
      ],
      [
        '22.2222 °C',
        '72 °F to celsius',
        'Degrees Fahrenheit',
        'Degrees Celsius',
      ],
      [
        '-40 °F',
        '-40 °C to fahrenheit',
        'Degrees Celsius',
        'Degrees Fahrenheit',
      ],
      ['0.4047 ha', '1 acres to hectare', 'Acres', 'Hectares'],
    ];
    for (const [result, expression, from, to] of rows) {
      const card = cardOf(result, expression);
      assert.equal(card?.leftName, from, expression);
      assert.equal(card?.rightName, to, expression);
    }
  });

  test('money is named by the currency, without the rates’ day', () => {
    const card = cardOf(
      '3,180.25 JPY',
      '20 EUR to JPY at the rate of 11 Dec 2026',
    );
    assert.ok(card);
    assert.equal(card.left.map((span) => span.text).join(''), '20 EUR to JPY');
    assert.deepEqual(kinds(card.left), [
      'number:20',
      'unit:EUR',
      'connector:to',
      'unit:JPY',
    ]);
    assert.equal(card.leftName, 'Euros');
    assert.equal(card.rightName, 'Japanese Yen');
    // The row still says the day.
    const parts = calcParts(
      answer('3,180.25 JPY', '20 EUR to JPY at the rate of 11 Dec 2026'),
      separators,
    );
    assert.match(
      parts.subtitle.map((span) => span.text).join(''),
      /at the rate of/,
    );
  });

  test('a sum of several units names only the answer’s', () => {
    const card = cardOf('1.778 m', '(5 ft + 10 in) → m');
    assert.equal(card?.leftName, undefined);
    assert.equal(card?.rightName, 'Meters');
  });
});

describe('a plain sum as a card', () => {
  test('2 + 2 has a card with no names', () => {
    const card = cardOf('4', '2 + 2');
    assert.ok(card);
    assert.deepEqual(kinds(card.left), ['number:2', 'operator:+', 'number:2']);
    assert.deepEqual(kinds(card.right), ['number:4']);
    assert.equal(card.leftName, undefined);
    assert.equal(card.rightName, undefined);
    assert.ok(!('leftName' in card) && !('rightName' in card));
  });

  test('a negative answer is still one amount', () => {
    assert.ok(cardOf('-3', '2 - 5'));
  });
});

describe('what keeps its row', () => {
  const moment = {
    now: Date.UTC(2026, 11, 7, 10, 0, 0),
    timeZone: 'Europe/London',
  };

  test('times and dates', () => {
    for (const typed of ['time in tokyo', 'today + 3 days', '9am to 5pm']) {
      const time = readTime(typed, 'en-GB', moment);
      assert.ok(time, typed);
      assert.equal(calcParts(time, separators).card, undefined, typed);
    }
  });

  test('colours and contrasts', () => {
    const colour = answer('#e5432a', 'rgb(229, 67, 42)');
    assert.equal(calcParts(colour, separators).card, undefined);
    const contrast = answer('3.9:1 · AA Large', '#fff on #e5432a');
    assert.equal(calcParts(contrast, separators).card, undefined);
  });

  test('lines that read as nothing are never drawn as a card', () => {
    // What a face hands over is read again: a made-up line has no card.
    assert.equal(cardOf('1.8288 m', 'the height of a door'), undefined);
    assert.equal(cardOf('1.8288 m and more', '6 ft to meter'), undefined);
    assert.equal(cardOf('1 2', '6 ft to meter'), undefined);
    // A currency's name comes only with its rates' day.
    assert.equal(cardOf('20 EUR', 'twenty euros'), undefined);
  });
});

describe('connectors', () => {
  test('are parts only of a card: a row is read as before', () => {
    assert.deepEqual(kinds(highlight('6 ft → cm', separators)), [
      'number:6',
      'unit:ft',
      'operator:→',
      'unit:cm',
    ]);
    assert.deepEqual(kinds(highlight('6 ft to meter', separators)), [
      'number:6',
      'unit:ft',
      'text:to meter',
    ]);
  });

  test('“in” is inches after a number, and joins after a unit', () => {
    const connectors = { connectors: true };
    assert.deepEqual(kinds(highlight('5 in in cm', separators, connectors)), [
      'number:5',
      'unit:in',
      'connector:in',
      'unit:cm',
    ]);
    assert.deepEqual(kinds(highlight('5 in', separators, connectors)), [
      'number:5',
      'unit:in',
    ]);
  });

  test('a word is a connector only before a unit', () => {
    assert.deepEqual(
      kinds(highlight('5 km to go', separators, { connectors: true })),
      ['number:5', 'unit:km', 'text:to go'],
    );
  });
});

describe('names in full', () => {
  test('every unit has one, in Title Case', () => {
    for (const name of unitNames) {
      const full = fullNameOfUnit(name);
      assert.ok(full, name);
      assert.match(full, /^[A-Z]/, name);
    }
    assert.equal(fullNameOfUnit('nothing'), undefined);
    assert.equal(fullNameOfUnit('constructor'), undefined);
  });

  test('by the label an answer shows', () => {
    assert.equal(fullNameOfLabel('ft'), 'Feet');
    assert.equal(fullNameOfLabel('in'), 'Inches');
    assert.equal(fullNameOfLabel('°'), 'Degrees');
    assert.equal(fullNameOfLabel('K'), 'Kelvin');
    assert.equal(fullNameOfLabel('px'), undefined);
    assert.equal(fullNameOfLabel('toString'), undefined);
  });

  test('currencies, plural and in Title Case', () => {
    assert.equal(currencyName('USD'), 'US Dollars');
    assert.equal(currencyName('EUR'), 'Euros');
    assert.equal(currencyName('GBP'), 'British Pounds');
    assert.equal(currencyName('JPY'), 'Japanese Yen');
    assert.equal(currencyName('ABC'), undefined);
    assert.equal(currencyName('usd'), undefined);
  });
});

test('the calculator’s row carries the card to every face', () => {
  const row = calcRow(answer('1.8288 m', '6 ft to meter'), separators);
  assert.equal(row.title, '1.8288 m');
  assert.equal(row.subtitle, '6 ft to meter');
  assert.equal(row.calc?.card?.leftName, 'Feet');
  assert.deepEqual(row.actions, ['copy-result', 'copy-expression']);
});
