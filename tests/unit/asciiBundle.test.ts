// SPDX-License-Identifier: GPL-3.0-or-later
// Writing a bundle's regular expressions in ASCII: each character as an
// escape that means the same, the source map moved to match, and anything
// outside ASCII that isn't in a regular expression refused.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  asciiBundle,
  asciiRegExp,
  NotAscii,
  readVlq,
  shiftMappings,
  writeVlq,
} from '../../scripts/ascii';

/** A regular expression made from its literal, as a bundle would. */
const literal = (text: string): RegExp => new Function(`return ${text}`)();

describe('a regular expression in ASCII', () => {
  test('each character outside ASCII is an escape', () => {
    assert.equal(asciiRegExp('/it’s/'), '/it\\u2019s/');
    assert.equal(
      asciiRegExp('/[“”×…]/gu'),
      '/[\\u201C\\u201D\\u00D7\\u2026]/gu',
    );
  });

  test('a character beyond the first plane is two escapes', () => {
    assert.equal(asciiRegExp('/😀/u'), '/\\uD83D\\uDE00/u');
  });

  test('an escaped character loses its backslash, an escaped backslash keeps it', () => {
    assert.equal(asciiRegExp('/a\\’b/'), '/a\\u2019b/');
    assert.equal(asciiRegExp('/a\\\\’b/'), '/a\\\\\\u2019b/');
  });

  test('means what it did, with the u flag and without', () => {
    const cases: [string, string][] = [
      ['/it’s/', 'it’s'],
      ['/[“”]+/g', '“”'],
      ['/(\\d+)\\s*[x×]\\s*(\\d+)/u', '3 × 4'],
      ['/…$/', 'Open…'],
      ['/^😀$/u', '😀'],
      ['/^😀$/', '😀'],
      ['/^[😀]$/u', '😀'],
      ['/[😀]/', 'x😀'],
      ['/a\\’b/', 'a’b'],
    ];
    for (const [text, input] of cases) {
      const before = literal(text);
      const after = literal(asciiRegExp(text));
      assert.equal(after.source.length > 0, true);
      assert.deepEqual(input.match(after), input.match(before), text);
      // A near miss is missed by both.
      const miss = input.replace(/[\u0080-\uFFFF]/g, '?');
      assert.deepEqual(miss.match(after), miss.match(before), text);
    }
  });
});

describe('source map numbers', () => {
  test('are read as they are written', () => {
    for (const value of [0, 1, -1, 15, 16, -16, 1000, -123456, 2 ** 30]) {
      const written = writeVlq(value);
      assert.deepEqual(readVlq(`${written}A`, 0), [value, written.length]);
    }
    assert.equal(writeVlq(0), 'A');
    assert.equal(writeVlq(16), 'gB');
  });

  test('a column is moved by what was added before it on its line, only there', () => {
    // Line 0: columns 0, 10, 20 (fields after the first kept as written).
    // Line 1: column 5.
    const line0 = [0, 10, 10].map((step) => `${writeVlq(step)}CAA`).join(',');
    const mappings = `${line0};${writeVlq(5)}AAA`;
    const moved = shiftMappings(
      mappings,
      new Map([[0, [{ column: 12, grows: 5 }]]]),
    );
    const expected = [0, 10, 15]
      .map((step) => `${writeVlq(step)}CAA`)
      .join(',');
    assert.equal(moved, `${expected};${writeVlq(5)}AAA`);
  });
});

describe('a bundle in ASCII', () => {
  test('is left as it was when it already is', () => {
    const code = 'let a=/x/;';
    assert.deepEqual(asciiBundle(code, '{"mappings":"AAAA"}'), {
      code,
      map: '{"mappings":"AAAA"}',
    });
  });

  test('changes only regular expressions, and moves the map after them', () => {
    // `b` is at column 13 before and 18 after.
    const code = 'let a=/’/,b=1';
    const map = JSON.stringify({
      version: 3,
      mappings: `AAAA,${writeVlq(13)}AAAA`,
    });
    const made = asciiBundle(code, map);
    assert.equal(made.code, 'let a=/\\u2019/,b=1');
    const mappings = (JSON.parse(made.map!) as { mappings: string }).mappings;
    assert.equal(mappings, `AAAA,${writeVlq(18)}AAAA`);
  });

  test('a division is not mistaken for a regular expression', () => {
    const code = 'let a=4/2,b=/×/;';
    assert.equal(asciiBundle(code, null).code, 'let a=4/2,b=/\\u00D7/;');
  });

  test('refuses what it can’t escape without changing what it says', () => {
    for (const code of [
      'let a=String.raw`’`;',
      '/*! © */let a=1;',
      'let a=1;\nlet b=/x/;// ’',
    ]) {
      assert.throws(() => asciiBundle(code, null), NotAscii, code);
    }
    try {
      asciiBundle('let a=1;\nlet b=String.raw`’`;', null);
      assert.fail('Not refused.');
    } catch (error) {
      assert.ok(error instanceof NotAscii);
      assert.equal(error.line, 2);
      assert.equal(error.column, 18);
    }
  });
});
