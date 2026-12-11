// SPDX-License-Identifier: GPL-3.0-or-later
// Amounts on the calculator's card read grouped as the Region writes them:
// in India a three and then twos ("1,00,000"), elsewhere in threes, with
// whatever sign the Region groups with.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { sumAnswer, writeAnswer } from '../../shared/launcher/calc/answer';
import { type CalcSpan, highlight } from '../../shared/launcher/calc/highlight';
import { groupSizesOf } from '../../shared/launcher/calc/nl';
import {
  type DecimalSetting,
  numberStyle,
} from '../../shared/launcher/calc/numbers';
import { calcRow } from '../../shared/launcher/commands';

const numbers = (locale: string, setting: DecimalSetting = 'system') =>
  numberStyle(setting, locale);

const kinds = (spans: CalcSpan[]) =>
  spans
    .filter((span) => span.text.trim() !== '')
    .map((span) => `${span.kind}:${span.text.trim()}`);

/** The row for a sum typed under a Region, the engine faked by the value it
 *  would give. */
function rowOf(typed: string, value: number, locale: string) {
  const style = numbers(locale);
  const answer = sumAnswer(typed, { numbers: style }, () => value);
  assert.ok(answer, typed);
  return calcRow(answer, style);
}

describe('group sizes', () => {
  test('India writes a three and then twos; others write threes', () => {
    for (const locale of ['en-IN', 'hi-IN']) {
      assert.deepEqual(groupSizesOf(locale), { primary: 3, secondary: 2 });
    }
    for (const locale of ['en-US', 'en-GB', 'de-DE', 'fr-FR', 'de-CH']) {
      assert.deepEqual(groupSizesOf(locale), { primary: 3, secondary: 3 });
    }
  });

  test('a Region that cannot be read writes threes', () => {
    assert.deepEqual(groupSizesOf('not a locale'), {
      primary: 3,
      secondary: 3,
    });
  });
});

describe('an answer of a lakh or more in India', () => {
  test('99999 + 1 is a card of one number, 1,00,000', () => {
    const row = rowOf('99999 + 1', 100000, 'en-IN');
    assert.equal(row.title, '1,00,000');
    const card = row.calc?.card;
    assert.ok(card);
    assert.deepEqual(kinds(card.right), ['number:1,00,000']);
    assert.deepEqual(kinds(card.left), [
      'number:99999',
      'operator:+',
      'number:1',
    ]);
  });

  test('a crore with a fraction, typed grouped', () => {
    const row = rowOf('1,00,00,000 + 0.5', 10000000.5, 'en-IN');
    assert.equal(row.title, '1,00,00,000.5');
    const card = row.calc?.card;
    assert.ok(card);
    assert.deepEqual(kinds(card.right), ['number:1,00,00,000.5']);
    assert.equal(kinds(card.left)[0], 'number:10000000');
  });

  test('a lakh of a unit, named', () => {
    const style = numbers('en-IN');
    const answer = writeAnswer(
      152400,
      { expression: '5,000 ft to cm', to: { name: 'cm', label: 'cm' } },
      style,
    );
    assert.ok(answer);
    assert.equal(answer.result, '1,52,400 cm');
    const card = calcRow(answer, style).calc?.card;
    assert.ok(card);
    assert.deepEqual(kinds(card.right), ['number:1,52,400', 'unit:cm']);
    assert.equal(card.leftName, 'Feet');
    assert.equal(card.rightName, 'Centimeters');
  });

  test('money in rupees', () => {
    const style = numbers('en-IN');
    const card = calcRow(
      {
        result: '1,23,456.78 INR',
        copy: '123456.78 INR',
        expression: '1,500 USD to INR at the rate of 11 Dec 2026',
      },
      style,
    ).calc?.card;
    assert.ok(card);
    assert.deepEqual(kinds(card.right), ['number:1,23,456.78', 'unit:INR']);
    assert.equal(card.rightName, 'Indian Rupees');
  });

  test('with the decimal comma chosen, groups keep India’s sizes', () => {
    const style = numbers('en-IN', 'comma');
    assert.deepEqual(kinds(highlight('12.34.567,5', style)), [
      'number:12.34.567,5',
    ]);
  });

  test('threes are still read, as they are often typed', () => {
    assert.deepEqual(kinds(highlight('1,234,567', numbers('en-IN'))), [
      'number:1,234,567',
    ]);
  });

  test('a group of two never ends a number', () => {
    // "1,23" is not a number India writes: it reads as two.
    assert.deepEqual(kinds(highlight('1,23', numbers('en-IN'))), [
      'number:1',
      'text:,',
      'number:23',
    ]);
    assert.deepEqual(kinds(highlight('1,00,00', numbers('en-IN'))), [
      'number:1',
      'text:,',
      'number:00',
      'text:,',
      'number:00',
    ]);
  });
});

describe('Regions that group in threes', () => {
  test('en-US: a million is one number, and lakh grouping is not', () => {
    const row = rowOf('999999 + 1', 1000000, 'en-US');
    assert.equal(row.title, '1,000,000');
    assert.deepEqual(kinds(row.calc?.card?.right ?? []), ['number:1,000,000']);
    // Twos are no grouping here: such an answer is no single amount, and
    // keeps its row.
    const style = numbers('en-US');
    assert.deepEqual(kinds(highlight('1,00,000', style)), [
      'number:1',
      'text:,',
      'number:00,000',
    ]);
    assert.equal(
      calcRow(
        { result: '1,00,000', copy: '100000', expression: '99999 + 1' },
        style,
      ).calc?.card,
      undefined,
    );
  });

  test('de-DE: points between groups, a comma before the fraction', () => {
    const row = rowOf('999999,5 + 1', 1000000.5, 'de-DE');
    assert.equal(row.title, '1.000.000,5');
    assert.deepEqual(kinds(row.calc?.card?.right ?? []), [
      'number:1.000.000,5',
    ]);
  });

  test('fr-FR: a narrow no-break space between groups', () => {
    const row = rowOf('999999,5 + 1', 1000000.5, 'fr-FR');
    assert.equal(row.title, '1 000 000,5');
    assert.deepEqual(kinds(row.calc?.card?.right ?? []), [
      'number:1 000 000,5',
    ]);
  });

  test('without a Region, threes', () => {
    assert.deepEqual(
      kinds(highlight('1,00,000', { decimal: '.', group: ',' })),
      ['number:1', 'text:,', 'number:00,000'],
    );
    assert.deepEqual(
      kinds(highlight('1,000,000', { decimal: '.', group: ',' })),
      ['number:1,000,000'],
    );
  });
});
