import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  argumentsOf,
  fill,
  type FillContext,
  TemplateError,
  templateProblem,
  usesField,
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

describe('modifiers', () => {
  test('each one', () => {
    const clipboard = '  Hello, “Wörld” & a/b?  ';
    for (const [modifier, expected] of [
      ['uppercase', '  HELLO, “WÖRLD” & A/B?  '],
      ['lowercase', '  hello, “wörld” & a/b?  '],
      ['trim', 'Hello, “Wörld” & a/b?'],
      [
        'percent-encode',
        '%20%20Hello%2C%20%E2%80%9CW%C3%B6rld%E2%80%9D%20%26%20a%2Fb%3F%20%20',
      ],
      ['json-encode', '"  Hello, “Wörld” & a/b?  "'],
    ] as const) {
      assert.equal(text(`{clipboard | ${modifier}}`, { clipboard }), expected);
      assert.equal(templateProblem(`{clipboard | ${modifier}}`), null);
    }
  });

  test('json-encode gives a whole JSON string', () => {
    const clipboard = 'a "b"\n\\c\t\u0001\ud83d';
    const made = text('{"text": {clipboard | json-encode}}', { clipboard });
    assert.deepEqual(JSON.parse(made), { text: clipboard });
    assert.equal(text('{selection|json-encode}', { selection: null }), '""');
  });

  test('percent-encode doesn’t throw on half a character', () => {
    assert.equal(
      text('{clipboard | percent-encode}', { clipboard: 'a\ud83d' }),
      'a%EF%BF%BD',
    );
  });

  test('chains run left to right', () => {
    const clipboard = ' A b ';
    assert.equal(text('{clipboard | trim | uppercase}', { clipboard }), 'A B');
    assert.equal(
      text('{clipboard | json-encode | percent-encode}', { clipboard }),
      '%22%20A%20b%20%22',
    );
    assert.equal(
      text('{clipboard | percent-encode | json-encode}', { clipboard }),
      '"%20A%20b%20"',
    );
    assert.equal(
      text('{clipboard|trim|lowercase|trim|uppercase}', { clipboard }),
      'A B',
    );
  });

  test('on every kind of value, after its attributes', () => {
    assert.equal(
      text('{selection | uppercase} {date format="EEEE" | lowercase}'),
      'CHOSEN WORDS monday',
    );
    assert.equal(text('{uuid|uppercase}', { uuid: () => 'ab-cd' }), 'AB-CD');
    assert.equal(text('{calculator | trim}', { calculator: ' 42 ' }), '42');
    assert.equal(
      text('{argument name=to|uppercase} {query default=" x " | trim}.', {
        args: { to: 'ann' },
      }),
      'ANN x.',
    );
  });

  test('an argument is asked for once, however each use changes it', () => {
    const template = '{query} {query | uppercase} {query | json-encode}';
    assert.deepEqual(argumentsOf(template), [{ name: 'query' }]);
    assert.deepEqual(filled(template, { args: { query: 'hi' } }), {
      text: 'hi HI "hi"',
      missing: [],
    });
    assert.deepEqual(filled('[{query | uppercase}]').missing, [
      { name: 'query' },
    ]);
  });

  test('in a link the value is still encoded, after them', () => {
    assert.equal(
      link('https://e.com/?q={query | trim | uppercase}', {
        args: { query: ' a&b ' },
      }),
      'https://e.com/?q=A%26B',
    );
    // Asked for by name, it is done once more: for a link inside a link.
    assert.equal(
      link('https://e.com/?next={query | percent-encode}', {
        args: { query: 'a b' },
      }),
      'https://e.com/?next=a%2520b',
    );
  });

  test('one that isn’t stays as text, and is a problem', () => {
    for (const template of [
      '{clipboard | shout}',
      '{clipboard | trim | shout}',
      '{date format="yyyy" | upper}',
      '{clipboard | constructor}',
      '{clipboard | tostring}',
    ]) {
      assert.match(templateProblem(template) ?? '', /isn’t a modifier/);
      assert.deepEqual(filled(template), { text: template, missing: [] });
    }
    // Nothing a modifier's name could be: not read as a placeholder at all.
    for (const template of [
      '{clipboard |}',
      '{clipboard | }',
      '{clipboard | Trim}',
      '{clipboard || trim}',
      '{clipboard | trim uppercase}',
      '{clipboard | trim format="x"}',
      '{clipboard trim}',
    ]) {
      assert.equal(templateProblem(template), null);
      assert.equal(text(template), template);
    }
  });

  test('the cursor has nothing to change', () => {
    assert.match(templateProblem('{cursor | trim}') ?? '', /no text/);
    assert.deepEqual(filled('a{cursor | trim}b'), {
      text: 'a{cursor | trim}b',
      missing: [],
    });
  });

  test('a value is never read for modifiers', () => {
    assert.equal(
      text('{clipboard}', { clipboard: '{date | uppercase} | trim' }),
      '{date | uppercase} | trim',
    );
  });
});

describe('nesting', () => {
  test('a placeholder inside another is refused, and both stay', () => {
    for (const template of [
      '{clipboard | {date}}',
      '{clipboard {selection}}',
      '{date format={time}}',
      '{date format="{time}"}',
      '{argument name="x" default="{clipboard | trim}"}',
      '{argument name="x" default="} {date} "}',
      '{query default=“{uuid}”}',
      '{calculator | trim | {clipboard | uppercase} }',
    ]) {
      assert.match(templateProblem(template) ?? '', /inside another/);
      assert.deepEqual(filled(template), { text: template, missing: [] });
      assert.deepEqual(argumentsOf(template), []);
    }
  });

  test('side by side, or in other braces, isn’t nesting', () => {
    assert.equal(templateProblem('{date}{time} {{uuid}} {foo {date}}'), null);
    assert.equal(templateProblem('{argument name="x" default="{a}"}'), null);
    assert.equal(text('{{clipboard | uppercase}}'), '{COPIED & PASTED}');
    assert.equal(text('{dates {uuid}}'), `{dates ${context.uuid()}}`);
  });
});

describe('the calculator and the browser tab', () => {
  test('{calculator} is the last answer, or nothing', () => {
    assert.equal(
      text('={calculator}', { calculator: '1234.5 km' }),
      '=1234.5 km',
    );
    assert.equal(link('{calculator}', { calculator: '50 %' }), '50%20%25');
    for (const none of [undefined, null, '']) {
      assert.equal(text('[{calculator}]', { calculator: none }), '[]');
    }
    assert.match(
      templateProblem('{calculator format="x"}') ?? '',
      /doesn’t take/,
    );
  });

  test('{browser-tab} is a placeholder, empty when there is no tab', () => {
    assert.equal(templateProblem('{browser-tab}'), null);
    for (const none of [undefined, null]) {
      assert.equal(text('[{browser-tab}]', { browserTab: none }), '[]');
      assert.equal(
        text('[{browser-tab part="title"}]', { browserTab: none }),
        '[]',
      );
    }
    assert.equal(text('{browser-tabs} {browser}'), '{browser-tabs} {browser}');
  });

  const browserTab = {
    url: 'https://www.example.com/a?b=c&d',
    title: 'An “Example” & More',
    domain: 'example.com',
  };

  test('{browser-tab} is its url, title or domain', () => {
    assert.equal(
      text(
        '{browser-tab} | {browser-tab part="url"} | {browser-tab part=title} | {browser-tab part=“domain”}',
        { browserTab },
      ),
      'https://www.example.com/a?b=c&d | https://www.example.com/a?b=c&d | An “Example” & More | example.com',
    );
    assert.equal(
      text('{browser-tab part="domain" | uppercase}', { browserTab }),
      'EXAMPLE.COM',
    );
    // Encoded for a link as any other value.
    assert.equal(
      link('https://e.com/?u={browser-tab}&t={browser-tab part="title"}', {
        browserTab,
      }),
      'https://e.com/?u=https%3A%2F%2Fwww.example.com%2Fa%3Fb%3Dc%26d&t=An%20%E2%80%9CExample%E2%80%9D%20%26%20More',
    );
  });

  test('{browser-tab} refuses a part it hasn’t', () => {
    assert.equal(
      templateProblem('{browser-tab part="host"}'),
      '“host” isn’t url, title or domain',
    );
    assert.match(
      templateProblem('{browser-tab format="x"}') ?? '',
      /doesn’t take/,
    );
    assert.match(
      templateProblem('{clipboard part="url"}') ?? '',
      /doesn’t take/,
    );
    // Left as it is, as any placeholder that can't be read.
    assert.equal(
      text('{browser-tab part="host"}', { browserTab }),
      '{browser-tab part="host"}',
    );
  });
});

describe('usesField', () => {
  test('with modifiers or without, but not as text', () => {
    assert.ok(usesField('a {clipboard} b', 'clipboard'));
    assert.ok(usesField('{clipboard | trim | uppercase}', 'clipboard'));
    assert.ok(usesField('{selection|trim}', 'selection'));
    assert.ok(usesField('{calculator }', 'calculator'));
    assert.ok(usesField('{browser-tab}', 'browser-tab'));
    assert.ok(usesField('{browser-tab part="title" | trim}', 'browser-tab'));
    assert.ok(!usesField('{browser-tab part="host"}', 'browser-tab'));
    assert.ok(!usesField('{clipboard}', 'selection'));
    assert.ok(!usesField('{clipboard | shout}', 'clipboard'));
    assert.ok(!usesField('{date format="{clipboard}"}', 'clipboard'));
    assert.ok(!usesField('{ clipboard } clipboard', 'clipboard'));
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
    '{date | ',
    '{clipboard | trim',
    '{clipboard |trim {',
    '{date format="{date ',
  ]) {
    fill(piece.repeat(5000), context, { encode: 'none' });
  }
  fill('{uuid}'.repeat(5000), context, { encode: 'url' });
  assert.ok(performance.now() - started < 1000);
});
