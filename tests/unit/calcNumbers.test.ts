// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  calcAnswer,
  type CalcContext,
  calcParts,
  quickAnswer,
  sumAnswer,
  type Work,
  writeAnswer,
} from '../../shared/launcher/calc/answer';
import { type CalcSpan, highlight } from '../../shared/launcher/calc/highlight';
import {
  type DecimalSetting,
  isDecimalSetting,
  numberStyle,
  writeNumber,
} from '../../shared/launcher/calc/numbers';
import { calcActions, calcRow } from '../../shared/launcher/commands';

/** Monday 7 December 2026, 10:00 in London. */
const moment = {
  now: Date.UTC(2026, 11, 7, 10, 0, 0),
  timeZone: 'Europe/London',
};

const context = (setting: DecimalSetting, locale = 'en-GB'): CalcContext => ({
  locale,
  numbers: numberStyle(setting, locale),
  moment,
});

/**
 * A stand-in for the maths engine, which a launcher loads and these tests
 * don't: plain sums with brackets, and max(). Enough to show that what is
 * typed reaches the engine as the same sum whichever sign is chosen.
 */
const work: Work = ({ code }) => {
  const tokens = code.match(/\d+(?:\.\d+)?|max|[-+*/(),]/g) ?? [];
  // Anything the stand-in doesn't know is no sum to it.
  if (tokens.join('') !== code.replace(/\s+/g, '')) return null;
  let at = 0;
  const value = (): number => {
    const token = tokens[at];
    at += 1;
    if (token === '-') return -value();
    if (token === 'max') {
      at += 1;
      const values = [sum()];
      while (tokens[at] === ',') {
        at += 1;
        values.push(sum());
      }
      at += 1;
      return Math.max(...values);
    }
    if (token === '(') {
      const inner = sum();
      at += 1;
      return inner;
    }
    return Number(token);
  };
  const product = (): number => {
    let made = value();
    while (tokens[at] === '*' || tokens[at] === '/') {
      at += 1;
      made = tokens[at - 1] === '*' ? made * value() : made / value();
    }
    return made;
  };
  function sum(): number {
    let made = product();
    while (tokens[at] === '+' || tokens[at] === '-') {
      at += 1;
      made = tokens[at - 1] === '+' ? made + product() : made - product();
    }
    return made;
  }
  const made = sum();
  return at === tokens.length && Number.isFinite(made) ? made : null;
};

const answer = (typed: string, setting: DecimalSetting, locale?: string) => {
  const made = calcAnswer(typed, context(setting, locale), work);
  return made && [made.result, made.copy];
};

describe('the decimal sign chosen', () => {
  test('is the Region’s own until one is chosen', () => {
    assert.deepEqual(numberStyle('system', 'en-GB'), {
      decimal: '.',
      group: ',',
      locale: 'en-GB',
    });
    assert.deepEqual(numberStyle('system', 'de-DE'), {
      decimal: ',',
      group: '.',
      locale: 'de-DE',
    });
  });

  test('changes places with the grouping sign where they would clash', () => {
    assert.deepEqual(numberStyle('comma', 'en-GB'), {
      decimal: ',',
      group: '.',
      locale: 'en-GB',
    });
    assert.deepEqual(numberStyle('point', 'de-DE'), {
      decimal: '.',
      group: ',',
      locale: 'de-DE',
    });
  });

  test('leaves a Region’s grouping alone where it doesn’t clash', () => {
    // French groups with a narrow space, and Swiss German with an
    // apostrophe: neither is a decimal sign.
    const french = numberStyle('point', 'fr-FR');
    assert.equal(french.decimal, '.');
    assert.match(french.group, /^\s$/u);
    const swiss = numberStyle('comma', 'de-CH');
    assert.equal(swiss.decimal, ',');
    assert.match(swiss.group, /^['’]$/);
  });

  test('is the same as the Region’s when the Region’s is chosen', () => {
    assert.deepEqual(
      numberStyle('comma', 'de-DE'),
      numberStyle('system', 'de-DE'),
    );
    assert.deepEqual(
      numberStyle('point', 'en-US'),
      numberStyle('system', 'en-US'),
    );
  });

  test('only the three settings are settings', () => {
    for (const setting of ['system', 'comma', 'point']) {
      assert.equal(isDecimalSetting(setting), true);
    }
    for (const other of ['', ',', '.', 'Comma', 'auto', null, 1, undefined]) {
      assert.equal(isDecimalSetting(other), false, String(other));
    }
  });

  test('a number is written with its signs, in Latin digits', () => {
    const write = (setting: DecimalSetting, locale: string) =>
      writeNumber(1234567.5, numberStyle(setting, locale));
    assert.equal(write('system', 'en-GB'), '1,234,567.5');
    assert.equal(write('comma', 'en-GB'), '1.234.567,5');
    assert.equal(write('point', 'de-DE'), '1,234,567.5');
    assert.doesNotMatch(write('system', 'ar-EG'), /[٠-٩]/);
    // Digits are grouped as the Region groups them, whatever the sign.
    assert.equal(write('comma', 'en-IN'), '12.34.567,5');
  });
});

describe('a sum under a decimal comma', () => {
  test('1.234,5 is one number', () => {
    assert.deepEqual(answer('1.234,5 + 1', 'comma'), ['1.235,5', '1235,5']);
    assert.deepEqual(answer('1.234,5 * 2', 'comma'), ['2.469', '2469']);
  });

  test('the same is read under a Region that writes a comma', () => {
    assert.deepEqual(answer('1.234,5 + 1', 'system', 'de-DE'), [
      '1.235,5',
      '1235,5',
    ]);
  });

  test('what is copied uses the sign chosen, and is never grouped', () => {
    assert.deepEqual(answer('2500,5 * 2', 'comma'), ['5.001', '5001']);
    assert.deepEqual(answer('10 / 4', 'comma'), ['2,5', '2,5']);
    assert.deepEqual(answer('10 / 4', 'point', 'de-DE'), ['2.5', '2.5']);
    assert.deepEqual(answer('1234567 / 2', 'comma'), ['617.283,5', '617283,5']);
    assert.deepEqual(answer('1234567 / 2', 'point', 'de-DE'), [
      '617,283.5',
      '617283.5',
    ]);
  });

  test('values of a function have semicolons between', () => {
    assert.deepEqual(answer('max(1,5; 2,5)', 'comma'), ['2,5', '2,5']);
  });

  test('what was worked out is said with the sign chosen', () => {
    const made = calcAnswer('1,5 * 3', context('comma'), work);
    assert.equal(made?.expression, '1,5 × 3');
    const pointed = calcAnswer('1.5 * 3', context('point', 'de-DE'), work);
    assert.equal(pointed?.expression, '1.5 × 3');
  });
});

describe('what could be read two ways', () => {
  test('a sign before three digits groups them, under either setting', () => {
    // "1.234" is 1234 with a decimal comma; "1,234" is 1234 with a point.
    assert.deepEqual(answer('1.234 + 1', 'comma'), ['1.235', '1235']);
    assert.deepEqual(answer('1,234 + 1', 'point'), ['1,235', '1235']);
  });

  test('the decimal sign before three digits is still a decimal sign', () => {
    assert.deepEqual(answer('1,234 + 1', 'comma'), ['2,234', '2,234']);
    assert.deepEqual(answer('1.234 + 1', 'point'), ['2.234', '2.234']);
  });

  test('a point before fewer than three digits is a decimal sign anywhere', () => {
    // No Region groups in twos at the end, so "1.5" can mean one thing only.
    assert.deepEqual(answer('1.5 + 1', 'comma'), ['2,5', '2,5']);
  });

  test('a comma that neither groups nor is the decimal sign is no sum', () => {
    assert.equal(answer('1,5 + 1', 'point'), null);
    assert.equal(answer('1,23,4 + 1', 'point'), null);
  });

  test('both signs at once are read one way only', () => {
    assert.deepEqual(answer('1.234.567,25 + 1', 'comma'), [
      '1.234.568,25',
      '1234568,25',
    ]);
    assert.deepEqual(answer('1,234,567.25 + 1', 'point'), [
      '1,234,568.25',
      '1234568.25',
    ]);
  });

  test('what does nothing is no answer, whatever the sign', () => {
    assert.equal(answer('1.234,5', 'comma'), null);
    assert.equal(sumAnswer('5 km', context('comma'), work), null);
  });

  test('a sum the engine has no value for is no answer', () => {
    assert.equal(answer('1 / 0', 'comma'), null);
    assert.equal(
      writeAnswer(Number.NaN, { expression: '' }, context('comma').numbers),
      null,
    );
  });
});

describe('times, with the sign chosen', () => {
  test('hours as a decimal', () => {
    const ask = (setting: DecimalSetting, locale?: string) =>
      quickAnswer('9am to 5:30pm in hours', context(setting, locale));
    assert.equal(ask('comma')?.result, '8,5 h');
    assert.equal(ask('comma')?.copy, '8,5 h');
    assert.equal(ask('system')?.result, '8.5 h');
    assert.equal(ask('point', 'de-DE')?.result, '8.5 h');
  });

  test('a length of time typed with it is read, and said back with it', () => {
    const made = quickAnswer('9am to 5pm minus 1,5 hours', context('comma'));
    assert.equal(made?.result, '6 h 30 min');
    assert.match(made?.expression ?? '', /1,5 hours$/);
    // With a point chosen, the comma is no decimal sign.
    assert.equal(
      quickAnswer('9am to 5pm minus 1,5 hours', context('point')),
      null,
    );
  });

  test('seconds added up', () => {
    const made = quickAnswer('1m 30,5s + 20s', context('comma'));
    assert.equal(made?.result, '1 min 50,5 s');
  });
});

const kinds = (spans: CalcSpan[]) =>
  spans
    .filter(({ kind }) => kind !== 'text')
    .map(({ text, kind }) => `${kind}:${text}`);

describe('a line in parts', () => {
  const point = numberStyle('point', 'en-GB');
  const comma = numberStyle('comma', 'en-GB');

  test('the parts joined are the line, whatever the line', () => {
    for (const line of [
      '1,234.5 km',
      '(5 ft + 10 in) → cm',
      '20% × 80',
      '9:00 am → 5:30 pm − 45 min',
      '#fff on #e5432a',
      'hsl(8.7, 78.2%, 53.1%)',
      '4.5:1 · AA for large text only',
      'Mon, 7 Dec 2026',
      '',
      '   ',
      '💥 → ?',
      'a'.repeat(1000),
    ]) {
      for (const style of [point, comma]) {
        const spans = highlight(line, style);
        assert.equal(spans.map(({ text }) => text).join(''), line);
        assert.ok(spans.every(({ text }) => text.length > 0));
      }
    }
  });

  test('numbers, units and operators are told apart', () => {
    assert.deepEqual(kinds(highlight('(5 ft + 10 in) → cm', point)), [
      'operator:(',
      'number:5',
      'unit:ft',
      'operator:+',
      'number:10',
      'unit:in',
      'operator:)',
      'operator:→',
      'unit:cm',
    ]);
    assert.deepEqual(kinds(highlight('60 km/h × 2 h', point)), [
      'number:60',
      'unit:km/h',
      'operator:×',
      'number:2',
      'unit:h',
    ]);
    assert.deepEqual(kinds(highlight('20% × 80', point)), [
      'number:20',
      'operator:%',
      'operator:×',
      'number:80',
    ]);
  });

  test('a grouped number is one part, with the signs in use', () => {
    assert.deepEqual(kinds(highlight('1,234,567.5 km', point)), [
      'number:1,234,567.5',
      'unit:km',
    ]);
    assert.deepEqual(kinds(highlight('1.234.567,5 km', comma)), [
      'number:1.234.567,5',
      'unit:km',
    ]);
    const french = numberStyle('system', 'fr-FR');
    const written = writeNumber(1234567.5, french);
    assert.deepEqual(kinds(highlight(`${written} m²`, french)), [
      `number:${written}`,
      'unit:m²',
    ]);
  });

  test('values with a sign between them stay apart', () => {
    assert.deepEqual(kinds(highlight('max(1,5; 2,5)', comma)), [
      'operator:(',
      'number:1,5',
      'number:2,5',
      'operator:)',
    ]);
    assert.deepEqual(kinds(highlight('max(1, 500)', point)), [
      'operator:(',
      'number:1',
      'number:500',
      'operator:)',
    ]);
  });

  test('a word is a unit only where a unit goes', () => {
    // A function, a month and a place are words.
    assert.deepEqual(kinds(highlight('sin 30° + min(2, 3)', point)), [
      'number:30',
      'unit:°',
      'operator:+',
      'operator:(',
      'number:2',
      'number:3',
      'operator:)',
    ]);
    assert.deepEqual(kinds(highlight('7 Dec 2026 → 25 Dec 2026', point)), [
      'number:7',
      'number:2026',
      'operator:→',
      'number:25',
      'number:2026',
    ]);
    assert.deepEqual(kinds(highlight('9:00 London → Tokyo', point)), [
      'number:9:00',
      'operator:→',
    ]);
  });

  test('temperatures and times of day', () => {
    assert.deepEqual(kinds(highlight('72 °F → °C', point)), [
      'number:72',
      'unit:°F',
      'operator:→',
      'unit:°C',
    ]);
    assert.deepEqual(kinds(highlight('9:00 am → 5:30 pm − 45 min', point)), [
      'number:9:00',
      'unit:am',
      'operator:→',
      'number:5:30',
      'unit:pm',
      'operator:−',
      'number:45',
      'unit:min',
    ]);
  });

  test('a colour is a number, and its format a unit', () => {
    assert.deepEqual(kinds(highlight('#e5432a at 50% → HSL', point)), [
      'number:#e5432a',
      'number:50',
      'operator:%',
      'operator:→',
      'unit:HSL',
    ]);
    // A colour's own points are decimal signs, even under a comma.
    assert.deepEqual(kinds(highlight('hsla(8.7, 78.2%, 53.1%, 0.5)', comma)), [
      'operator:(',
      'number:8.7',
      'number:78.2',
      'operator:%',
      'number:53.1',
      'operator:%',
      'number:0.5',
      'operator:)',
    ]);
  });
});

describe('colours, in the calculator’s answer', () => {
  const numbers = numberStyle('system', 'en-GB');

  test('a colour typed is answered without the engine', () => {
    const never: Work = () => assert.fail('the engine was asked');
    const made = calcAnswer('#e5432a', context('system'), never);
    assert.deepEqual(made && [made.result, made.expression], [
      'rgb(229, 67, 42)',
      '#e5432a → RGB',
    ]);
    assert.equal(
      calcAnswer('mix red and blue', context('system'), never)?.result,
      '#800080',
    );
  });

  test('a colour’s name alone is a word, and a sum is still a sum', () => {
    assert.equal(quickAnswer('tan', context('system')), null);
    assert.equal(quickAnswer('gold', context('system')), null);
    assert.deepEqual(answer('2 + 2', 'system'), ['4', '4']);
  });

  test('a time is still a time', () => {
    const made = quickAnswer('9am to 5pm in hours', context('system'));
    assert.equal(made?.result, '8 h');
  });

  test('its row has a swatch and a copy action for every format', () => {
    const made = quickAnswer('#e5432a in hsl', context('system'));
    assert.ok(made);
    const row = calcRow(made, numbers);
    assert.deepEqual(row.actions, [
      'copy-result',
      'copy-expression',
      'copy-hex',
      'copy-rgb',
      'copy-hsl',
      'copy-oklch',
      'copy-swiftui',
    ]);
    assert.deepEqual(row.calc?.swatch, ['#e5432a']);
    assert.equal(row.title, made.result);
    assert.equal(row.subtitle, '#e5432a → HSL');
  });

  test('an answer in SwiftUI is a colour too', () => {
    const made = quickAnswer('#e5432a in swiftui', context('system'));
    assert.ok(made);
    assert.equal(calcActions(made).length, 7);
    assert.deepEqual(calcParts(made, numbers).swatch, ['#e5432a']);
  });

  test('a contrast shows both colours, and is copied only as it is', () => {
    const made = quickAnswer('#fff on #e5432a', context('system'));
    assert.ok(made);
    const row = calcRow(made, numbers);
    assert.deepEqual(row.actions, ['copy-result', 'copy-expression']);
    assert.deepEqual(row.calc?.swatch, ['#ffffff', '#e5432a']);
  });

  test('a number has no swatch and no colour to copy', () => {
    const row = calcRow(
      {
        result: '1,234.5 km',
        copy: '1234.5 km',
        expression: '1.2345 km × 1000',
      },
      numbers,
    );
    assert.deepEqual(row.actions, ['copy-result', 'copy-expression']);
    assert.equal(row.calc?.swatch, undefined);
    assert.deepEqual(kinds(row.calc?.title ?? []), [
      'number:1,234.5',
      'unit:km',
    ]);
  });

  test('a swatch is never taken from what a face says the colours are', () => {
    // The lines say one thing and the answer another: nothing is drawn.
    const parts = calcParts(
      { result: '21:1', copy: '21:1', expression: '#fff on #e5432a' },
      numbers,
    );
    assert.equal(parts.swatch, undefined);
  });
});
