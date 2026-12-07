// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  looksNumeric,
  numberFormat,
  readCalculation,
  type Reading,
  separatorsOf,
} from '../../shared/launcher/calc/nl';
import { readScreen } from '../../shared/launcher/calc/screen';
import { readSpanSum, writeSpan } from '../../shared/launcher/calc/span';
import { readTime } from '../../shared/launcher/calc/time';
import type { Moment } from '../../shared/launcher/calc/types';

/** Monday 7 December 2026, 10:00 in London. */
const moment: Moment = {
  now: Date.UTC(2026, 11, 7, 10, 0, 0),
  timeZone: 'Europe/London',
};

/** What each unit is of the one its kind is counted in: radians, inches. */
const UNITS: Record<string, number> = {
  rad: 1,
  deg: Math.PI / 180,
  inch: 1,
  ft: 12,
  cm: 1 / 2.54,
  mm: 1 / 25.4,
  m: 1 / 0.0254,
};

const FUNCTIONS: Record<string, (...values: number[]) => number> = {
  sin: Math.sin,
  cos: Math.cos,
  tan: Math.tan,
  asin: Math.asin,
  acos: Math.acos,
  atan: Math.atan,
  hypot: Math.hypot,
  sqrt: Math.sqrt,
};

/**
 * A stand-in for the maths engine, which the launcher's page loads and these
 * tests don't: sums, brackets, the functions above, pi, and a unit after a
 * value. It knows just enough to work out what the calculator reads here.
 */
function work(code: string): number {
  const tokens = code.match(/\d+(?:\.\d+)?|[a-z]+|[-+*/^(),]/gi) ?? [];
  let at = 0;
  const take = (text: string) => {
    assert.equal(tokens[at], text, `in “${code}”`);
    at += 1;
  };
  const value = (): number => {
    const token = tokens[at];
    at += 1;
    let made: number;
    if (token === '(') {
      made = sum();
      take(')');
    } else if (token === '-') return -value();
    else if (token === 'pi') made = Math.PI;
    else if (Object.hasOwn(FUNCTIONS, token)) {
      take('(');
      const values = [sum()];
      while (tokens[at] === ',') {
        at += 1;
        values.push(sum());
      }
      take(')');
      made = FUNCTIONS[token](...values);
    } else {
      assert.match(token ?? '', /^\d/, `in “${code}”`);
      made = Number(token);
    }
    const unit = tokens[at];
    if (unit !== undefined && Object.hasOwn(UNITS, unit)) {
      at += 1;
      made *= UNITS[unit];
    }
    return made;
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
  assert.equal(at, tokens.length, `all of “${code}”`);
  return made;
}

/** An answer written as the page writes one: grouped to show, plain to copy,
 *  the unit or the label after it. */
function written(reading: Reading, locale: string) {
  const plain = work(reading.code) / (reading.to ? UNITS[reading.to.name] : 1);
  const label = reading.to?.label ?? reading.suffix ?? '';
  const end =
    label === '' || label === '°' || label === '%' ? label : ` ${label}`;
  // Fifteen digits hold a sum's last bit of error; four are shown.
  const value = Number(plain.toPrecision(15));
  const write = (useGrouping: boolean) =>
    numberFormat(locale, { maximumFractionDigits: 4, useGrouping }).format(
      value,
    ) + end;
  return { result: write(true), copy: write(false) };
}

/** What the calculator makes of something typed, whichever part reads it. */
function answerTo(typed: string, locale = 'en-US') {
  const time = readTime(typed, locale, moment);
  if (time) {
    return {
      result: time.result,
      copy: time.copy,
      expression: time.expression,
    };
  }
  const reading = readCalculation(typed, separatorsOf(locale));
  if (!reading?.worthwhile) return null;
  return { ...written(reading, locale), expression: reading.expression };
}

/** What is typed, what is shown, and what is copied where it differs. */
type Row = [typed: string, result: string, copy?: string];

function table(name: string, rows: Row[]) {
  describe(name, () => {
    for (const [typed, result, copy = result] of rows) {
      test(typed, () => {
        assert.ok(looksNumeric(typed), 'looks like a sum');
        const answer = answerTo(typed);
        assert.deepEqual(answer && [answer.result, answer.copy], [
          result,
          copy,
        ]);
      });
    }
  });
}

const HOURS: Row[] = [
  ['9am to 5:30pm minus 45 min', '7 h 45 min'],
  ['9am to 5:30pm - 45 min', '7 h 45 min'],
  ['9am-5:30pm-45min', '7 h 45 min'],
  ['9 am to 5:30 pm minus 45 minutes', '7 h 45 min'],
  ['from 9am until 5:30pm less 45m', '7 h 45 min'],
  ['9:00 to 17:30 minus 45 min', '7 h 45 min'],
  ['9am to 5:30pm minus 45 min lunch', '7 h 45 min'],
  ['9am to 5:30pm minus a 45 min lunch break', '7 h 45 min'],
  ['9am to 5pm minus 1 hour', '7 h'],
  ['9am to 5pm minus 1h 15m', '6 h 45 min'],
  ['9am to 5pm minus 30 min minus 15 min', '7 h 15 min'],
  ['8:30am to 5pm - 30 min + 1 hour', '9 h'],
  ['9am to 12pm and 1pm to 5:30pm', '7 h 30 min'],
  ['9am to 12pm + 1pm to 5:30pm - 15 min', '7 h 15 min'],
  ['9am to 5pm minus 12pm to 12:45pm', '7 h 15 min'],
  ['10pm to 6am minus 30 min', '7 h 30 min'],
  ['9am to 5:30pm minus 45 min in hours', '7.75 h'],
  ['9am to 5:30pm in hours', '8.5 h'],
  ['9am to 5:30pm minus 45 min in minutes', '465 min'],
  ['What is 9am to 5:30pm minus 45 min', '7 h 45 min'],
  ['9am – 5:30pm − 45 min', '7 h 45 min'],
];

const SPANS: Row[] = [
  ['3h 20m + 45m', '4 h 5 min'],
  ['3 h 20 min + 45 min', '4 h 5 min'],
  ['3 hours 20 minutes plus 45 minutes', '4 h 5 min'],
  ['3h 20m - 45m', '2 h 35 min'],
  ['45m - 1h', '−15 min'],
  ['1h 30m + 2h 45m + 50m', '5 h 5 min'],
  ['1h 30m x 3', '4 h 30 min'],
  ['3 x 1h 30m', '4 h 30 min'],
  ['1h 30m / 2', '45 min'],
  ['1 hour and 15 min + 50 min', '2 h 5 min'],
  ['1.5h + 20m', '1 h 50 min'],
  ['5 min + 30 s', '5 min 30 s'],
  ['1 min 30 s + 45 s', '2 min 15 s'],
  ['20h + 10h', '30 h'],
  ['2 days + 30 hours', '3 days 6 h'],
  ['1 week - 1 day', '6 days'],
  ['40m + 20m + 1h', '2 h'],
  ['= 3h 20m + 45m', '4 h 5 min'],
  ['1h 30m + 30m =', '2 h'],
];

const ANGLES: Row[] = [
  ['sin 30 deg', '0.5'],
  ['sin 30°', '0.5'],
  ['sin(30 deg)', '0.5'],
  ['sin(30°)', '0.5'],
  ['sin 30 degrees', '0.5'],
  ['cos 60 deg', '0.5'],
  ['cos(180°)', '-1'],
  ['tan 45°', '1'],
  ['sin 30° + cos 60°', '1'],
  ['2 * sin 30 deg', '1'],
  ['sin(pi/2)', '1'],
  ['sin(pi / 2 rad)', '1'],
  ['sin 1.5708 rad', '1'],
  ['cos(pi)', '-1'],
  ['cos 0', '1'],
  ['tan(pi/4)', '1'],
  ['asin 0.5 in deg', '30°'],
  ['asin(0.5) to degrees', '30°'],
  ['asin 0.5 deg', '30°'],
  ['acos 0.5 in deg', '60°'],
  ['atan 1 in °', '45°'],
  ['arcsin 0.5 in deg', '30°'],
  ['arc tan 1 in degrees', '45°'],
  ['inverse cos 0.5 in deg', '60°'],
  ['sin⁻¹ 0.5 in deg', '30°'],
  ['sin^-1(0.5) in deg', '30°'],
  ['2 * atan(1) in deg', '90°'],
  ['asin 1 in rad', '1.5708 rad'],
  ['acos(0) rad', '1.5708 rad'],
  ['atan 1', '0.7854'],
  ['180 deg in rad', '3.1416 rad'],
  ['pi rad in deg', '180°'],
  ['90° to radians', '1.5708 rad'],
  ['1 rad in degrees', '57.2958°'],
];

const SCREENS: Row[] = [
  ['1920px at 220ppi in cm', '22.1673 cm'],
  ['1920 px at 220 ppi in cm', '22.1673 cm'],
  ['1920 pixels at 220 dpi to mm', '221.6727 mm'],
  ['1920px @ 220ppi in inches', '8.7273 in'],
  ['1920px at 220ppi', '8.7273 in'],
  ['1920 px at 220 pixels per inch in cm', '22.1673 cm'],
  ['12000px at 300dpi in m', '1.016 m'],
  ['10 cm at 220 ppi in px', '866.1417 px'],
  ['10cm at 220ppi', '866.1417 px'],
  ['5 in at 326 ppi in pixels', '1,630 px', '1630 px'],
  ['5" at 326 ppi', '1,630 px', '1630 px'],
  ['210 mm at 300 dpi in px', '2,480.315 px', '2480.315 px'],
  ['2560 x 1440 at 27 in', '108.7855 ppi'],
  ['2560x1440 at 27"', '108.7855 ppi'],
  ['2560 by 1440 px on 27 inch display', '108.7855 ppi'],
  ['ppi of 3024 x 1964 at 14.2 in', '253.9303 ppi'],
  ['pixel density of 1920 × 1080 at 60.96 cm', '91.7878 ppi'],
  ['1920 x 1080 at 24 in in ppi', '91.7878 ppi'],
];

table('hours worked', HOURS);
table('lengths of time, added up', SPANS);
table('angles', ANGLES);
table('pixels on a screen', SCREENS);

test('the table has sixty phrasings or more', () => {
  const rows = [...HOURS, ...SPANS, ...ANGLES, ...SCREENS];
  assert.ok(new Set(rows.map(([typed]) => typed)).size >= 60);
});

describe('what was read, for people', () => {
  const expressions: [typed: string, expression: string][] = [
    ['9am to 5:30pm minus 45 min', '9:00 AM → 5:30 PM − 45 min'],
    ['9am to 12pm and 1pm to 5:30pm', '9:00 AM → 12:00 PM + 1:00 PM → 5:30 PM'],
    ['9am to 5:30pm minus 45 min in hours', '9:00 AM → 5:30 PM − 45 min → h'],
    ['3h 20m + 45m', '3 h 20 min + 45 min'],
    ['3 x 1h 30m', '3 × 1 h 30 min'],
    ['1h 30m / 2', '1 h 30 min ÷ 2'],
    ['2 days + 30 hours', '2 days + 30 h'],
    ['sin 30 deg', 'sin 30°'],
    ['sin 30° + cos 60°', 'sin 30° + cos 60°'],
    ['arcsin 0.5 in deg', 'asin 0.5 → °'],
    ['acos(0) rad', 'acos(0) → rad'],
    ['1920px at 220ppi in cm', '1920 px at 220 ppi → cm'],
    ['5" at 326 ppi', '5 in at 326 ppi → px'],
    ['2560x1440 at 27"', '2560 × 1440 px at 27 in → ppi'],
  ];
  for (const [typed, expression] of expressions) {
    test(typed, () => assert.equal(answerTo(typed)?.expression, expression));
  }
});

describe('for the engine', () => {
  const read = (typed: string) => readCalculation(typed, separatorsOf('en-US'));

  test('an angle is taken with its unit', () => {
    assert.equal(read('sin 30 deg')?.code, 'sin(30 deg)');
    assert.equal(read('sin 30°')?.code, 'sin(30 deg)');
    assert.equal(read('cos 2 rad')?.code, 'cos(2 rad)');
  });

  test('an angle given is turned from radians in plain arithmetic', () => {
    assert.deepEqual(read('asin 0.5 in deg'), {
      code: '(asin(0.5)) * 180 / pi',
      expression: 'asin 0.5 → °',
      suffix: '°',
      worthwhile: true,
    });
    assert.deepEqual(read('asin 0.5 in rad'), {
      code: 'asin(0.5)',
      expression: 'asin 0.5 → rad',
      suffix: 'rad',
      worthwhile: true,
    });
  });

  test('pixels become a length the engine knows, or plain arithmetic', () => {
    assert.deepEqual(read('1920px at 220ppi in cm'), {
      code: '(1920 / 220) inch',
      expression: '1920 px at 220 ppi → cm',
      to: { name: 'cm', label: 'cm' },
      worthwhile: true,
    });
    assert.equal(read('10 cm at 220 ppi in px')?.code, '10 / 2.54 * 220');
    assert.equal(read('2 ft at 100 ppi')?.code, '2 * 12 * 100');
    assert.equal(
      read('2560 x 1440 at 27 in')?.code,
      'hypot(2560, 1440) / (27)',
    );
  });

  test('lengths of time added up are left to the times', () => {
    assert.equal(read('3h 20m + 45m'), null);
    assert.equal(read('1h 30m x 3'), null);
    // One wanted in a unit is still the engine's.
    assert.equal(read('3h 20m + 45m in minutes')?.to?.name, 'minute');
    // Metres, for all the engine knows.
    assert.equal(read('20m + 45m')?.code, '20 m + 45 m');
  });

  test('sums as they were read before are read the same', () => {
    assert.equal(read('sin(1)')?.code, 'sin(1)');
    assert.equal(read('sqrt 16')?.code, 'sqrt(16)');
    assert.equal(read('1h 20m')?.code, '(1 hour + 20 minute)');
    assert.equal(read('5 ft 10 in in cm')?.code, '(5 ft + 10 inch)');
    assert.equal(read('20% of 80')?.code, '(20 / 100) * 80');
    assert.equal(read('90 deg in rad')?.code, '90 deg');
  });
});

describe('another way of writing numbers', () => {
  test('a decimal comma is read and shown', () => {
    assert.deepEqual(answerTo('1,5h + 20m', 'de-DE'), {
      result: '1 h 50 min',
      copy: '1 h 50 min',
      expression: '1,5 h + 20 min',
    });
    assert.deepEqual(answerTo('1 min + 1,5 s', 'de-DE'), {
      result: '1 min 1,5 s',
      copy: '1 min 1,5 s',
      expression: '1 min + 1,5 s',
    });
    assert.equal(answerTo('9:00 to 17:30 in hours', 'de-DE')?.result, '8,5 h');
    assert.equal(
      readCalculation('14,2 in at 254 ppi', separatorsOf('de-DE'))?.expression,
      '14,2 in at 254 ppi → px',
    );
  });

  test('what is copied is never grouped', () => {
    assert.deepEqual(answerTo('9am to 9am in minutes'), {
      result: '0 min',
      copy: '0 min',
      expression: '9:00 AM → 9:00 AM → min',
    });
    const long = answerTo('00:00 to 23:59 in minutes');
    assert.deepEqual([long?.result, long?.copy], ['1,439 min', '1439 min']);
  });
});

describe('what is refused', () => {
  const nothing = [
    // More break than work.
    '9am to 10am minus 2 hours',
    // No start and end.
    '45 min minus 9am to 5pm',
    '9am minus 45 min to 5pm',
    // Days are no part of a day's work.
    '9am to 5pm minus 1 day',
    '9am to 5pm minus',
    '9am to 5pm minus lunch',
    '25:00 to 26:00 minus 5 min',
    // Pixels of nothing, and lengths that aren't.
    '1920px at 0ppi in cm',
    '1920px at 220ppi in kg',
    '1920px at 220ppi in px',
    '10 kg at 220 ppi',
    '2560 x 1440 at 0 in',
    '2560 x 1440 at 27 kg',
  ];
  for (const typed of nothing) {
    test(typed, () => assert.equal(answerTo(typed), null));
  }

  test('lengths of time that make no sum', () => {
    for (const typed of [
      '3h 20m',
      '45 min',
      '20m + 45m',
      '1h * 2h',
      '1h / 0',
      '2 / 1h',
      '1h + 5',
      '1h + 5 km',
      '1h +',
      '+ 1h',
      '1 month + 2 days',
      '1h + 9e99h',
      '',
    ]) {
      assert.equal(readSpanSum(typed), null, typed);
    }
  });

  test('pixels with nothing to measure them by', () => {
    const separators = separatorsOf('en-US');
    for (const typed of ['1920px', '1920px in cm', '220 ppi', '10 cm in px']) {
      assert.equal(readScreen(typed, separators), null, typed);
    }
  });

  test('something too long is not read at all', () => {
    const long = `${'1h + '.repeat(50)}1h`;
    assert.equal(readCalculation(long, separatorsOf('en-US')), null);
    assert.equal(looksNumeric(long), false);
  });
});

describe('a length of time, written', () => {
  test('hours stay hours unless days were typed', () => {
    assert.equal(writeSpan({ seconds: 30 * 3600, days: false }), '30 h');
    assert.equal(writeSpan({ seconds: 30 * 3600, days: true }), '1 day 6 h');
  });

  test('nothing, and less than nothing', () => {
    assert.equal(writeSpan({ seconds: 0, days: false }), '0 min');
    assert.equal(writeSpan({ seconds: -90, days: false }), '−1 min 30 s');
  });

  test('a third of a minute has no stray digits', () => {
    assert.equal(answerTo('1 min / 3')?.result, '20 s');
    assert.equal(answerTo('1h / 7')?.result, '8 min 34.286 s');
  });
});
