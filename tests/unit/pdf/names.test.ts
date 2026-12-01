import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  MAX_NAME_BYTES,
  cleanName,
  fillName,
  naturalCompare,
  partNames,
  partNumber,
  uniqueNames,
} from '../../../shared/pdf/names';

const bytes = (text: string) => new TextEncoder().encode(text).length;

describe('a name safe for a Mac', () => {
  test('a plain name is kept', () => {
    assert.equal(cleanName('Lease 2026'), 'Lease 2026');
  });

  test('slashes and colons can’t make folders', () => {
    assert.equal(cleanName('../../etc/passwd'), '-..-etc-passwd');
    assert.equal(cleanName('a/b:c'), 'a-b-c');
  });

  test('no leading dot, so the file isn’t hidden', () => {
    assert.equal(cleanName('.hidden'), 'hidden');
    assert.equal(cleanName(' . .x'), 'x');
  });

  test('no trailing dots or spaces', () => {
    assert.equal(cleanName('Lease. . '), 'Lease');
  });

  test('“.pdf” is left for the save to add', () => {
    assert.equal(cleanName('Lease.pdf'), 'Lease');
    assert.equal(cleanName('Lease.PDF.pdf'), 'Lease');
    assert.equal(cleanName('Lease.pdf.txt'), 'Lease.pdf.txt');
  });

  test('control and direction characters go; lines become spaces', () => {
    assert.equal(cleanName('a\u0000b'), 'a b');
    assert.equal(cleanName('Invoice\u202Efdp.exe'), 'Invoicefdp.exe');
    assert.equal(cleanName('a\u200Bb\uFEFF'), 'ab');
    assert.equal(cleanName('one\ntwo\r\nthree'), 'one two three');
    assert.equal(cleanName('a     b'), 'a b');
  });

  test('joiners in emoji are kept', () => {
    const family = '👩\u200D👩\u200D👧';
    assert.equal(cleanName(family), family);
  });

  test('accents are kept in one form', () => {
    assert.equal(cleanName('Café'), 'Café');
  });

  test('cut to 120 bytes, never through a letter', () => {
    const long = cleanName('é'.repeat(200));
    assert.equal(bytes(long), MAX_NAME_BYTES);
    const emoji = cleanName('👩\u200D👩\u200D👧'.repeat(30));
    assert.ok(bytes(emoji) <= MAX_NAME_BYTES);
    assert.equal(emoji.length % '👩\u200D👩\u200D👧'.length, 0);
  });

  test('a cut that ends in a space is tidied', () => {
    const name = cleanName(`${'a'.repeat(119)} b`);
    assert.equal(name, 'a'.repeat(119));
  });

  test('nothing left gives the fallback', () => {
    assert.equal(cleanName(''), 'PDF');
    assert.equal(cleanName('...'), 'PDF');
    assert.equal(cleanName('\u202E'), 'PDF');
    assert.equal(cleanName('', 'Lease'), 'Lease');
    assert.equal(cleanName('', '.pdf'), 'PDF');
  });

  test('values that aren’t text', () => {
    assert.equal(cleanName(undefined as unknown as string), 'PDF');
    assert.equal(cleanName(42 as unknown as string), '42');
  });
});

describe('filling in a pattern', () => {
  const lease = { name: 'Lease', n: 3, count: 12 };

  test('name and number, padded to the count', () => {
    assert.equal(fillName('{name} {n}', lease), 'Lease 03');
    assert.equal(
      fillName('{name}-{n}', { name: 'Lease', n: 3, count: 9 }),
      'Lease-3',
    );
    assert.equal(partNumber(7, 120), '007');
  });

  test('the title, made safe', () => {
    assert.equal(
      fillName('{n} {title}', { ...lease, title: 'Part 1: Terms/Rent' }),
      '03 Part 1- Terms-Rent',
    );
  });

  test('a part with no title gets one', () => {
    assert.equal(fillName('{title}', lease), 'Part 03');
    assert.equal(fillName('{title}', { ...lease, title: '  ' }), 'Part 03');
  });

  test('placeholders inside values aren’t filled in again', () => {
    assert.equal(
      fillName('{title}', { ...lease, title: '{n} {name}' }),
      '{n} {name}',
    );
  });

  test('other braces are kept as typed', () => {
    assert.equal(fillName('{name} {page}', lease), 'Lease {page}');
  });

  test('a pattern that fills in to nothing gives the PDF’s name', () => {
    assert.equal(fillName('', lease), 'Lease');
    assert.equal(fillName('///'.replace(/\//g, '.'), lease), 'Lease');
  });

  test('a pattern can’t reach another folder', () => {
    assert.equal(fillName('../{name}', lease), '-Lease');
    assert.equal(fillName('{title}', { ...lease, title: '../../x' }), '-..-x');
  });

  test('the PDF’s own name is cleaned too', () => {
    assert.equal(fillName('{name}', { ...lease, name: 'a/b.pdf' }), 'a-b');
  });
});

describe('unique names', () => {
  test('repeats get a number', () => {
    assert.deepEqual(uniqueNames(['Lease', 'Lease', 'Lease']), [
      'Lease',
      'Lease 2',
      'Lease 3',
    ]);
  });

  test('case and accent forms don’t make names different', () => {
    assert.deepEqual(uniqueNames(['Café', 'CAFÉ']), ['Café', 'CAFÉ 2']);
  });

  test('a number already used is skipped', () => {
    assert.deepEqual(uniqueNames(['Lease', 'Lease 2', 'Lease']), [
      'Lease',
      'Lease 2',
      'Lease 3',
    ]);
  });

  test('names already in the folder are avoided', () => {
    assert.deepEqual(uniqueNames(['Lease'], ['lease', 'Lease 2']), ['Lease 3']);
  });

  test('a long name still fits with its number', () => {
    const long = 'x'.repeat(200);
    const [first, second] = uniqueNames([long, long]);
    assert.equal(bytes(first), MAX_NAME_BYTES);
    assert.equal(bytes(second), MAX_NAME_BYTES);
    assert.ok(second.endsWith(' 2'));
  });
});

describe('names for parts', () => {
  test('numbered in order', () => {
    assert.deepEqual(partNames('{name} {n}', { name: 'Lease', count: 3 }), [
      'Lease 1',
      'Lease 2',
      'Lease 3',
    ]);
  });

  test('padded so they list in order anywhere', () => {
    const names = partNames('{name} {n}', { name: 'Scan', count: 12 });
    assert.equal(names[0], 'Scan 01');
    assert.deepEqual([...names].sort(), names);
  });

  test('by bookmark, with two the same', () => {
    assert.deepEqual(
      partNames('{title}', {
        name: 'Book',
        count: 4,
        titles: [undefined, 'Intro', 'Notes', 'notes'],
      }),
      ['Part 1', 'Intro', 'Notes', 'notes 2'],
    );
  });

  test('a pattern without a number still gives unique names', () => {
    assert.deepEqual(partNames('{name}', { name: 'Lease', count: 2 }), [
      'Lease',
      'Lease 2',
    ]);
  });

  test('no parts, no names', () => {
    assert.deepEqual(partNames('{n}', { name: 'x', count: 0 }), []);
    assert.deepEqual(partNames('{n}', { name: 'x', count: Number.NaN }), []);
  });
});

describe('natural order', () => {
  test('numbers by their value, case aside', () => {
    const names = ['Scan 10', 'scan 2', 'Scan 1', 'Appendix'];
    assert.deepEqual([...names].sort(naturalCompare), [
      'Appendix',
      'Scan 1',
      'scan 2',
      'Scan 10',
    ]);
  });

  test('names that differ only by case still have one order', () => {
    assert.notEqual(naturalCompare('a', 'A'), 0);
    assert.equal(naturalCompare('a', 'a'), 0);
  });
});

describe('names never throw', () => {
  test('10,000 random strings', () => {
    const alphabet =
      'aZé /:.\\{}nametil\u0000\u202E\u200B\u200D\n😀👩\u200D👧中';
    const chars = [...alphabet];
    let seed = 11;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const text = () =>
      Array.from(
        { length: Math.floor(random() * 80) },
        () => chars[Math.floor(random() * chars.length)],
      ).join('');
    for (let round = 0; round < 10_000; round++) {
      const name = fillName(text(), {
        name: text(),
        n: round,
        count: 10_000,
        title: text(),
      });
      assert.ok(name.length > 0);
      assert.ok(bytes(name) <= MAX_NAME_BYTES);
      assert.ok(
        !/[/:\p{Cc}\p{Cf}]/u.test(name.replace(/\u200D/g, '')),
        JSON.stringify(name),
      );
      assert.ok(
        !name.startsWith('.') && !/[ .]$/.test(name),
        JSON.stringify(name),
      );
      assert.ok(!/\.pdf$/i.test(name));
    }
  });
});
