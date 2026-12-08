// SPDX-License-Identifier: GPL-3.0-or-later
// A colour scheme: what it holds, whether it is well formed, whether its
// text can be read, and how it goes out to a file or a link and comes back.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  contrast,
  contrastProblems,
  hexOf,
  MAX_SCHEME_NAME,
  MAX_SCHEME_TEXT,
  moreContrast,
  readableScheme,
  rgbaOf,
  SCHEME_TOKENS,
  type SchemeBody,
  schemeBodyOf,
  schemeColoursOf,
  schemeCss,
  schemeFileName,
  schemeFileText,
  schemeFromFileText,
  schemeFromLink,
  schemeLink,
  schemeLinkPayload,
  schemeProblems,
  TEXT_CONTRAST,
  withAlpha,
} from '../../../shared/launcher/scheme';
import {
  BUILT_IN_SCHEMES,
  DEFAULT_SCHEME_ID,
  isBuiltInScheme,
} from '../../../shared/launcher/schemeBuiltIns';

/** The launcher's own scheme, and a copy of it to spoil. */
const [own] = BUILT_IN_SCHEMES;
const body = (): SchemeBody =>
  JSON.parse(
    JSON.stringify({ name: 'Mine', light: own.light, dark: own.dark }),
  ) as SchemeBody;

describe('a scheme’s tokens', () => {
  test('are the launcher’s colour tokens, every one and no other', () => {
    // What every face draws by, and what a file or a link carries: a
    // token added, dropped or renamed changes the format, so they are
    // written out here once more.
    assert.deepEqual(
      [...SCHEME_TOKENS],
      [
        'tint',
        'ink',
        'soft',
        'faint',
        'active',
        'bar',
        'line',
        'menu',
        'field',
        'focus',
        'focus-edge',
        'focus-strong',
        'error',
        'error-soft',
        'danger',
        'done',
        'insert',
        'insert-hover',
        'calc-unit',
        'calc-operator',
        'icon-tile',
      ],
    );
    for (const scheme of BUILT_IN_SCHEMES) {
      assert.deepEqual(
        Object.keys(scheme.light).sort(),
        [...SCHEME_TOKENS].sort(),
      );
      assert.deepEqual(
        Object.keys(scheme.dark).sort(),
        [...SCHEME_TOKENS].sort(),
      );
    }
  });

  test('Increase Contrast strengthens the soft colours, and weakens none', () => {
    const more = moreContrast(own.dark);
    assert.equal(more.ink, own.dark.ink);
    assert.equal(more.soft, hexOf({ ...rgbaOf(own.dark.soft), a: 0.85 }));
    assert.equal(more.line, hexOf({ ...rgbaOf(own.dark.line), a: 0.5 }));
    for (const token of SCHEME_TOKENS) {
      assert.ok(rgbaOf(more[token]).a >= rgbaOf(own.dark[token]).a, token);
    }
    // One already stronger is left as it is.
    const strong = { ...own.dark, soft: '#ffffff' };
    assert.equal(moreContrast(strong).soft, '#ffffff');
  });

  test('there are six schemes of Offlane’s own, each readable in both sets', () => {
    assert.equal(BUILT_IN_SCHEMES.length, 6);
    assert.equal(own.id, DEFAULT_SCHEME_ID);
    assert.equal(new Set(BUILT_IN_SCHEMES.map(({ id }) => id)).size, 6);
    assert.equal(new Set(BUILT_IN_SCHEMES.map(({ name }) => name)).size, 6);
    for (const scheme of BUILT_IN_SCHEMES) {
      assert.ok(isBuiltInScheme(scheme.id));
      assert.deepEqual(schemeBodyOf(scheme), {
        name: scheme.name,
        light: scheme.light,
        dark: scheme.dark,
      });
      assert.deepEqual(schemeProblems(scheme), [], scheme.name);
    }
    assert.ok(!isBuiltInScheme('custom-1'));
  });
});

describe('a scheme as given', () => {
  test('is its name and both sets, with colours in lower case', () => {
    const given = body();
    given.name = '  Mine  ';
    given.dark.ink = '#FFFFFF';
    const read = schemeBodyOf({ ...given, id: 'x', more: 1 });
    assert.equal(read.name, 'Mine');
    assert.equal(read.dark.ink, '#ffffff');
    assert.deepEqual(Object.keys(read), ['name', 'light', 'dark']);
  });

  test('is refused without a name, or with one too long or on two lines', () => {
    for (const name of [undefined, 7, '', '   ']) {
      assert.throws(() => schemeBodyOf({ ...body(), name }), /needs a name/);
    }
    for (const name of ['x'.repeat(MAX_SCHEME_NAME + 1), 'a\nb', 'a b']) {
      assert.throws(() => schemeBodyOf({ ...body(), name }), /at most 40/);
    }
    assert.equal(
      schemeBodyOf({ ...body(), name: 'x'.repeat(MAX_SCHEME_NAME) }).name
        .length,
      MAX_SCHEME_NAME,
    );
  });

  test('is refused when it isn’t a scheme at all', () => {
    for (const raw of [null, undefined, 'scheme', 4, [], [body()]]) {
      assert.throws(() => schemeBodyOf(raw), /isn’t a colour scheme/);
    }
    assert.throws(
      () => schemeBodyOf({ name: 'Mine', dark: own.dark }),
      /no light colours/,
    );
    assert.throws(
      () => schemeBodyOf({ name: 'Mine', light: own.light, dark: [] }),
      /no dark colours/,
    );
  });

  test('is refused with a colour missing, extra or not a colour', () => {
    const missing = body();
    delete (missing.dark as Partial<typeof missing.dark>).ink;
    assert.throws(() => schemeBodyOf(missing), /Dark: .*missing “ink”/);

    const extra = body();
    (extra.light as Record<string, string>)['background-image'] = '#ffffff';
    assert.throws(() => schemeBodyOf(extra), /Light: .*doesn’t have/);

    for (const colour of [
      'red',
      '#fff',
      '#12345',
      '#1234567',
      'rgb(0 0 0)',
      '#gggggg',
      '#ffffff;}',
      'url(x)',
      'var(--x)',
      '',
      7,
      null,
    ]) {
      const bad = body();
      (bad.dark as Record<string, unknown>).soft = colour;
      assert.throws(() => schemeBodyOf(bad), /Dark: /, String(colour));
    }
  });

  test('a set inherited from elsewhere counts for nothing', () => {
    const inherited = Object.create(own.dark) as unknown;
    assert.throws(() => schemeColoursOf(inherited, 'dark'), /missing/);
  });
});

describe('contrast', () => {
  test('is WCAG’s, from 1 to 21', () => {
    const black = rgbaOf('#000000');
    const white = rgbaOf('#ffffff');
    assert.equal(contrast(white, black), 21);
    assert.equal(contrast(black, black), 1);
    // The grey that just passes on white, and the one that just doesn't.
    assert.ok(contrast(rgbaOf('#767676'), white) >= TEXT_CONTRAST);
    assert.ok(contrast(rgbaOf('#777777'), white) < TEXT_CONTRAST);
  });

  test('see-through text is judged as it is drawn, on its ground', () => {
    const white = rgbaOf('#ffffff');
    const ground = rgbaOf('#000000');
    assert.ok(contrast(rgbaOf('#ffffff80'), ground) < contrast(white, ground));
    assert.equal(contrast(rgbaOf('#ffffff00'), ground), 1);
    assert.equal(withAlpha('#ffffff', 0.5), '#ffffff80');
    assert.equal(withAlpha('#ffffff80', 1), '#ffffff');
  });

  test('a scheme whose text falls below 4.5:1 is refused, saying which', () => {
    const dim = body();
    dim.dark.soft = '#ffffff40';
    const problems = schemeProblems(dim);
    assert.ok(problems.length > 0);
    for (const problem of problems) {
      assert.equal(problem.mode, 'dark');
      assert.equal(problem.token, 'soft');
      assert.equal(problem.least, TEXT_CONTRAST);
      assert.ok(problem.ratio < TEXT_CONTRAST);
    }
    assert.throws(
      () => readableScheme(dim),
      /^Error: Dark: Subtitles on the panel have a contrast of \d\.\d:1\. They need at least 4\.5:1\.$/,
    );
    // The same scheme, well formed, is still read where contrast isn't
    // asked about.
    assert.equal(schemeBodyOf(dim).dark.soft, '#ffffff40');
  });

  test('a contrast just short of 4.5 is never said to be 4.5', () => {
    // Opaque grounds, so the numbers are the colours' own.
    const set = { ...own.light, tint: '#ffffff', ink: '#777777' };
    const [problem] = contrastProblems(set, 'light');
    assert.equal(problem.token, 'ink');
    assert.ok(problem.ratio > 4.45 && problem.ratio < 4.5);
    assert.match(problem.message, /contrast of 4\.4:1/);
  });

  test('text is judged on every ground it is drawn on', () => {
    // Readable on the panel, lost on a selected row made nearly as light.
    const set = { ...own.dark, active: '#ffffffd0' };
    const problems = contrastProblems(set, 'dark');
    assert.ok(problems.some((one) => /selected row/.test(one.message)));
    assert.ok(problems.every((one) => !/on the panel/.test(one.message)));
    // And in the actions menu.
    const menu = contrastProblems({ ...own.dark, menu: '#f0f0f0' }, 'dark');
    assert.ok(menu.some((one) => /actions menu/.test(one.message)));
  });

  test('each set is judged on its own', () => {
    const dim = body();
    dim.light.error = '#ffd0d0';
    const problems = schemeProblems(dim);
    assert.deepEqual([...new Set(problems.map((one) => one.mode))], ['light']);
    assert.throws(() => readableScheme(dim), /^Error: Light: Errors/);
  });

  test('a placeholder may be fainter than text, but not than 3:1', () => {
    assert.deepEqual(contrastProblems(own.dark, 'dark'), []);
    const faint = contrastProblems({ ...own.dark, faint: '#ffffff30' }, 'dark');
    assert.equal(faint.length, 1);
    assert.equal(faint[0].least, 3);
  });
});

describe('a scheme as CSS', () => {
  test('sets every colour token, and Increase Contrast’s', () => {
    const text = schemeCss(own.light, 'light');
    for (const token of SCHEME_TOKENS) {
      assert.ok(
        text.includes(`--color-launcher-${token}:${own.light[token]};`),
        token,
      );
    }
    assert.match(
      text,
      /^html:root\{[^{}]+\}@media \(prefers-contrast: more\)\{html:root\{[^{}]+\}\}$/,
    );
  });

  test('is never made from what isn’t a whole set of colours', () => {
    const bad = { ...own.dark, ink: '#fff;} body{display:none' };
    assert.throws(() => schemeCss(bad, 'dark'));
    assert.throws(() => schemeCss({} as typeof own.dark, 'dark'));
  });
});

describe('a scheme’s file', () => {
  test('holds the scheme, and gives it back', () => {
    const text = schemeFileText({ ...body(), name: 'Mine' });
    assert.deepEqual(schemeFromFileText(text), body());
    assert.ok(text.endsWith('}\n'));
    // No id goes out: it is given afresh where the scheme comes in.
    assert.ok(!('id' in (JSON.parse(schemeFileText(own)) as object)));
  });

  test('is named for its scheme, as far as a file’s name can be', () => {
    assert.equal(schemeFileName('Sand'), 'Sand.json');
    assert.equal(schemeFileName('../../etc/passwd'), 'etcpasswd.json');
    assert.equal(schemeFileName('a/b:c'), 'abc.json');
    assert.equal(schemeFileName('///'), 'Colour Scheme.json');
    assert.equal(schemeFileName('Été 2'), 'Été 2.json');
  });

  test('is refused when it isn’t one', () => {
    const whole = JSON.parse(schemeFileText(body())) as Record<string, unknown>;
    const file = (change: Record<string, unknown>) =>
      JSON.stringify({ ...whole, ...change });
    for (const text of [
      '',
      'not json',
      '[]',
      'null',
      '{}',
      JSON.stringify(body()),
      file({ kind: 'something-else' }),
    ]) {
      assert.throws(() => schemeFromFileText(text), /isn’t a colour scheme/);
    }
    assert.throws(
      () => schemeFromFileText(file({ version: 2 })),
      /needs a newer Offlane/,
    );
    assert.throws(() => schemeFromFileText(file({ name: '' })), /needs a name/);
    assert.throws(
      () => schemeFromFileText(file({ dark: { ...own.dark, ink: 'white' } })),
      /Dark: “ink” isn’t a colour/,
    );
    for (const big of ['x'.repeat(MAX_SCHEME_TEXT + 1), 7, null, undefined]) {
      assert.throws(() => schemeFromFileText(big), /too large/);
    }
  });

  test('is refused when its text couldn’t be read', () => {
    const dim = body();
    dim.dark.ink = '#333333';
    assert.throws(
      () => schemeFromFileText(schemeFileText(dim)),
      /Dark: Names .* need at least 4\.5:1/,
    );
  });
});

describe('a scheme’s link', () => {
  test('holds the scheme, and gives it back', () => {
    for (const scheme of BUILT_IN_SCHEMES) {
      const link = schemeLink(scheme);
      assert.match(link, /^offlane:\/\/scheme\/[A-Za-z0-9_-]+$/);
      assert.ok(link.length < 4096);
      assert.deepEqual(schemeFromLink(link), schemeBodyOf(scheme));
    }
    const named = { ...body(), name: 'Été – 夏' };
    assert.equal(schemeFromLink(schemeLink(named)).name, 'Été – 夏');
  });

  test('is told from any other text by what it is made of', () => {
    const link = schemeLink(own);
    assert.equal(
      schemeLinkPayload(link),
      link.slice('offlane://scheme/'.length),
    );
    assert.ok(schemeLinkPayload(link.replace('offlane', 'OFFLANE')));
    for (const raw of [
      'offlane://scheme/',
      'offlane://scheme',
      'offlane://scheme/a b',
      'offlane://scheme/abc/def',
      'offlane://scheme/abc?x=1',
      'offlane://scheme/abc=',
      'offlane://schemes/abc',
      'https://scheme/abc',
      `offlane://scheme/${'a'.repeat(MAX_SCHEME_TEXT * 2)}`,
      7,
      null,
    ]) {
      assert.equal(schemeLinkPayload(raw), null, String(raw).slice(0, 40));
    }
  });

  test('is refused when what it packs is no readable scheme', () => {
    const pack = (text: string) =>
      `offlane://scheme/${Buffer.from(text).toString('base64url')}`;
    assert.throws(() => schemeFromLink('offlane://history'), /This link isn’t/);
    assert.throws(() => schemeFromLink(pack('not json')), /This link isn’t/);
    assert.throws(() => schemeFromLink(pack('{}')), /This link isn’t/);
    // Bytes that aren't text.
    assert.throws(
      () => schemeFromLink('offlane://scheme/_w'),
      /This link isn’t/,
    );
    const dim = body();
    dim.light.soft = '#f0f0f0';
    assert.throws(
      () => schemeFromLink(schemeLink(dim)),
      /Light: Subtitles .* need at least 4\.5:1/,
    );
    assert.throws(
      () =>
        schemeFromLink(
          pack(schemeFileText(body()).replace('"version": 1', '"version": 9')),
        ),
      /needs a newer Offlane/,
    );
  });
});
