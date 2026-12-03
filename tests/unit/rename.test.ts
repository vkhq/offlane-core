import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  applyCase,
  dateForName,
  newName,
  newNames,
  numberDigits,
  splitName,
  startNumber,
  type RenameFile,
  type RenameSettings,
} from '../../shared/rename/modes';
import { moveItem, orderFiles } from '../../shared/rename/order';
import {
  MAX_NAME_BYTES,
  checkRenames,
  nameKey,
  nameProblem,
  planRenames,
  problemWords,
  renameCounts,
  utf8Length,
  type RenameProblem,
} from '../../shared/rename/problems';

const SETTINGS: RenameSettings = {
  mode: 'replace',
  find: '',
  replaceWith: '',
  matchCase: false,
  addText: '',
  addWhere: 'after',
  format: 'index',
  customFormat: '',
  formatWhere: 'after',
  startAt: 1,
  case: 'unchanged',
  includeExtension: false,
};

const settings = (change: Partial<RenameSettings>): RenameSettings => ({
  ...SETTINGS,
  ...change,
});

let made = 0;
const file = (name: string, more: Partial<RenameFile> = {}): RenameFile => ({
  id: `file-${made++}`,
  folder: 'f',
  name,
  ...more,
});

const files = (...names: string[]) => names.map((name) => file(name));

/** The awkward names renaming has to cope with: spaces, accents both
 *  composed and not, emoji, a colon, a leading dot, names near the limit,
 *  and twins that differ only in case. */
const NFC_CAFE = 'Café.txt';
const NFD_CAFE = 'Café.txt';
const LONG_NAME = `${'a'.repeat(246)}.jpg`; // 250 bytes
const AWKWARD = [
  'Holiday photo 1.jpg',
  NFC_CAFE,
  NFD_CAFE,
  '🎉 party.png',
  'a:b.txt',
  '.zshrc',
  LONG_NAME,
  'photo.jpg',
  'Photo.jpg',
];

describe('splitting a name', () => {
  test('the extension is what follows the last dot', () => {
    assert.deepEqual(splitName('IMG_0412.HEIC'), {
      base: 'IMG_0412',
      extension: '.HEIC',
    });
    assert.deepEqual(splitName('archive.tar.gz'), {
      base: 'archive.tar',
      extension: '.gz',
    });
  });

  test('a leading dot, a trailing dot, words after a dot and folders have none', () => {
    assert.deepEqual(splitName('.zshrc'), { base: '.zshrc', extension: '' });
    assert.deepEqual(splitName('notes.'), { base: 'notes.', extension: '' });
    assert.deepEqual(splitName('Mr. Smith letter'), {
      base: 'Mr. Smith letter',
      extension: '',
    });
    assert.deepEqual(splitName('Photos.2024', true), {
      base: 'Photos.2024',
      extension: '',
    });
    assert.deepEqual(splitName('README'), { base: 'README', extension: '' });
  });
});

describe('Replace Text', () => {
  test('replaces every match, keeping the extension', () => {
    const name = newName(
      file('IMG_0412_IMG.HEIC'),
      0,
      1,
      settings({ find: 'IMG', replaceWith: 'Holiday' }),
    );
    assert.equal(name, 'Holiday_0412_Holiday.HEIC');
  });

  test('ignores case unless Match Case is on', () => {
    const f = file('img_1.jpg');
    assert.equal(
      newName(f, 0, 1, settings({ find: 'IMG', replaceWith: 'x' })),
      'x_1.jpg',
    );
    assert.equal(
      newName(
        f,
        0,
        1,
        settings({ find: 'IMG', replaceWith: 'x', matchCase: true }),
      ),
      'img_1.jpg',
    );
  });

  test('never touches the extension unless Include Extension is on', () => {
    const f = file('jpg.jpg');
    assert.equal(
      newName(f, 0, 1, settings({ find: 'jpg', replaceWith: 'png' })),
      'png.jpg',
    );
    assert.equal(
      newName(
        f,
        0,
        1,
        settings({ find: 'jpg', replaceWith: 'png', includeExtension: true }),
      ),
      'png.png',
    );
  });

  test('takes what is typed literally', () => {
    const f = file('a.b (1) $x.txt');
    assert.equal(
      newName(f, 0, 1, settings({ find: '(1)', replaceWith: '$&$1' })),
      'a.b $&$1 $x.txt',
    );
    assert.equal(
      newName(f, 0, 1, settings({ find: '.', replaceWith: '-' })),
      'a-b (1) $x.txt',
    );
  });

  test('finds accented letters however they are composed', () => {
    const name = newName(
      file(NFD_CAFE),
      0,
      1,
      settings({ find: 'Café', replaceWith: 'Tea' }),
    );
    assert.equal(name, 'Tea.txt');
  });

  test('nothing to find changes nothing, and the old name comes back exactly', () => {
    assert.equal(newName(file(NFD_CAFE), 0, 1, SETTINGS), NFD_CAFE);
    assert.equal(
      newName(file(NFD_CAFE), 0, 1, settings({ find: 'zzz' })),
      NFD_CAFE,
    );
  });
});

describe('Add Text', () => {
  test('before or after the name, never after the extension', () => {
    const f = file('IMG_1.jpg');
    assert.equal(
      newName(
        f,
        0,
        1,
        settings({ mode: 'add', addText: 'Paris ', addWhere: 'before' }),
      ),
      'Paris IMG_1.jpg',
    );
    assert.equal(
      newName(f, 0, 1, settings({ mode: 'add', addText: ' (edited)' })),
      'IMG_1 (edited).jpg',
    );
    assert.equal(
      newName(
        f,
        0,
        1,
        settings({ mode: 'add', addText: '.bak', includeExtension: true }),
      ),
      'IMG_1.jpg.bak',
    );
  });

  test('a folder gets it at the end of its whole name', () => {
    assert.equal(
      newName(
        file('v1.2', { isFolder: true }),
        0,
        1,
        settings({ mode: 'add', addText: ' old' }),
      ),
      'v1.2 old',
    );
  });
});

describe('Format', () => {
  const format = (change: Partial<RenameSettings>) =>
    settings({ mode: 'format', customFormat: 'Holiday ', ...change });

  test('numbers are padded to as many digits as the last needs', () => {
    const names = newNames(
      files(...Array.from({ length: 12 }, (_, i) => `IMG_${i}.HEIC`)),
      format({}),
    );
    assert.equal(names[0], 'Holiday 01.HEIC');
    assert.equal(names[11], 'Holiday 12.HEIC');
    assert.equal(numberDigits('index', 1, 9), 1);
    assert.equal(numberDigits('index', 1, 10), 2);
    assert.equal(numberDigits('index', 95, 10), 3);
  });

  test('the counter is five digits, as in Finder', () => {
    const names = newNames(
      files('a.jpg', 'b.jpg'),
      format({ format: 'counter', startAt: 7 }),
    );
    assert.deepEqual(names, ['Holiday 00007.jpg', 'Holiday 00008.jpg']);
    assert.equal(numberDigits('counter', 99_999, 3), 6);
  });

  test('the number goes before or after the custom text', () => {
    const name = newName(
      file('a.jpg'),
      0,
      1,
      format({ customFormat: ' Holiday', formatWhere: 'before', startAt: 3 }),
    );
    assert.equal(name, '3 Holiday.jpg');
  });

  test('Start Numbers At is made whole and kept in range', () => {
    assert.equal(startNumber(2.7), 2);
    assert.equal(startNumber(-5), 0);
    assert.equal(startNumber(Number.NaN), 1);
    assert.equal(startNumber(Infinity), 1);
    assert.equal(startNumber(1e20), 999_999_999);
  });

  test('Name and Date uses the date each file was made, in the person’s format', () => {
    const when = Date.UTC(2026, 11, 2, 10, 42, 13);
    const f = file('IMG_1.HEIC', { created: when, modified: when + 60_000 });
    const name = newName(f, 0, 1, format({ format: 'date' }), {
      locale: 'en-GB',
      timeZone: 'UTC',
    })!;
    assert.ok(name.startsWith('Holiday '), name);
    assert.ok(name.endsWith('.HEIC'), name);
    for (const part of ['2026', '12', '02', '10.42.13'])
      assert.ok(name.includes(part), name);
    assert.ok(!/[/:]/.test(name), name);
  });

  test('a date never brings / or : into a name, in any locale', () => {
    const when = Date.UTC(2026, 0, 5, 3, 4, 5);
    for (const locale of [
      'en-US',
      'en-GB',
      'de-DE',
      'fr-FR',
      'ja-JP',
      'ar-EG',
      'fa-IR',
    ]) {
      const text = dateForName(when, { locale, timeZone: 'UTC' });
      assert.ok(!/[/:]/.test(text), `${locale}: ${text}`);
      assert.equal(
        nameProblem(`${text}.jpg`, 'a.jpg'),
        null,
        `${locale}: ${text}`,
      );
    }
  });

  test('Name and Date falls back to the date modified, and to nothing', () => {
    const when = Date.UTC(2026, 11, 2);
    const options = { locale: 'en-GB', timeZone: 'UTC' };
    assert.ok(
      newName(
        file('a.jpg', { modified: when }),
        0,
        1,
        format({ format: 'date' }),
        options,
      )?.includes('2026'),
    );
    assert.equal(
      newName(file('a.jpg'), 0, 1, format({ format: 'date' }), options),
      null,
    );
  });
});

describe('Case', () => {
  test('applies after any mode, to the name only', () => {
    const f = file('IMG_0412 at the BEACH.HEIC');
    assert.equal(
      newName(f, 0, 1, settings({ case: 'lower' })),
      'img_0412 at the beach.HEIC',
    );
    assert.equal(
      newName(f, 0, 1, settings({ case: 'upper' })),
      'IMG_0412 AT THE BEACH.HEIC',
    );
    assert.equal(
      newName(f, 0, 1, settings({ case: 'title' })),
      'Img_0412 At The Beach.HEIC',
    );
    assert.equal(
      newName(f, 0, 1, settings({ case: 'lower', includeExtension: true })),
      'img_0412 at the beach.heic',
    );
    assert.equal(
      newName(
        f,
        0,
        1,
        settings({ mode: 'add', addText: ' copy', case: 'upper' }),
      ),
      'IMG_0412 AT THE BEACH COPY.HEIC',
    );
  });

  test('Title Case keeps words with apostrophes and accents whole', () => {
    assert.equal(
      applyCase("o'neil's élan-vital", 'title'),
      "O'neil's Élan-Vital",
    );
    assert.equal(applyCase('🎉 party', 'title'), '🎉 Party');
  });

  test('follows the person’s locale', () => {
    assert.equal(applyCase('istanbul', 'upper', 'tr'), 'İSTANBUL');
    assert.equal(applyCase('istanbul', 'upper', 'en'), 'ISTANBUL');
  });
});

describe('what macOS can keep', () => {
  test('UTF-8 is counted as the disk counts it', () => {
    assert.equal(utf8Length('abc'), 3);
    assert.equal(utf8Length('é'), 2);
    assert.equal(utf8Length('€'), 3);
    assert.equal(utf8Length('🎉'), 4);
    assert.equal(utf8Length(LONG_NAME), 250);
  });

  test('refuses names it can’t keep, in words', () => {
    const cases: [string, RenameProblem | null][] = [
      ['', 'empty'],
      ['a/b.txt', 'slash'],
      ['a:b.txt', 'colon'],
      ['a\u0007b.txt', 'control'],
      ['a\u0085b.txt', 'control'],
      ['.photo.jpg', 'hidden'],
      [`${'a'.repeat(252)}.jpg`, 'too-long'],
      [`${'a'.repeat(251)}.jpg`, null],
      ['🎉 party.png', null],
      ['Holiday photo 1.jpg', null],
    ];
    for (const [name, problem] of cases)
      assert.equal(nameProblem(name, 'old.jpg'), problem, name);
  });

  test('a name is too long by its bytes once its accents are taken apart', () => {
    // 127 "é" are 254 bytes composed, but 381 decomposed, as the disk keeps them.
    const name = 'é'.repeat(127);
    assert.equal(utf8Length(name), 254);
    assert.equal(nameProblem(name, 'old'), 'too-long');
    assert.equal(nameProblem('é'.repeat(85), 'old'), null);
  });

  test('a hidden file may stay hidden, but never become . or ..', () => {
    assert.equal(nameProblem('.zshrc.bak', '.zshrc'), null);
    assert.equal(nameProblem('.', '.zshrc'), 'dots');
    assert.equal(nameProblem('..', '.zshrc'), 'dots');
    const rows = planRenames(
      [file('.zshrc')],
      settings({ find: 'zshrc', replaceWith: '.' }),
    );
    assert.equal(rows[0].problem, 'dots');
  });

  test('every problem has words', () => {
    const problems: RenameProblem[] = [
      'gone',
      'no-date',
      'empty',
      'dots',
      'slash',
      'colon',
      'control',
      'hidden',
      'too-long',
      'duplicate',
      'exists',
    ];
    for (const problem of problems)
      assert.ok(problemWords(problem).length > 5, problem);
    assert.equal(problemWords('duplicate'), 'Same as another row');
  });
});

describe('checking a whole list', () => {
  const statuses = (rows: ReturnType<typeof checkRenames>) =>
    rows.map((row) => [row.file.name, row.newName, row.problem ?? row.status]);

  test('two rows to one name: the first gets it, the next is told', () => {
    const list = files(
      'IMG_0412.HEIC',
      'IMG_0413.HEIC',
      'notes.txt',
      'IMG_0414.HEIC',
    );
    const rows = checkRenames(list, [
      'Holiday0412.HEIC',
      'Holiday0413.HEIC',
      'notes.txt',
      'Holiday0412.HEIC',
    ]);
    assert.deepEqual(statuses(rows), [
      ['IMG_0412.HEIC', 'Holiday0412.HEIC', 'change'],
      ['IMG_0413.HEIC', 'Holiday0413.HEIC', 'change'],
      ['notes.txt', 'notes.txt', 'unchanged'],
      ['IMG_0414.HEIC', 'Holiday0412.HEIC', 'duplicate'],
    ]);
    assert.deepEqual(renameCounts(rows), {
      total: 4,
      changing: 2,
      unchanged: 1,
      problems: 1,
    });
  });

  test('names that differ only in case or composition are the same name', () => {
    const rows = checkRenames(files('a.txt', 'b.txt'), [
      'Same.txt',
      'same.TXT',
    ]);
    assert.equal(rows[1].problem, 'duplicate');
    const accents = checkRenames(files('a.txt', 'b.txt'), [NFC_CAFE, NFD_CAFE]);
    assert.equal(accents[1].problem, 'duplicate');
    assert.equal(nameKey(NFC_CAFE), nameKey(NFD_CAFE.toUpperCase()));
  });

  test('the same name in two folders is fine', () => {
    const list = [
      file('a.jpg', { folder: 'one' }),
      file('b.jpg', { folder: 'two' }),
    ];
    const rows = checkRenames(list, ['x.jpg', 'x.jpg']);
    assert.deepEqual(
      rows.map((row) => row.status),
      ['change', 'change'],
    );
  });

  test('a name already in the folder is refused; a listed file’s own name is not', () => {
    const list = files('a.jpg', 'b.jpg');
    const existing = new Map([
      ['f', ['a.jpg', 'b.jpg', 'taken.jpg', 'Other.JPG']],
    ]);
    const rows = checkRenames(list, ['TAKEN.jpg', 'a.jpg'], existing);
    assert.deepEqual(statuses(rows), [
      ['a.jpg', 'TAKEN.jpg', 'exists'],
      // a.jpg stays, since its rename was refused, so b.jpg can't have its name.
      ['b.jpg', 'a.jpg', 'exists'],
    ]);
    const swapped = checkRenames(list, ['other.jpg', 'c.jpg'], existing);
    assert.equal(swapped[0].problem, 'exists');
    assert.equal(swapped[1].status, 'change');
  });

  test('a folder main hasn’t listed yet isn’t checked against', () => {
    const rows = checkRenames(
      files('a.jpg'),
      ['b.jpg'],
      new Map([['elsewhere', ['b.jpg']]]),
    );
    assert.equal(rows[0].status, 'change');
  });

  test('a disk that tells case apart may hold a name beside a listed twin', () => {
    // "photo.jpg" is listed and on its way out; "Photo.jpg" is not listed and stays.
    const existing = new Map([['f', ['photo.jpg', 'Photo.jpg']]]);
    const rows = checkRenames(files('photo.jpg'), ['PHOTO.jpg'], existing);
    assert.equal(rows[0].problem, 'exists');
  });

  test('swapping two names works, and so does a change of case alone', () => {
    const rows = checkRenames(files('a.txt', 'b.txt', 'photo.jpg'), [
      'b.txt',
      'a.txt',
      'Photo.jpg',
    ]);
    assert.deepEqual(
      rows.map((row) => row.status),
      ['change', 'change', 'change'],
    );
    assert.deepEqual(
      rows.map((row) => row.twoSteps),
      [false, false, true],
    );
  });

  test('a change of composition alone takes two steps too', () => {
    const rows = checkRenames(files(NFD_CAFE), [NFC_CAFE]);
    assert.equal(rows[0].status, 'change');
    assert.equal(rows[0].twoSteps, true);
  });

  test('a row left out keeps its name, which can leave out the rows after it', () => {
    // c can't be renamed, so b can't take its name, so a can't take b's.
    const rows = checkRenames(files('a', 'b', 'c'), ['b', 'c', 'x/y']);
    assert.deepEqual(statuses(rows), [
      ['a', 'b', 'exists'],
      ['b', 'c', 'exists'],
      ['c', 'x/y', 'slash'],
    ]);
  });

  test('a long chain settles however long it is', () => {
    const count = 2000;
    const list = files(...Array.from({ length: count }, (_, i) => `n${i}`));
    const names = Array.from({ length: count }, (_, i) =>
      i === count - 1 ? '' : `n${i + 1}`,
    );
    const rows = checkRenames(list, names);
    assert.equal(rows[count - 1].problem, 'empty');
    assert.ok(rows.slice(0, -1).every((row) => row.problem === 'exists'));
  });

  test('a file gone or changed since it was added is left out', () => {
    const rows = checkRenames([file('a.jpg', { gone: true })], ['b.jpg']);
    assert.deepEqual(statuses(rows), [['a.jpg', 'a.jpg', 'gone']]);
  });

  test('no date to use is a problem in words', () => {
    const rows = planRenames(
      [file('a.jpg')],
      settings({ mode: 'format', format: 'date' }),
    );
    assert.equal(rows[0].problem, 'no-date');
  });

  test('the awkward names come through', () => {
    // Twins on the same disk can't both be listed on one that ignores case, so they are in folders of their own.
    const list = AWKWARD.map((name, i) =>
      file(name, {
        folder: name === 'Photo.jpg' ? 'g' : 'f',
        id: `awkward-${i}`,
      }),
    );
    const rows = planRenames(list, settings({ mode: 'add', addText: ' copy' }));
    assert.deepEqual(statuses(rows), [
      ['Holiday photo 1.jpg', 'Holiday photo 1 copy.jpg', 'change'],
      [NFC_CAFE, 'Café copy.txt', 'change'],
      [NFD_CAFE, 'Café copy.txt', 'duplicate'],
      ['🎉 party.png', '🎉 party copy.png', 'change'],
      ['a:b.txt', 'a:b copy.txt', 'colon'],
      ['.zshrc', '.zshrc copy', 'change'],
      // 250 bytes and five more is as long as a name can be.
      [LONG_NAME, `${'a'.repeat(246)} copy.jpg`, 'change'],
      ['photo.jpg', 'photo copy.jpg', 'change'],
      ['Photo.jpg', 'Photo copy.jpg', 'change'],
    ]);
    assert.equal(utf8Length(rows[6].newName), MAX_NAME_BYTES);
    const longer = planRenames(
      [file(LONG_NAME)],
      settings({ mode: 'add', addText: ' copy2' }),
    );
    assert.equal(longer[0].problem, 'too-long');
  });

  test('a thousand files are worked out in well under 50 ms', () => {
    const list = Array.from({ length: 1000 }, (_, i) =>
      file(`IMG_${String(i).padStart(4, '0')} Café.HEIC`, {
        created: Date.UTC(2026, 0, 1) + i * 1000,
      }),
    );
    const existing = new Map([['f', list.map((f) => f.name)]]);
    const ways: RenameSettings[] = [
      settings({ find: 'img', replaceWith: 'Holiday', case: 'title' }),
      settings({ mode: 'add', addText: ' Paris', addWhere: 'before' }),
      settings({ mode: 'format', customFormat: 'Holiday ', format: 'index' }),
      settings({ mode: 'format', customFormat: 'Holiday ', format: 'date' }),
    ];
    for (const way of ways) {
      // The best of several tries, as the whole suite runs at once.
      let best = Infinity;
      for (let attempt = 0; attempt < 7; attempt++) {
        const started = performance.now();
        const ordered = orderFiles(list, 'name');
        const rows = planRenames(ordered, way, existing, {
          locale: 'en-GB',
          timeZone: 'UTC',
        });
        best = Math.min(best, performance.now() - started);
        assert.equal(renameCounts(rows).changing, 1000, way.mode);
      }
      assert.ok(best < 50, `${way.mode}/${way.format}: ${best.toFixed(1)} ms`);
    }
  });
});

describe('order', () => {
  const list = [
    file('IMG_10.jpg', { created: 3, modified: 1 }),
    file('img_9.jpg', { created: 1, modified: null }),
    file('IMG_2.jpg', { created: null, modified: 2 }),
    file('a.jpg', { created: 1, modified: 3 }),
  ];
  const names = (sorted: RenameFile[]) => sorted.map((f) => f.name);

  test('As Added keeps the list as it is', () => {
    assert.deepEqual(names(orderFiles(list, 'added')), names(list));
  });

  test('by name, numbers as numbers and case ignored', () => {
    assert.deepEqual(names(orderFiles(list, 'name')), [
      'a.jpg',
      'IMG_2.jpg',
      'img_9.jpg',
      'IMG_10.jpg',
    ]);
  });

  test('by date, ties as added and no date last', () => {
    assert.deepEqual(names(orderFiles(list, 'created')), [
      'img_9.jpg',
      'a.jpg',
      'IMG_10.jpg',
      'IMG_2.jpg',
    ]);
    assert.deepEqual(names(orderFiles(list, 'modified')), [
      'IMG_10.jpg',
      'IMG_2.jpg',
      'a.jpg',
      'img_9.jpg',
    ]);
  });

  test('never changes the list it was given', () => {
    const before = names(list);
    orderFiles(list, 'name');
    assert.deepEqual(names(list), before);
  });

  test('a row moves to its new place, and no further than the ends', () => {
    assert.deepEqual(moveItem(['a', 'b', 'c', 'd'], 0, 2), [
      'b',
      'c',
      'a',
      'd',
    ]);
    assert.deepEqual(moveItem(['a', 'b', 'c', 'd'], 3, 1), [
      'a',
      'd',
      'b',
      'c',
    ]);
    assert.deepEqual(moveItem(['a', 'b', 'c'], 0, -1), ['a', 'b', 'c']);
    assert.deepEqual(moveItem(['a', 'b', 'c'], 2, 3), ['a', 'b', 'c']);
    assert.deepEqual(moveItem(['a', 'b', 'c'], 5, 0), ['a', 'b', 'c']);
    assert.deepEqual(moveItem(['a', 'b', 'c'], 0.5, 0), ['a', 'b', 'c']);
    assert.deepEqual(moveItem(['a', 'b', 'c'], 0, Number.NaN), ['a', 'b', 'c']);
    assert.deepEqual(moveItem(['a', 'b', 'c'], 0, Infinity), ['b', 'c', 'a']);
  });
});
