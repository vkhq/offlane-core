// SPDX-License-Identifier: GPL-3.0-or-later
// Convert Spreadsheet's work, as its worker does it: each format into each
// other with its values and dates kept, a workbook of several sheets, the
// most it opens, and files that are damaged, locked or not sheets at all.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { CFB, read, utils, write } from 'xlsx';

import {
  MAX_SHEET_BYTES,
  MAX_SHEET_GRID,
  SHEET_FORMATS,
  SHEET_FORMAT_NAMES,
  SHEET_WORDS,
  type SheetFormat,
} from '../../../shared/sheets/formats';
import {
  type Sheet,
  type SheetValue,
  convertSheets,
  dateOf,
  delimited,
  isoDate,
  jsonOf,
  readBook,
  serialDate,
  typedText,
  workbookOf,
  workbookNames,
} from '../../../src/sheets/work';

// The temporary folder is reached through a link on macOS: resolved, so
// paths compare as the worker makes them.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'sheets-work-')));
after(() => rmSync(root, { recursive: true, force: true }));

let places = 0;
/** A new, empty folder of the test's own. */
const folder = () => {
  const dir = path.join(root, `case-${places++}`);
  mkdirSync(dir);
  return dir;
};

/** The mark that starts text in UTF-8, as it can't be seen. */
const BOM = String.fromCodePoint(0xfeff);

const date = (text: string) => ({ date: isoDate(text)! });

/** A sheet with text, numbers, TRUE and FALSE, empty cells and dates. */
const reference: Sheet = {
  name: 'Money',
  rows: [
    ['Name', 'Amount', 'Paid', 'When', 'Time', 'Stamp'],
    [
      'Ann',
      12.5,
      true,
      date('2024-03-01'),
      date('14:30:00'),
      date('2024-03-01T09:05:07'),
    ],
    [
      'Bo, "Jr"',
      -3,
      false,
      date('1999-12-31'),
      date('00:00:01'),
      date('2000-02-29T23:59:59'),
    ],
    ['Line\nbreak', 1234567.891, null, null, null, null],
    ['007', 0, true, date('1900-03-01'), null, null],
  ],
};

/** Values as they are compared: dates by what they say, empty cells and
 *  rows written out, and nothing after a row's last value. */
function plain(rows: readonly SheetValue[][]) {
  const out = Array.from({ length: rows.length }, (_, r) => {
    const row = Array.from({ length: rows[r]?.length ?? 0 }, (_, c) => {
      const value = rows[r]?.[c] ?? null;
      return typeof value === 'object' && value !== null && 'date' in value
        ? `${value.date.kind} ${value.date.iso}`
        : value;
    });
    while (row.length > 0 && row.at(-1) === null) row.pop();
    return row;
  });
  while (out.length > 0 && out.at(-1)?.length === 0) out.pop();
  return out;
}

/** The bytes of `sheets` in a format the tool reads, by its extension. */
function inputOf(ext: string, sheets: Sheet[]): Buffer {
  switch (ext) {
    case 'xlsx':
    case 'xlsm':
      return workbookOf(sheets, 'Excel');
    case 'xls':
      return workbookOf(sheets, 'Excel 97–2004');
    case 'ods':
      return workbookOf(sheets, 'OpenDocument');
    case 'csv':
      return Buffer.from(delimited(sheets[0], ','));
    case 'tsv':
      return Buffer.from(delimited(sheets[0], '\t'));
    default:
      return Buffer.from(jsonOf(sheets[0]));
  }
}

/** Converts `bytes`, saved as `name`, to `to`; what it made, read back. */
async function convert(name: string, bytes: Buffer | string, to: SheetFormat) {
  const dir = folder();
  const input = path.join(dir, name);
  writeFileSync(input, bytes);
  const out = path.join(dir, 'out');
  mkdirSync(out);
  const result = await convertSheets({ input, dir: out, to });
  const ext = SHEET_FORMATS[to];
  const read = result.files.map(({ file, sheet }) => {
    assert.equal(path.dirname(file), out);
    assert.equal(path.extname(file), `.${ext}`);
    return { sheet, book: readBook(readFileSync(file), ext, 'Read') };
  });
  return { result, read };
}

describe('each format into each other', () => {
  const inputs = ['xlsx', 'xlsm', 'xls', 'ods', 'csv', 'tsv', 'json'];
  for (const ext of inputs) {
    for (const to of SHEET_FORMAT_NAMES) {
      test(`${ext} to ${to} keeps every value and date`, async () => {
        const { result, read } = await convert(
          `Budget.${ext}`,
          inputOf(ext, [reference]),
          to,
        );
        assert.equal(read.length, 1);
        assert.equal(result.files[0].sheet, null);
        const [sheet] = read[0].book.sheets;
        assert.deepEqual(plain(sheet.rows), plain(reference.rows));
        const workbook = ['xlsx', 'xlsm', 'xls', 'ods'].includes(ext);
        const asText = ['CSV', 'TSV', 'JSON'].includes(to);
        assert.equal(
          result.note?.includes(SHEET_WORDS.valuesOnly) ?? false,
          workbook,
          String(result.note),
        );
        assert.equal(
          result.note?.includes(SHEET_WORDS.isoDates) ?? false,
          asText,
          String(result.note),
        );
      });
    }
  }

  test('a CSV made of a workbook is as Excel writes one', async () => {
    const { result } = await convert(
      'Budget.xlsx',
      inputOf('xlsx', [reference]),
      'CSV',
    );
    const text = readFileSync(result.files[0].file, 'utf8');
    assert.equal(
      text,
      BOM +
        [
          'Name,Amount,Paid,When,Time,Stamp',
          'Ann,12.5,TRUE,2024-03-01,14:30:00,2024-03-01T09:05:07',
          '"Bo, ""Jr""",-3,FALSE,1999-12-31,00:00:01,2000-02-29T23:59:59',
          '"Line\nbreak",1234567.891,,,,',
          '007,0,TRUE,1900-03-01,,',
          '',
        ].join('\n'),
    );
  });

  test('JSON made of a sheet with a header is a list of objects', async () => {
    const { result } = await convert(
      'Budget.xlsx',
      inputOf('xlsx', [reference]),
      'JSON',
    );
    const made = JSON.parse(readFileSync(result.files[0].file, 'utf8'));
    assert.deepEqual(made[0], {
      Name: 'Ann',
      Amount: 12.5,
      Paid: true,
      When: '2024-03-01',
      Time: '14:30:00',
      Stamp: '2024-03-01T09:05:07',
    });
    assert.equal(made.length, 4);
    assert.equal(made[2].Paid, null);
  });

  test('a TSV keeps commas as they are and quotes only tabs', async () => {
    const { result } = await convert('List.csv', 'a,"b\tc","d, e"\n', 'TSV');
    assert.equal(
      readFileSync(result.files[0].file, 'utf8'),
      BOM + 'a\t"b\tc"\td, e\n',
    );
  });
});

describe('a workbook of several sheets', () => {
  const sheets: Sheet[] = [
    { name: 'January', rows: [['a', 1]] },
    { name: 'Notes', rows: [] },
    // As a workbook may call it; one with / or : is made safe (below).
    { name: 'Feb/March: "Q1"', rows: [['b', date('2024-02-01')]] },
  ];

  for (const to of ['CSV', 'TSV', 'JSON'] as const) {
    test(`as ${to}, is a file for each sheet with values, named after it`, async () => {
      const { result, read } = await convert(
        'Year.xlsx',
        inputOf('xlsx', sheets),
        to,
      );
      assert.deepEqual(
        result.files.map(({ sheet }) => sheet),
        ['January', 'Feb-March- "Q1"'],
      );
      assert.equal(read.length, 2);
      assert.match(result.note ?? '', /nothing in them were left out/);
    });
  }

  test('as a workbook, keeps every sheet in one file, empty ones too', async () => {
    for (const to of ['Excel', 'Excel 97–2004', 'OpenDocument'] as const) {
      const { result, read } = await convert(
        'Year.ods',
        inputOf('ods', sheets),
        to,
      );
      assert.equal(result.files.length, 1);
      assert.equal(result.files[0].sheet, null);
      assert.deepEqual(
        read[0].book.sheets.map(({ name }) => name),
        ['January', 'Notes', 'Feb-March- "Q1"'],
        to,
      );
      assert.deepEqual(plain(read[0].book.sheets[2].rows), [
        ['b', 'date 2024-02-01'],
      ]);
    }
  });

  test('a workbook with nothing in it is one empty file', async () => {
    const { result } = await convert(
      'Blank.xlsx',
      inputOf('xlsx', [
        { name: 'One', rows: [] },
        { name: 'Two', rows: [] },
      ]),
      'CSV',
    );
    assert.equal(result.files.length, 1);
    assert.equal(readFileSync(result.files[0].file, 'utf8'), BOM);
  });

  test('sheet names a workbook can’t hold are made ones it can', () => {
    assert.deepEqual(
      workbookNames([
        'A very long name for a sheet, longer than 31',
        'a very long name for a sheet, longer than 31',
        'What? [x]',
        "'Quoted'",
        '',
        'History',
      ]),
      [
        'A very long name for a sheet, l',
        'a very long name for a shee (2)',
        'What- -x-',
        'Quoted',
        'Sheet5',
        'Sheet6',
      ],
    );
  });

  test('JSON of named lists is a sheet for each', () => {
    const book = readBook(
      Buffer.from(JSON.stringify({ People: [{ a: 1 }], Places: [['x', 2]] })),
      'json',
      'Data',
    );
    assert.deepEqual(
      book.sheets.map(({ name, rows }) => [name, plain(rows)]),
      [
        ['People', [['a'], [1]]],
        ['Places', [['x', 2]]],
      ],
    );
  });
});

describe('dates', () => {
  /** A workbook as Excel saves one, its dates numbers in Excel's formats. */
  function excelBook(date1904 = false) {
    const sheet = utils.aoa_to_sheet([['When', 'Time', 'Both', 'Share']]);
    sheet.A2 = { t: 'n', v: date1904 ? 43890 : 45352, z: 'm/d/yy' };
    sheet.B2 = { t: 'n', v: 0.75, z: 'h:mm AM/PM' };
    sheet.C2 = { t: 'n', v: 45352.25, z: 'd-mmm-yy h:mm' };
    sheet.D2 = { t: 'n', v: 0.25, z: '0.00%' };
    sheet.E2 = { t: 'n', v: 1.5, z: '[h]:mm' };
    sheet['!ref'] = 'A1:E2';
    const book = utils.book_new();
    utils.book_append_sheet(book, sheet, 'Dates');
    if (date1904) book.Workbook = { WBProps: { date1904: true } };
    return write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  }

  test('a number formatted as a date stays a date, written in ISO 8601', async () => {
    const { read, result } = await convert('Dates.xlsx', excelBook(), 'CSV');
    assert.deepEqual(plain(read[0].book.sheets[0].rows)[1], [
      'date 2024-03-01',
      'time 18:00:00',
      'datetime 2024-03-01T06:00:00',
      0.25,
      1.5,
    ]);
    assert.match(result.note ?? '', /ISO 8601/);
  });

  test('a workbook counting days from 1904 gives the same dates', async () => {
    const { read } = await convert('Mac.xlsx', excelBook(true), 'JSON');
    const [, row] = plain(read[0].book.sheets[0].rows);
    assert.equal(row[0], 'date 2024-03-01');
  });

  test('a date made into a workbook is a date there, in Excel’s count', async () => {
    const { result } = await convert(
      'Dates.csv',
      'When\n2024-03-01\n1900-01-01\n0001-01-01\n',
      'Excel',
    );
    const book = read(readFileSync(result.files[0].file), {
      type: 'buffer',
      cellNF: true,
      dense: true,
    });
    const rows = book.Sheets[book.SheetNames[0]]['!data']!;
    assert.equal(rows[1][0]?.v, 45352);
    assert.equal(rows[2][0]?.v, 1);
    assert.equal(String(rows[1][0]?.z).replace(/"/g, ''), 'yyyy-mm-dd');
    // Before Excel's first day: kept as its text.
    assert.deepEqual([rows[3][0]?.t, rows[3][0]?.v], ['s', '0001-01-01']);
  });

  test('dates are the same in any time zone', () => {
    const script = `
      const { readBook, makeBook, workbookOf, isoDate } = require(${JSON.stringify(path.resolve('src/sheets/work.ts'))});
      const sheets = [{ name: 'S', rows: [[{ date: isoDate('2024-03-31T01:30:00') }, { date: isoDate('2024-10-27') }]] }];
      const out = [];
      for (const [f, e] of [['Excel', 'xlsx'], ['Excel 97–2004', 'xls'], ['OpenDocument', 'ods']]) {
        const book = readBook(workbookOf(sheets, f), e, 'x');
        out.push(String(makeBook(book, 'CSV').made[0].bytes));
      }
      process.stdout.write(JSON.stringify(out));
    `;
    const runIn = (zone: string) =>
      execFileSync(process.execPath, ['--import', 'tsx', '-e', script], {
        env: { ...process.env, TZ: zone },
        encoding: 'utf8',
      });
    const here = runIn('UTC');
    assert.ok(here.includes('2024-03-31T01:30:00,2024-10-27'), here);
    for (const zone of [
      'Europe/London',
      'America/Los_Angeles',
      'Pacific/Kiritimati',
    ]) {
      assert.equal(runIn(zone), here, zone);
    }
  });

  test('day numbers and ISO 8601 text read as the dates they are', () => {
    assert.deepEqual(
      serialDate(45352.604224537, 'yyyy-mm-dd hh:mm:ss', false),
      {
        kind: 'datetime',
        iso: '2024-03-01T14:30:05',
        serial: 45352.604224537,
      },
    );
    // Rounded to the second, into the next day where it must be.
    assert.equal(
      serialDate(45352.99999999, 'yyyy-mm-dd hh:mm:ss', false)?.iso,
      '2024-03-02T00:00:00',
    );
    assert.equal(serialDate(-1, 'yyyy-mm-dd', false), null);
    assert.equal(serialDate(1, '[h]:mm', false), null);
    assert.equal(dateOf('date', [1900, 1, 1], 0).serial, 1);
    assert.equal(dateOf('date', [1900, 3, 1], 0).serial, 61);
    for (const text of ['2024-02-30', '2024-13-01', '24:00:00', '1/2/2024']) {
      assert.equal(isoDate(text), null, text);
    }
    assert.equal(isoDate('2024-02-29 10:00')?.iso, '2024-02-29T10:00:00');
  });
});

describe('what a CSV or TSV holds', () => {
  test('numbers, TRUE and FALSE and ISO dates are typed; nothing else is', () => {
    assert.equal(typedText('12.5'), 12.5);
    assert.equal(typedText('-3e2'), -300);
    assert.equal(typedText('007'), '007');
    assert.equal(typedText('1,234'), '1,234');
    assert.equal(typedText('4111111111111111'), '4111111111111111');
    assert.equal(typedText('TRUE'), true);
    assert.equal(typedText('true'), 'true');
    assert.equal(typedText('1/2/2024'), '1/2/2024');
    assert.equal(typedText(''), null);
  });

  test('text in UTF-16, or in the encoding older Excel wrote, is read', () => {
    const utf16 = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('Café,1\n', 'utf16le'),
    ]);
    assert.deepEqual(plain(readBook(utf16, 'csv', 'x').sheets[0].rows), [
      ['Café', 1],
    ]);
    const western = Buffer.from([0x43, 0x61, 0x66, 0xe9, 0x2c, 0x31, 0x0a]);
    assert.deepEqual(plain(readBook(western, 'csv', 'x').sheets[0].rows), [
      ['Café', 1],
    ]);
  });

  test('a CSV is read as one however it starts', () => {
    // Each of these starts the way another format does, by which the
    // converter would tell it, and so came out empty.
    const cases: [string, 'csv' | 'tsv', SheetValue[][]][] = [
      [
        'TABLE_NAME,COLUMN_NAME\nusers,id\n',
        'csv',
        [
          ['TABLE_NAME', 'COLUMN_NAME'],
          ['users', 'id'],
        ],
      ],
      [
        'TABLE_NAME\tCOLUMN_NAME\nusers\tid\n',
        'tsv',
        [
          ['TABLE_NAME', 'COLUMN_NAME'],
          ['users', 'id'],
        ],
      ],
      ['1\n\n\nx,2\n', 'csv', [[1], [], [], ['x', 2]]],
      [
        '<b>Name</b>,Age\nAnn,3\n',
        'csv',
        [
          ['<b>Name</b>', 'Age'],
          ['Ann', 3],
        ],
      ],
      ['socialcalc:version:1,2\n', 'csv', [['socialcalc:version:1', 2]]],
    ];
    for (const [text, ext, rows] of cases) {
      assert.deepEqual(
        plain(readBook(Buffer.from(text), ext, 'x').sheets[0].rows),
        rows,
      );
    }
  });

  test('a CSV’s separator is the one it uses most, or the one it names', () => {
    for (const [text, rows] of [
      [
        'a;b;c\n1;2;3\n',
        [
          ['a', 'b', 'c'],
          [1, 2, 3],
        ],
      ],
      [
        'a|b\n"x,y"|2\n',
        [
          ['a', 'b'],
          ['x,y', 2],
        ],
      ],
      ['sep=;\na;b,c\n', [['a', 'b,c']]],
      ['plain\n', [['plain']]],
    ] as const) {
      assert.deepEqual(
        plain(readBook(Buffer.from(text), 'csv', 'x').sheets[0].rows),
        rows,
      );
    }
  });

  test('a CSV is named after its file as a workbook’s sheet', async () => {
    const { read } = await convert('Team list.csv', 'a,b\n', 'Excel');
    assert.equal(read[0].book.sheets[0].name, 'Team list');
  });
});

describe('JSON', () => {
  test('a key that names an object’s own parts is a key like any other', async () => {
    const { result } = await convert(
      'Odd.json',
      '[{"__proto__": 1, "constructor": 2, "x": {"y": [1]}}]',
      'JSON',
    );
    const made = JSON.parse(readFileSync(result.files[0].file, 'utf8'));
    assert.deepEqual(Object.keys(made[0]), ['__proto__', 'constructor', 'x']);
    assert.equal(made[0].__proto__, 1);
    assert.equal(made[0].x, '{"y":[1]}');
    assert.equal(({} as Record<string, unknown>).x, undefined);
  });

  test('JSON that isn’t rows is said to be so', async () => {
    for (const text of ['{"a": 1}', '42', 'not json', '{}']) {
      await assert.rejects(convert('Bad.json', text, 'CSV'), {
        message: SHEET_WORDS.badJson,
      });
    }
  });
});

describe('the most it opens', () => {
  test('a sheet of more cells than it opens is refused, in words', async () => {
    // 2,000,010 cells: ten a row.
    const row = '1,2,3,4,5,6,7,8,9,0\n';
    await assert.rejects(convert('Huge.csv', row.repeat(200_001), 'JSON'), {
      message: SHEET_WORDS.tooManyCells,
    });
  });

  test('a CSV of more rows than it opens is refused, even with few cells', async () => {
    // Blank lines hold no cells, so only the rows show it is too large:
    // read only so far, the values after them would be lost.
    for (const text of [
      `${'\n'.repeat(2_000_001)}lost\n`,
      `${'a\n'.repeat(1_999_999)}\n\n\nlost\n`,
    ]) {
      await assert.rejects(convert('Tall.csv', text, 'JSON'), {
        message: SHEET_WORDS.tooManyCells,
      });
    }
  });

  test('a JSON list of more cells than it opens is refused', async () => {
    const big = `[${Array.from({ length: 1_000_001 }, () => '[1,2]').join(',')}]`;
    await assert.rejects(convert('Huge.json', big, 'CSV'), {
      message: SHEET_WORDS.tooManyCells,
    });
  });

  test('a file over the size it opens is refused before it is read', async () => {
    const dir = folder();
    const input = path.join(dir, 'Big.csv');
    writeFileSync(input, Buffer.alloc(MAX_SHEET_BYTES + 1, 0x61));
    await assert.rejects(convertSheets({ input, dir, to: 'JSON' }), {
      message: SHEET_WORDS.tooBig,
    });
  });

  /**
   * A workbook whose one sheet holds A1 and XFD1048576, and nothing
   * between: two values, spanning every place Excel has. The converter's
   * own writer walks every place in a sheet's range, so it is written with
   * A1 and B2 and its sheet's XML moved out to the corner.
   */
  const corner = () => {
    const small = write(
      {
        SheetNames: ['Corner'],
        Sheets: { Corner: utils.aoa_to_sheet([['here'], [null, 1]]) },
      },
      { type: 'buffer', bookType: 'xlsx' },
    ) as Buffer;
    const zip = CFB.read(small, { type: 'buffer' });
    const at = zip.FullPaths.findIndex((name: string) =>
      name.endsWith('/xl/worksheets/sheet1.xml'),
    );
    const xml = Buffer.from(zip.FileIndex[at].content as Uint8Array).toString(
      'utf8',
    );
    const moved = xml
      .replaceAll('A1:B2', 'A1:XFD1048576')
      .replace('<row r="2">', '<row r="1048576">')
      .replace('r="B2"', 'r="XFD1048576"');
    assert.notEqual(moved, xml);
    zip.FileIndex[at].content = Buffer.from(moved);
    return Buffer.from(
      CFB.write(zip, { type: 'buffer', fileType: 'zip' }) as Uint8Array,
    );
  };
  const tooFar =
    'This sheet reaches to row 1,048,576 and column XFD, too far to convert. Delete the empty rows and columns past its data, then try again.';

  for (const to of ['CSV', 'Excel'] as const) {
    test(`a sheet with one value far from the rest is refused at once, to ${to}`, async () => {
      const bytes = corner();
      // The best of three tries, as the whole suite runs at once.
      let best = Infinity;
      for (let tries = 0; tries < 3; tries++) {
        const started = performance.now();
        await assert.rejects(convert('Corner.xlsx', bytes, to), {
          message: tooFar,
        });
        best = Math.min(best, performance.now() - started);
      }
      assert.ok(best < 1000, `${Math.round(best)} ms`);
    });
  }

  test('a sheet with a column of values far across is refused at once', async () => {
    // 20,000 values, all in column XFD: few enough to hold, but every row
    // reaches 16,384 places across.
    const small = write(
      { SheetNames: ['Far'], Sheets: { Far: utils.aoa_to_sheet([['a']]) } },
      { type: 'buffer', bookType: 'xlsx' },
    ) as Buffer;
    const zip = CFB.read(small, { type: 'buffer' });
    const at = zip.FullPaths.findIndex((name: string) =>
      name.endsWith('/xl/worksheets/sheet1.xml'),
    );
    const xml = Buffer.from(zip.FileIndex[at].content as Uint8Array).toString(
      'utf8',
    );
    let rows = '';
    for (let r = 1; r <= 20_000; r++) {
      rows += `<row r="${r}"><c r="XFD${r}"><v>${r}</v></c></row>`;
    }
    const moved = xml
      .replace(
        /<sheetData>[\s\S]*<\/sheetData>/,
        `<sheetData>${rows}</sheetData>`,
      )
      .replace(/<dimension ref="[^"]*"\/>/, '<dimension ref="XFD1:XFD20000"/>');
    assert.notEqual(moved, xml);
    zip.FileIndex[at].content = Buffer.from(moved);
    const bytes = Buffer.from(
      CFB.write(zip, { type: 'buffer', fileType: 'zip' }) as Uint8Array,
    );
    let best = Infinity;
    for (let tries = 0; tries < 3; tries++) {
      const started = performance.now();
      await assert.rejects(convert('Far.xlsx', bytes, 'CSV'), {
        message:
          'This sheet reaches to row 20,000 and column XFD, too far to convert. Delete the empty rows and columns past its data, then try again.',
      });
      best = Math.min(best, performance.now() - started);
    }
    assert.ok(best < 1000, `${Math.round(best)} ms`);
  });

  test('a sheet far across in a file of several says so without its name', async () => {
    // Its first row reaches column ALM (the 1,001st) and its last is row
    // 20,000: 20,020,000 places, for two values.
    const wide = Array.from({ length: 20_000 }, () => [] as unknown[]);
    wide[0] = [...Array.from({ length: 1000 }, () => null), 'y'];
    wide[19_999] = ['x'];
    const json = JSON.stringify({ Fine: [['a']], Wide: wide });
    await assert.rejects(convert('Two.json', json, 'CSV'), {
      message:
        'A sheet in this file reaches to row 20,000 and column ALM, too far to convert. Delete the empty rows and columns past its data, then try again.',
    });
    assert.ok(20_000 * 1001 > MAX_SHEET_GRID);
  });

  test('a million rows three columns wide still converts', async () => {
    // Two million values, as many as a sheet may hold, across three
    // million places, the middle column left empty.
    const text = Array.from({ length: 1_000_000 }, (_, r) => `${r},,z`).join(
      '\n',
    );
    for (const to of ['CSV', 'Excel'] as const) {
      const dir = folder();
      const input = path.join(dir, 'Tall.csv');
      writeFileSync(input, text);
      const out = path.join(dir, 'out');
      mkdirSync(out);
      const { files } = await convertSheets({ input, dir: out, to });
      assert.equal(files.length, 1);
      const [book] = [
        readBook(readFileSync(files[0].file), SHEET_FORMATS[to], 'Read'),
      ];
      const { rows } = book.sheets[0];
      assert.equal(rows.length, 1_000_000);
      assert.deepEqual(plain([rows[999_999]]), [[999_999, null, 'z']]);
    }
  });

  test('a sheet too large for the format chosen says which', async () => {
    await assert.rejects(
      convert('Long.csv', 'x\n'.repeat(65_537), 'Excel 97–2004'),
      { message: /too large for Excel 97–2004, which holds up to 65,536 rows/ },
    );
  });
});

describe('files it can’t read', () => {
  test('a damaged workbook is said to be damaged', async () => {
    const whole = inputOf('xlsx', [reference]);
    await assert.rejects(
      convert('Cut.xlsx', whole.subarray(0, whole.length / 2), 'CSV'),
      { message: SHEET_WORDS.damaged },
    );
    const ods = inputOf('ods', [reference]);
    await assert.rejects(convert('Cut.ods', ods.subarray(0, 200), 'CSV'), {
      message: SHEET_WORDS.damaged,
    });
  });

  test('a file that isn’t what its name says is never read as text', async () => {
    const noise = Buffer.from(
      Array.from({ length: 4096 }, (_, at) => (at * 7919) % 251),
    );
    for (const name of ['Noise.xlsx', 'Noise.xls', 'Noise.ods']) {
      await assert.rejects(convert(name, noise, 'CSV'), {
        message: SHEET_WORDS.notSheet,
      });
    }
    await assert.rejects(convert('Noise.csv', noise, 'JSON'), {
      message: SHEET_WORDS.notText,
    });
  });

  test('a named pipe is refused at once, never waited on', async () => {
    const dir = folder();
    const input = path.join(dir, 'Pipe.csv');
    execFileSync('mkfifo', [input]);
    await assert.rejects(convertSheets({ input, dir, to: 'JSON' }), {
      message: SHEET_WORDS.notSheet,
    });
  });

  test('a workbook locked with a password says so', async () => {
    const compound = Buffer.concat([
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      Buffer.alloc(504),
    ]);
    await assert.rejects(convert('Locked.xlsx', compound, 'CSV'), {
      message: SHEET_WORDS.locked,
    });
  });

  test('a file of a kind it doesn’t read is refused', async () => {
    await assert.rejects(convert('Letter.docx', 'x', 'CSV'), {
      message: SHEET_WORDS.notSheet,
    });
  });

  test('a cell longer than a workbook holds is said', async () => {
    await assert.rejects(
      convert('Long.csv', `${'x'.repeat(32_768)}\n`, 'Excel'),
      {
        message: /holds more text than Excel allows/,
      },
    );
  });
});

describe('macros', () => {
  /** An Excel workbook with macros, as Excel saves one. */
  function withMacros(): Buffer {
    const book = utils.book_new();
    utils.book_append_sheet(book, utils.aoa_to_sheet([['kept', 1]]), 'S');
    // What a macro project looks like from outside: a compound file.
    const project = Buffer.concat([
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      Buffer.from('Sub AutoOpen() Shell "MACRO-RAN" End Sub'),
    ]);
    (book as { vbaraw?: Buffer }).vbaraw = project;
    return write(book, {
      type: 'buffer',
      bookType: 'xlsm',
      bookVBA: true,
    }) as Buffer;
  }

  test('a workbook with macros is read for its values; its macros are left out', async () => {
    const bytes = withMacros();
    assert.ok(bytes.includes('vbaProject.bin'));
    for (const to of ['Excel', 'CSV'] as const) {
      const { result, read: made } = await convert('Macros.xlsm', bytes, to);
      assert.deepEqual(plain(made[0].book.sheets[0].rows), [['kept', 1]]);
      assert.match(result.note ?? '', /macros were left out and never ran/);
      const out = readFileSync(result.files[0].file);
      assert.ok(!out.includes('vbaProject'), to);
      assert.ok(!out.includes('MACRO-RAN'), to);
    }
  });
});
