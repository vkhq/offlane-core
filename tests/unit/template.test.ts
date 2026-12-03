import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  argumentsOf,
  fill,
  type FillContext,
  TemplateError,
  templateProblem,
} from '../../shared/launcher/template';

/** Monday 30 November 2026, 17:30:05 in Delhi. */
const context: FillContext = {
  now: Date.UTC(2026, 10, 30, 12, 0, 5),
  timeZone: 'Asia/Kolkata',
  locale: 'en-US',
  uuid: () => '00000000-0000-4000-8000-000000000001',
  clipboard: 'copied & pasted',
  selection: 'chosen words',
};

const filled = (
  template: string,
  more: Partial<FillContext> = {},
  encode: 'url' | 'none' = 'none',
) => fill(template, { ...context, ...more }, { encode });
const text = (template: string, more?: Partial<FillContext>) =>
  filled(template, more).text;
const link = (template: string, more?: Partial<FillContext>) =>
  filled(template, more, 'url').text;

describe('placeholders', () => {
  test('plain text is as it was', () => {
    assert.deepEqual(filled('Hello\n$1 $& %20'), {
      text: 'Hello\n$1 $& %20',
      missing: [],
    });
    assert.equal(text(''), '');
  });

  test('clipboard and selection', () => {
    assert.equal(
      text('[{clipboard}] [{selection}]'),
      '[copied & pasted] [chosen words]',
    );
    for (const none of [undefined, null, '']) {
      assert.equal(
        text('[{clipboard}{selection}]', { clipboard: none, selection: none }),
        '[]',
      );
    }
  });

  test('uuid, a new one each time', () => {
    let made = 0;
    assert.equal(
      text('{uuid} {uuid}', { uuid: () => `id${++made}` }),
      'id1 id2',
    );
  });

  test('date, time and datetime, as the locale writes them', () => {
    assert.equal(text('{date}'), 'Nov 30, 2026');
    assert.equal(text('{time}'), '5:30 PM');
    assert.equal(text('{datetime}'), 'Nov 30, 2026, 5:30 PM');
    const german = { locale: 'de-DE' };
    assert.equal(text('{date} {time}', german), '30.11.2026 17:30');
    assert.equal(text('{date}', { locale: 'ar-EG' }).match(/[٠-٩]/), null);
    assert.equal(text('{date}', { locale: 'not a locale' }), 'Nov 30, 2026');
  });

  test('the date is the one where the person is', () => {
    const late = Date.UTC(2026, 10, 30, 20, 0);
    assert.equal(text('{date}', { now: late }), 'Dec 1, 2026');
    assert.equal(
      text('{date}', { now: late, timeZone: 'America/New_York' }),
      'Nov 30, 2026',
    );
  });

  test('cursor: where it is in what comes out', () => {
    assert.deepEqual(
      filled('Hi {query},\n{cursor}\nBye', { args: { query: 'Sam' } }),
      {
        text: 'Hi Sam,\n\nBye',
        cursorOffset: 8,
        missing: [],
      },
    );
    assert.equal(filled('{cursor}x').cursorOffset, 0);
    assert.equal(filled('none').cursorOffset, undefined);
    // The first, if there are more; none of them shows.
    assert.deepEqual(filled('a{cursor}b{cursor}c'), {
      text: 'abc',
      cursorOffset: 1,
      missing: [],
    });
  });

  test('what isn’t a placeholder stays', () => {
    for (const other of [
      '{}',
      '{foo}',
      '{Date}',
      '{date',
      'date}',
      '{date: 1}',
      '{ date }',
      '{dates}',
      '{"query": 1}',
      '${name}',
      'if (a) { b }',
    ]) {
      assert.equal(text(other), other);
    }
    assert.equal(text('{{uuid}}'), `{${context.uuid()}}`);
    assert.equal(text('{date }'), 'Nov 30, 2026');
  });

  test('what is put in is never filled itself', () => {
    assert.equal(
      text('{clipboard} {query}', {
        clipboard: '{uuid} {query} $&',
        args: { query: '{selection}' },
      }),
      '{uuid} {query} $& {selection}',
    );
  });
});

describe('formats', () => {
  const written: [string, string][] = [
    ['yyyy-MM-dd', '2026-11-30'],
    ['YYYY/MM/DD', '2026/11/30'],
    ['d.M.yy', '30.11.26'],
    ['EEE d MMM', 'Mon 30 Nov'],
    ['EEEE, MMMM d', 'Monday, November 30'],
    ['HH:mm:ss', '17:30:05'],
    ['h:mm a', '5:30 PM'],
    ['hh.mm', '05.30'],
    ['yyyy-MM-ddTHH:mm', '2026-11-30T17:30'],
    ["d MMMM 'at' H", '30 November at 17'],
    ["h 'o''clock'", "5 o'clock"],
  ];
  for (const [format, expected] of written) {
    test(`${format} is ${expected}`, () => {
      assert.equal(text(`{date format="${format}"}`), expected);
      // Any of the three takes any format.
      assert.equal(text(`{time format="${format}"}`), expected);
      assert.equal(text(`{datetime format="${format}"}`), expected);
    });
  }

  test('names are the locale’s', () => {
    const format = '{date format="EEEE d MMMM"}';
    assert.equal(text(format, { locale: 'fr-FR' }), 'lundi 30 novembre');
    assert.equal(text(format, { locale: 'ru-RU' }), 'понедельник 30 ноября');
    assert.equal(text('{date format="MMMM"}', { locale: 'ru-RU' }), 'ноябрь');
  });

  test('midnight and noon', () => {
    const at = (hour: number) => ({
      now: Date.UTC(2026, 0, 1, hour),
      timeZone: 'UTC',
    });
    assert.equal(text('{time format="H h a"}', at(0)), '0 12 AM');
    assert.equal(text('{time format="H h a"}', at(12)), '12 12 PM');
  });
});

describe('offsets', () => {
  const offset = (value: string, more?: Partial<FillContext>) =>
    text(`{date format="yyyy-MM-dd HH:mm" offset="${value}"}`, more);

  test('years, months, weeks, days, hours and minutes', () => {
    assert.equal(offset('+3d'), '2026-12-03 17:30');
    assert.equal(offset('3d'), '2026-12-03 17:30');
    assert.equal(offset('-1w'), '2026-11-23 17:30');
    assert.equal(offset('+1M'), '2026-12-30 17:30');
    assert.equal(offset('+1y'), '2027-11-30 17:30');
    assert.equal(offset('+90m'), '2026-11-30 19:00');
    assert.equal(offset('+8h'), '2026-12-01 01:30');
    assert.equal(offset('+1M -2d +1h'), '2026-12-28 18:30');
    assert.equal(offset('+1d+1h'), '2026-12-01 18:30');
  });

  test('a month without that day ends on its last', () => {
    assert.equal(offset('+3M'), '2027-02-28 17:30');
  });

  test('a day is a day when clocks change; an hour is an hour', () => {
    const eve = {
      now: Date.UTC(2026, 2, 8, 4, 30),
      timeZone: 'America/New_York',
    };
    assert.equal(offset('0d', eve), '2026-03-07 23:30');
    assert.equal(offset('+1d', eve), '2026-03-08 23:30');
    assert.equal(offset('+3h', eve), '2026-03-08 03:30');
  });

  test('works with no format, and on time', () => {
    assert.equal(text('{date offset="+3d"}'), 'Dec 3, 2026');
    assert.equal(text('{date offset=+3d}'), 'Dec 3, 2026');
    assert.equal(text('{time offset="-30m"}'), '5:00 PM');
  });

  test('one that isn’t stays as it is, and is a problem', () => {
    for (const bad of ['soon', '+3', '+3q', '', '+99999d']) {
      const template = `{date offset="${bad}"}`;
      assert.equal(text(template), template);
      assert.match(templateProblem(template) ?? '', /isn’t an offset/);
    }
  });

  test('the furthest is still a date', () => {
    assert.match(offset('+9999y+9999y+9999y+9999y+9999y+9999y'), /^\d{5}-/);
  });
});

describe('arguments', () => {
  test('by name, however often each is used', () => {
    assert.equal(
      text('{argument name="a"}-{argument name="b"}-{argument name="a"}', {
        args: { a: '1', b: '2', c: '3' },
      }),
      '1-2-1',
    );
  });

  test('{query} is {argument name="query"}', () => {
    const args = { query: 'cats' };
    assert.equal(
      text('{query} {argument name="query"}', { args }),
      'cats cats',
    );
    assert.deepEqual(argumentsOf('{query} {argument name="query"}'), [
      { name: 'query' },
    ]);
  });

  test('one with no value or default is missing, and empty', () => {
    assert.deepEqual(filled('[{query}] [{argument name="x"}]'), {
      text: '[] []',
      missing: [{ name: 'query' }, { name: 'x' }],
    });
    assert.deepEqual(filled('[{query}]', { args: { x: '1' } }).missing, [
      { name: 'query' },
    ]);
  });

  test('a default stands in, but not for a value', () => {
    const template = '{argument name="x" default="y"}';
    assert.deepEqual(filled(template), { text: 'y', missing: [] });
    assert.equal(text(template, { args: { x: '' } }), 'y');
    assert.equal(text(template, { args: { x: 'z' } }), 'z');
    assert.deepEqual(filled('[{argument name="x" default=""}]'), {
      text: '[]',
      missing: [],
    });
    assert.equal(text('{query default="cats"}'), 'cats');
  });

  test('one left empty on purpose isn’t missing', () => {
    assert.deepEqual(filled('[{query}]', { args: { query: '' } }), {
      text: '[]',
      missing: [],
    });
  });

  test('a default said once does for every use', () => {
    assert.equal(
      text('{argument name="x"}{argument name="x" default="y"}'),
      'yy',
    );
  });

  test('options: one of them, or it is missing', () => {
    const template = '{argument name="to" options="English, French,"}';
    const spec = { name: 'to', options: ['English', 'French'] };
    assert.deepEqual(argumentsOf(template), [spec]);
    assert.equal(text(template, { args: { to: 'french' } }), 'French');
    for (const to of ['Klingon', '']) {
      assert.deepEqual(filled(template, { args: { to } }).missing, [spec]);
    }
  });

  test('a name from Object itself is just a name', () => {
    for (const name of ['constructor', '__proto__', 'toString']) {
      const template = `{argument name="${name}"}`;
      assert.deepEqual(filled(template, { args: {} }), {
        text: '',
        missing: [{ name }],
      });
    }
  });

  test('3 at most', () => {
    const argument = (name: string) => `{argument name="${name}"}`;
    const three = ['a', 'b', 'c'].map(argument).join('') + argument('a');
    assert.equal(filled(three).missing.length, 3);
    assert.equal(templateProblem(three), null);
    const four = `${three}{query}`;
    assert.throws(() => filled(four), TemplateError);
    assert.match(templateProblem(four) ?? '', /3 things at most/);
  });
});

describe('attributes', () => {
  test('in any quotes, or none', () => {
    const args = { 'two words': 'ok' };
    for (const quoted of ['"two words"', "'two words'", '“two words”']) {
      assert.equal(text(`{argument name=${quoted}}`, { args }), 'ok');
    }
    assert.equal(text('{argument name = x}', { args: { x: '1' } }), '1');
    assert.equal(text('{argument name="x" default="a}b"}'), 'a}b');
    assert.equal(
      text(String.raw`{argument name="x" default="\"q\" \\"}`),
      '"q" \\',
    );
  });

  test('one a placeholder doesn’t take, or a missing name, is a problem', () => {
    for (const [template, problem] of [
      ['{uuid format="x"}', /doesn’t take “format”/],
      ['{date name="x"}', /doesn’t take “name”/],
      ['{query name="x"}', /doesn’t take “name”/],
      ['{argument}', /needs a name/],
      ['{argument name=" "}', /needs a name/],
    ] as const) {
      assert.match(templateProblem(template) ?? '', problem);
      assert.deepEqual(filled(template), { text: template, missing: [] });
    }
    assert.equal(templateProblem('{foo} {date} text'), null);
  });
});

describe('encoding', () => {
  test('values are encoded for a link; its own text isn’t', () => {
    assert.equal(
      link('https://e.com/?a=b&q={query}#x y', {
        args: { query: 'a&b=c #/?é' },
      }),
      'https://e.com/?a=b&q=a%26b%3Dc%20%23%2F%3F%C3%A9#x y',
    );
  });

  test('every kind of value is', () => {
    assert.equal(
      link('{clipboard}|{selection}|{date}|{argument name="x" default="a b"}'),
      'copied%20%26%20pasted|chosen%20words|Nov%2030%2C%202026|a%20b',
    );
  });

  test('a value can’t change where a link goes', () => {
    const args = { query: '@evil.com/../?x=javascript:' };
    const url = new URL(link('https://e.com/{query}', { args }));
    assert.equal(url.host, 'e.com');
    assert.equal(url.search, '');
  });

  test('half a character doesn’t throw', () => {
    assert.equal(link('{query}', { args: { query: 'a\ud83d' } }), 'a%EF%BF%BD');
  });

  test('the cursor counts what was encoded', () => {
    assert.equal(
      filled('{query}{cursor}', { args: { query: ' ' } }, 'url').cursorOffset,
      3,
    );
  });
});

test('long nonsense is quick', () => {
  const started = performance.now();
  for (const piece of [
    '{',
    '{date ',
    '{date format="',
    '{argument name="x" ',
    "{query default='\\",
    '{date a=b ',
  ]) {
    fill(piece.repeat(5000), context, { encode: 'none' });
  }
  fill('{uuid}'.repeat(5000), context, { encode: 'url' });
  assert.ok(performance.now() - started < 1000);
});
