// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  COLOUR_FORMATS,
  type Colour,
  colourNames,
  contrastLevel,
  contrastRatio,
  lightenColour,
  mixColours,
  parseColour,
  readColour,
  toOklch,
  writeColour,
} from '../../shared/launcher/calc/colour';
import { checkAnswer } from '../../shared/launcher/calc/types';

const colourOf = (text: string): Colour => {
  const read = parseColour(text);
  assert.ok(read, text);
  return read.colour;
};

/** Each part as one of its 255 steps. */
const bytesOf = ({ red, green, blue, alpha }: Colour) =>
  [red, green, blue, alpha].map((part) => part * 255);

/** That two colours are the same to within one step of each part. */
function assertNear(actual: Colour, expected: Colour, why: string) {
  const [a, b] = [bytesOf(actual), bytesOf(expected)];
  for (const [index, part] of a.entries()) {
    assert.ok(Math.abs(part - b[index]) <= 1, `${why}: ${a} for ${b}`);
  }
}

describe('reading a colour', () => {
  const readings: [string, string][] = [
    // Hex, with 3, 4, 6 and 8 digits.
    ['#e43', '#ee4433'],
    ['#E43', '#ee4433'],
    ['#e438', '#ee443388'],
    ['#e5432a', '#e5432a'],
    ['#E5432A', '#e5432a'],
    ['#e5432a80', '#e5432a80'],
    ['#e5432aff', '#e5432a'],
    // rgb(), old and new.
    ['rgb(229, 67, 42)', '#e5432a'],
    ['rgb(229,67,42)', '#e5432a'],
    ['rgb(229 67 42)', '#e5432a'],
    ['RGB(229 67 42 / 50%)', '#e5432a80'],
    ['rgba(229, 67, 42, 0.5)', '#e5432a80'],
    ['rgba(229, 67, 42, .5)', '#e5432a80'],
    ['rgb(100%, 0%, 50%)', '#ff0080'],
    ['rgb(300, -20, 0)', '#ff0000'],
    // hsl(), with hues in every unit.
    ['hsl(0, 100%, 50%)', '#ff0000'],
    ['hsl(120 100% 25%)', '#008000'],
    ['hsl(120deg 100% 25%)', '#008000'],
    ['hsl(0.5turn 100% 50%)', '#00ffff'],
    ['hsl(200grad 100% 50%)', '#00ffff'],
    ['hsl(3.14159265rad 100% 50%)', '#00ffff'],
    ['hsl(-120, 100%, 50%)', '#0000ff'],
    ['hsl(480, 100%, 50%)', '#00ff00'],
    ['hsla(240, 100%, 50%, 25%)', '#0000ff40'],
    ['hsl(210 50 40)', '#336699'],
    // oklch().
    ['oklch(1 0 0)', '#ffffff'],
    ['oklch(0 0 0)', '#000000'],
    ['oklch(0.628 0.2577 29.23)', '#ff0000'],
    ['oklch(62.8% 0.2577 29.23)', '#ff0000'],
    ['oklch(0.452 0.3132 264.05)', '#0000ff'],
    ['oklch(0.8664 0.2948 142.5 / 0.5)', '#00ff0080'],
    ['oklch(62.8% 64.425% 29.23deg)', '#ff0000'],
    // Names.
    ['red', '#ff0000'],
    ['Red', '#ff0000'],
    ['rebeccapurple', '#663399'],
    ['dark red', '#8b0000'],
    ['grey', '#808080'],
    ['gray', '#808080'],
    ['light slate grey', '#778899'],
    ['transparent', '#00000000'],
    // What this writes for SwiftUI.
    ['Color(red: 0.898, green: 0.263, blue: 0.165)', '#e5432a'],
    ['Color(red: 1, green: 0, blue: 0, opacity: 0.5)', '#ff000080'],
  ];

  for (const [typed, hex] of readings) {
    test(typed, () => {
      assert.equal(writeColour(colourOf(typed), 'hex'), hex);
    });
  }

  test('CSS’s 148 names are all known, either spelling of grey', () => {
    const greys = [...colourNames].filter((name) => name.includes('gray'));
    assert.equal(greys.length, 7);
    assert.equal(colourNames.size - 1 + greys.length, 148);
    for (const name of [...colourNames, ...greys]) {
      assert.ok(parseColour(name.replace('gray', 'grey')), name);
    }
  });

  const refused = [
    '',
    '#',
    '#12',
    '#12345',
    '#1234567',
    '#123456789',
    '#ggg',
    'e5432a',
    'rgb(1, 2)',
    'rgb(1, 2, 3, 4, 5)',
    'rgb(1, 2, x)',
    'rgb(1deg, 2, 3)',
    'rgb(1, 2, 3',
    'hsl(50%, 50%, 50%)',
    'hsl(0, 100%, 50%, 90deg)',
    'oklch(0.5 0.1 50%)',
    'oklch(1turn 0.1 50)',
    'cmyk(0, 0, 0, 1)',
    'redd',
    'Color(red: 1, green: 0)',
  ];
  for (const typed of refused) {
    test(`“${typed}” is not one`, () => {
      assert.equal(parseColour(typed), null);
    });
  }
});

describe('writing a colour', () => {
  test('each format, solid and not', () => {
    const solid = colourOf('#e5432a');
    const faded = colourOf('#e5432a80');
    const written = (colour: Colour) =>
      COLOUR_FORMATS.map((format) => writeColour(colour, format));
    assert.deepEqual(written(solid), [
      '#e5432a',
      'rgb(229, 67, 42)',
      'hsl(8, 78.2%, 53.1%)',
      'oklch(0.6163 0.2026 31.65)',
      'Color(red: 0.898, green: 0.263, blue: 0.165)',
    ]);
    assert.deepEqual(written(faded), [
      '#e5432a80',
      'rgba(229, 67, 42, 0.502)',
      'hsla(8, 78.2%, 53.1%, 0.502)',
      'oklch(0.6163 0.2026 31.65 / 0.502)',
      'Color(red: 0.898, green: 0.263, blue: 0.165, opacity: 0.502)',
    ]);
  });

  test('a grey has no hue', () => {
    assert.equal(writeColour(colourOf('#808080'), 'hsl'), 'hsl(0, 0%, 50.2%)');
    assert.equal(
      writeColour(colourOf('#808080'), 'oklch'),
      'oklch(0.5999 0 0)',
    );
    assert.equal(writeColour(colourOf('white'), 'oklch'), 'oklch(1 0 0)');
  });

  test('OKLCH agrees with the published values of the primaries', () => {
    const near = (name: string, expected: [number, number, number]) => {
      const actual = toOklch(colourOf(name));
      for (const [index, part] of actual.entries()) {
        const room = index === 2 ? 0.05 : 0.0005;
        assert.ok(
          Math.abs(part - expected[index]) < room,
          `${name}: ${actual}`,
        );
      }
    };
    near('red', [0.628, 0.2577, 29.23]);
    near('lime', [0.8664, 0.2948, 142.5]);
    near('blue', [0.452, 0.3132, 264.05]);
  });

  test('every format reads back to within one step, all over sRGB', () => {
    // Every seventeenth step of each part, and a few alphas: 4,096 colours
    // four ways, and more with those that show through.
    const steps = Array.from({ length: 16 }, (_, index) => (index * 17) / 255);
    let checked = 0;
    for (const red of steps) {
      for (const green of steps) {
        for (const blue of steps) {
          const alphas =
            (red + green + blue) % 0.2 < 0.07 ? [1, 0.5, 0.1] : [1];
          for (const alpha of alphas) {
            const colour = { red, green, blue, alpha };
            for (const format of COLOUR_FORMATS) {
              const text = writeColour(colour, format);
              const back = parseColour(text);
              assert.ok(back, text);
              assert.equal(back.clipped, false, text);
              assertNear(back.colour, colour, text);
              checked += 1;
            }
          }
        }
      }
    }
    assert.ok(checked > 4096 * COLOUR_FORMATS.length);
  });

  test('awkward colours read back too', () => {
    for (const hex of ['#010101', '#fefefe', '#01fe01', '#0a0b0c', '#7f807f']) {
      const colour = colourOf(hex);
      for (const format of COLOUR_FORMATS) {
        const back = colourOf(writeColour(colour, format));
        assert.equal(writeColour(back, 'hex'), hex, format);
      }
    }
  });
});

describe('OKLCH outside sRGB', () => {
  test('is clipped to it, and said to be', () => {
    const read = parseColour('oklch(0.7 0.4 150)');
    assert.ok(read?.clipped);
    for (const part of bytesOf(read.colour)) {
      assert.ok(part >= 0 && part <= 255);
    }
    assert.equal(writeColour(read.colour, 'hex'), '#00d600');
    assert.equal(
      readColour('oklch(0.7 0.4 150)')?.expression,
      'oklch(0.7 0.4 150) → Hex, clipped to sRGB',
    );
  });

  test('more lightness than there is, or less chroma, is cut off', () => {
    assert.equal(writeColour(colourOf('oklch(1.5 0 0)'), 'hex'), '#ffffff');
    assert.equal(writeColour(colourOf('oklch(150% 0 0)'), 'hex'), '#ffffff');
    assert.equal(writeColour(colourOf('oklch(0.5 -1 0)'), 'hex'), '#636363');
  });

  test('one inside it is not said to be clipped', () => {
    assert.equal(parseColour('oklch(0.628 0.2577 29.23)')?.clipped, false);
    assert.equal(parseColour('oklch(0.6163 0.2026 31.65)')?.clipped, false);
  });

  test('a clipped colour mixed or lightened is still said to be', () => {
    assert.match(
      readColour('mix oklch(0.7 0.4 150) and white')?.expression ?? '',
      /, clipped to sRGB$/,
    );
    assert.match(
      readColour('darken oklch(0.7 0.4 150)')?.expression ?? '',
      /, clipped to sRGB$/,
    );
  });
});

describe('contrast', () => {
  const ratioOf = (text: string, ground: string) =>
    contrastRatio(colourOf(text), colourOf(ground));

  // The pairs WCAG's own guidance works through.
  const examples: [string, string, number][] = [
    ['#000', '#fff', 21],
    ['#fff', '#000', 21],
    ['#fff', '#fff', 1],
    // The lightest grey that passes AA on white, and the one that just fails.
    ['#767676', '#fff', 4.54],
    ['#777', '#fff', 4.48],
    // The lightest grey that passes AAA on white.
    ['#595959', '#fff', 7],
    // The lightest grey with 3:1 on white, for large text.
    ['#949494', '#fff', 3.03],
    // Pure red, green and blue on white.
    ['#f00', '#fff', 4],
    ['#0f0', '#fff', 1.37],
    ['#00f', '#fff', 8.59],
  ];
  for (const [text, ground, expected] of examples) {
    test(`${text} on ${ground} is ${expected}:1`, () => {
      const ratio = ratioOf(text, ground);
      assert.ok(Math.abs(ratio - expected) < 0.01, String(ratio));
    });
  }

  test('levels', () => {
    assert.equal(contrastLevel(21), 'aaa');
    assert.equal(contrastLevel(7), 'aaa');
    assert.equal(contrastLevel(6.999), 'aa');
    assert.equal(contrastLevel(4.5), 'aa');
    assert.equal(contrastLevel(4.499), 'aa-large');
    assert.equal(contrastLevel(3), 'aa-large');
    assert.equal(contrastLevel(2.999), 'fail');
  });

  test('as answered', () => {
    const answer = readColour('#fff on #e5432a');
    assert.equal(answer?.result, '4.06:1 · AA for large text only');
    assert.equal(answer?.copy, '4.06:1');
    assert.equal(answer?.expression, '#fff on #e5432a');
    assert.deepEqual(answer?.swatch, ['#ffffff', '#e5432a']);
    assert.deepEqual(answer?.copies, []);
    assert.equal(answer?.contrast?.level, 'aa-large');
    assert.equal(readColour('black on white')?.result, '21:1 · AAA');
    assert.equal(readColour('#767676 on white')?.result, '4.54:1 · AA');
    assert.equal(readColour('#ccc on white')?.result, '1.6:1 · Fails AA');
  });

  test('a ratio is cut short, never rounded up to a pass', () => {
    // 4.4776…, which is not 4.48, and never 4.5.
    assert.equal(
      readColour('#777 on #fff')?.result,
      '4.47:1 · AA for large text only',
    );
  });

  test('however it is asked', () => {
    for (const typed of [
      '#fff on #e5432a',
      '#FFF  on  #E5432A',
      'contrast #fff on #e5432a',
      'contrast of #fff and #e5432a',
      'contrast between #fff and #e5432a',
      'contrast #fff with #e5432a',
      '#fff vs #e5432a',
      '#fff against #e5432a',
      'white over rgb(229, 67, 42)',
      '#fff on #e5432a?',
    ]) {
      assert.equal(readColour(typed)?.copy, '4.06:1', typed);
    }
  });

  test('text that shows through is seen over its ground', () => {
    assert.equal(readColour('white at 50% on black')?.copy, '5.28:1');
    assert.equal(readColour('white at 0% on black')?.copy, '1:1');
    // A ground that shows through lies on white.
    assert.equal(readColour('white on black at 0%')?.copy, '1:1');
  });

  test('refusals', () => {
    for (const typed of [
      '#fff on',
      'on #fff',
      '#fff on nothing',
      'turn on wifi',
      'contrast',
      'contrast #fff',
      '#fff and #000',
      // A ratio can't be given as a colour.
      '#fff on #000 in hex',
    ]) {
      assert.equal(readColour(typed), null, typed);
    }
  });
});

describe('questions about colours', () => {
  /** What is typed, the answer, and what it was read as. */
  const table: [string, string, string][] = [
    // Alone: hex as RGB, anything else as hex.
    ['#e5432a', 'rgb(229, 67, 42)', '#e5432a → RGB'],
    ['#E5432A', 'rgb(229, 67, 42)', '#e5432a → RGB'],
    ['#e43', 'rgb(238, 68, 51)', '#e43 → RGB'],
    ['#e5432a80', 'rgba(229, 67, 42, 0.502)', '#e5432a80 → RGB'],
    ['rgb(229, 67, 42)', '#e5432a', 'rgb(229, 67, 42) → Hex'],
    ['hsl(8, 78.2%, 53.1%)', '#e5432a', 'hsl(8, 78.2%, 53.1%) → Hex'],
    [
      'oklch(0.6163 0.2026 31.65)',
      '#e5432a',
      'oklch(0.6163 0.2026 31.65) → Hex',
    ],
    ['= #e5432a', 'rgb(229, 67, 42)', '#e5432a → RGB'],
    // Into a format.
    ['#e5432a in hex', '#e5432a', '#e5432a → Hex'],
    ['#e5432a in rgb', 'rgb(229, 67, 42)', '#e5432a → RGB'],
    ['#e5432a to hsl', 'hsl(8, 78.2%, 53.1%)', '#e5432a → HSL'],
    ['#e5432a as oklch', 'oklch(0.6163 0.2026 31.65)', '#e5432a → OKLCH'],
    [
      '#e5432a into swiftui',
      'Color(red: 0.898, green: 0.263, blue: 0.165)',
      '#e5432a → SwiftUI',
    ],
    [
      '#e5432a in swift',
      'Color(red: 0.898, green: 0.263, blue: 0.165)',
      '#e5432a → SwiftUI',
    ],
    ['convert #e5432a to hsl', 'hsl(8, 78.2%, 53.1%)', '#e5432a → HSL'],
    ['rgb(229 67 42) in hsl', 'hsl(8, 78.2%, 53.1%)', 'rgb(229 67 42) → HSL'],
    ['red in rgb', 'rgb(255, 0, 0)', 'red → RGB'],
    ['tan in hex', '#d2b48c', 'tan → Hex'],
    ['transparent in rgb', 'rgba(0, 0, 0, 0)', 'transparent → RGB'],
    // A name, asked for outright.
    ['=red', '#ff0000', 'red → Hex'],
    ['colour red', '#ff0000', 'red → Hex'],
    ['color dark grey', '#a9a9a9', 'darkgrey → Hex'],
    // Another alpha, in the format the colour came in.
    ['#e5432a at 50%', '#e5432a80', '#e5432a at 50%'],
    ['#e5432a @ 50%', '#e5432a80', '#e5432a at 50%'],
    ['#e5432a with 50% opacity', '#e5432a80', '#e5432a at 50%'],
    ['#e5432a at 0.5 alpha', '#e5432a80', '#e5432a at 50%'],
    ['#e5432a at 12.5%', '#e5432a20', '#e5432a at 12.5%'],
    ['#e5432a at 100%', '#e5432a', '#e5432a at 100%'],
    ['#e5432a80 at 100%', '#e5432a', '#e5432a80 at 100%'],
    [
      'rgb(229, 67, 42) at 50%',
      'rgba(229, 67, 42, 0.5)',
      'rgb(229, 67, 42) at 50%',
    ],
    ['red at 25%', '#ff000040', 'red at 25%'],
    ['#e5432a at 50% in rgb', 'rgba(229, 67, 42, 0.5)', '#e5432a at 50% → RGB'],
    [
      '#e5432a at 50% in swiftui',
      'Color(red: 0.898, green: 0.263, blue: 0.165, opacity: 0.5)',
      '#e5432a at 50% → SwiftUI',
    ],
    // Mixing.
    ['mix red and blue', '#800080', '50% red + 50% blue'],
    ['mix red with blue', '#800080', '50% red + 50% blue'],
    ['blend red + blue', '#800080', '50% red + 50% blue'],
    ['mix #fff and #000', '#808080', '50% #fff + 50% #000'],
    ['mix red 30% and blue', '#4d00b3', '30% red + 70% blue'],
    ['mix 30% red and blue', '#4d00b3', '30% red + 70% blue'],
    ['mix 30% of red with blue', '#4d00b3', '30% red + 70% blue'],
    ['mix red and blue 70%', '#4d00b3', '30% red + 70% blue'],
    ['mix red 1% and blue 3%', '#4000bf', '25% red + 75% blue'],
    ['mix red 100% and blue', '#ff0000', '100% red + 0% blue'],
    [
      'mix rgb(255, 0, 0) and blue',
      'rgb(128, 0, 128)',
      '50% rgb(255, 0, 0) + 50% blue',
    ],
    [
      'mix red and blue in hsl',
      'hsl(300, 100%, 25%)',
      '50% red + 50% blue → HSL',
    ],
    // What shows through counts for less.
    ['mix red and transparent', '#ff000080', '50% red + 50% transparent'],
    ['mix red at 50% and blue', '#5500aabf', '50% red at 50% + 50% blue'],
    // Lighter and darker.
    ['lighten teal by 20%', '#00e6e6', 'teal lightened by 20%'],
    ['lighten teal 20%', '#00e6e6', 'teal lightened by 20%'],
    ['teal 20% lighter', '#00e6e6', 'teal lightened by 20%'],
    ['lighten teal', '#00b3b3', 'teal lightened by 10%'],
    ['teal lighter', '#00b3b3', 'teal lightened by 10%'],
    ['darken #e5432a', '#c42f18', '#e5432a darkened by 10%'],
    ['darken #e5432a by 15%', '#ad2a15', '#e5432a darkened by 15%'],
    ['#e5432a 15% darker', '#ad2a15', '#e5432a darkened by 15%'],
    ['darken white by 100%', '#000000', 'white darkened by 100%'],
    ['lighten #e5432a by 100%', '#ffffff', '#e5432a lightened by 100%'],
    [
      'lighten hsl(8, 78%, 53%) by 10%',
      'hsl(8, 78%, 63%)',
      'hsl(8, 78%, 53%) lightened by 10%',
    ],
    ['darken #e5432a80 by 10%', '#c42f1880', '#e5432a80 darkened by 10%'],
    [
      'darken teal by 10% in rgb',
      'rgb(0, 77, 77)',
      'teal darkened by 10% → RGB',
    ],
  ];

  for (const [typed, result, expression] of table) {
    test(typed, () => {
      const answer = readColour(typed);
      assert.equal(answer?.result, result);
      assert.equal(answer?.copy, result);
      assert.equal(answer?.expression, expression);
    });
  }

  test('an answer can be copied in every format, SwiftUI’s too', () => {
    const answer = readColour('mix red and blue');
    assert.deepEqual(answer?.swatch, ['#800080']);
    assert.deepEqual(answer?.copies, [
      { format: 'hex', title: 'Copy as Hex', value: '#800080' },
      { format: 'rgb', title: 'Copy as RGB', value: 'rgb(128, 0, 128)' },
      { format: 'hsl', title: 'Copy as HSL', value: 'hsl(300, 100%, 25%)' },
      {
        format: 'oklch',
        title: 'Copy as OKLCH',
        value: 'oklch(0.4197 0.1929 328.36)',
      },
      {
        format: 'swiftui',
        title: 'Copy as SwiftUI',
        value: 'Color(red: 0.5, green: 0, blue: 0.5)',
      },
    ]);
  });

  test('every answer, and each way to copy it, is one the core takes', () => {
    for (const [typed] of table) {
      const answer = readColour(typed);
      assert.ok(answer && checkAnswer(answer), typed);
      for (const { value } of answer.copies) {
        assert.ok(checkAnswer({ ...answer, copy: value }), value);
      }
    }
    assert.ok(checkAnswer(readColour('#fff on #e5432a')));
  });

  test('a name alone is a word, not a question', () => {
    for (const typed of ['red', 'tan', 'gold', 'dark red', 'linen', 'Navy']) {
      assert.equal(readColour(typed), null, typed);
    }
  });

  test('what isn’t a colour is left alone', () => {
    for (const typed of [
      '',
      '=',
      '#',
      '#tag',
      '#12',
      '2 + 2',
      'sin 30',
      '5 km in miles',
      'e5432a',
      'red in',
      'in hex',
      'red in cmyk',
      'red in km',
      'mix red',
      'mix red and',
      'mix red and nothing',
      'mix and blue',
      'mix red 150% and blue',
      'mix red 0% and blue 0%',
      'lighten',
      'lighten nothing',
      'lighten red by 200%',
      'lighter',
      '#fff at 150%',
      '#fff at 50',
      '#fff at 2 alpha',
      'meet at 50%',
      'colour',
      'colour of money',
    ]) {
      assert.equal(readColour(typed), null, typed);
    }
  });

  test('nothing too long is read', () => {
    assert.equal(readColour(`#fff on ${'#fff on '.repeat(40)}#000`), null);
    assert.equal(readColour(`= ${' '.repeat(200)}red`), null);
  });
});

describe('mixing and lightening', () => {
  test('a mix is by share, and all of one is that one', () => {
    const [red, blue] = [colourOf('red'), colourOf('blue')];
    assert.deepEqual(mixColours(red, blue, 1), red);
    assert.deepEqual(mixColours(red, blue, 0), blue);
    assert.equal(writeColour(mixColours(red, blue), 'hex'), '#800080');
  });

  test('two that can’t be seen mix to nothing', () => {
    const clear = colourOf('transparent');
    assert.deepEqual(mixColours(clear, clear), {
      red: 0,
      green: 0,
      blue: 0,
      alpha: 0,
    });
  });

  test('lightening keeps the hue and the alpha, and stops at white', () => {
    const colour = colourOf('#e5432a80');
    assert.equal(writeColour(lightenColour(colour, 0.1), 'hex'), '#eb6b5780');
    assert.equal(writeColour(lightenColour(colour, 5), 'hex'), '#ffffff80');
    assert.equal(writeColour(lightenColour(colour, -5), 'hex'), '#00000080');
  });
});
