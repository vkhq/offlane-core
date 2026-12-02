// What a document is and how its bytes are written: its kind by name, its
// encoding found from its bytes, the start of a long file read without a
// broken character, and a long text cut where a person would expect.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  DOCUMENT_EXTENSIONS,
  MAX_DOCUMENT_BYTES,
  MAX_DOCUMENT_CHARS,
  capText,
  cutNote,
  decodeDocument,
  detectEncoding,
  documentKindOf,
  wholeCharacters,
} from '../../../shared/text/detect';
import {
  type TextEncoding,
  txt,
  unicodeText,
  westernText,
} from '../../fixtures/texts';

describe('a document’s kind', () => {
  test('by its extension, in any case', () => {
    assert.equal(documentKindOf('notes.txt'), 'plain');
    assert.equal(documentKindOf('README.MD'), 'markdown');
    assert.equal(documentKindOf('a.markdown'), 'markdown');
    assert.equal(documentKindOf('film.srt'), 'srt');
    assert.equal(documentKindOf('film.vtt'), 'vtt');
    for (const name of ['a.rtf', 'a.doc', 'a.DOCX', 'a.html', 'a.htm', 'a.odt'])
      assert.equal(documentKindOf(name), 'rich', name);
    assert.equal(documentKindOf('Lease.pdf'), 'pdf');
  });

  test('none for what isn’t read as text', () => {
    for (const name of [
      'photo.jpg',
      'notes',
      'notes.',
      '.txt.zip',
      'a.constructor',
      'a.toString',
      'a.__proto__',
      'Report.pages',
    ])
      assert.equal(documentKindOf(name), null, name);
  });

  test('every extension listed is one it reads', () => {
    for (const extension of DOCUMENT_EXTENSIONS)
      assert.notEqual(documentKindOf(`a.${extension}`), null);
  });
});

describe('a text file’s encoding', () => {
  const cases: [TextEncoding, string, string][] = [
    ['utf8', unicodeText, 'utf-8'],
    ['utf8-bom', unicodeText, 'utf-8'],
    ['utf16le-bom', unicodeText, 'utf-16le'],
    ['utf16be-bom', unicodeText, 'utf-16be'],
    ['latin1', westernText, 'windows-1252'],
  ];

  for (const [made, text, encoding] of cases) {
    test(`${made} reads back as it was written`, () => {
      const decoded = decodeDocument(txt(text, made));
      assert.deepEqual(decoded, { text, encoding });
    });
  }

  test('ASCII is UTF-8', () => {
    assert.deepEqual(detectEncoding(new TextEncoder().encode('plain')), {
      encoding: 'utf-8',
      mark: 0,
    });
  });

  test('Windows’ quotes and dashes in its Western encoding are read', () => {
    const bytes = Uint8Array.from([0x93, 0x48, 0x69, 0x94, 0x20, 0x96, 0x80]);
    assert.equal(decodeDocument(bytes)?.text, '“Hi” –€');
  });

  test('bytes with a NUL and no byte order mark aren’t text', () => {
    assert.equal(
      decodeDocument(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0, 0])),
      null,
    );
    assert.equal(decodeDocument(Buffer.from('ab\0cd')), null);
  });

  test('UTF-16 that isn’t, or that holds a NUL, isn’t text', () => {
    // A lone second half of a pair.
    assert.equal(
      decodeDocument(Uint8Array.from([0xff, 0xfe, 0x00, 0xdc])),
      null,
    );
    assert.equal(
      decodeDocument(Uint8Array.from([0xff, 0xfe, 0x00, 0x00])),
      null,
    );
  });

  test('Windows and old Mac line endings become plain ones', () => {
    assert.equal(decodeDocument(Buffer.from('a\r\nb\rc\n'))?.text, 'a\nb\nc\n');
  });

  test('an empty file is empty text', () => {
    assert.deepEqual(decodeDocument(new Uint8Array()), {
      text: '',
      encoding: 'utf-8',
    });
  });
});

describe('the start of a long file', () => {
  test('a UTF-8 character cut short is left out, and the rest is still UTF-8', () => {
    const whole = Buffer.from('ab🎉', 'utf8');
    for (let end = 2; end < whole.length; end += 1) {
      const cut = whole.subarray(0, end);
      assert.deepEqual(decodeDocument(cut, true), {
        text: 'ab',
        encoding: 'utf-8',
      });
    }
    assert.equal(decodeDocument(whole, true)?.text, 'ab🎉');
  });

  test('without `cut`, a broken end is read as the Western encoding', () => {
    const cut = Buffer.from('é', 'utf8').subarray(0, 1);
    assert.equal(decodeDocument(cut)?.encoding, 'windows-1252');
  });

  test('UTF-16 loses an odd byte and a lone first half', () => {
    for (const made of ['utf16le-bom', 'utf16be-bom'] as const) {
      const whole = txt('ab🎉', made);
      for (let end = 6; end < whole.length; end += 1) {
        assert.equal(
          decodeDocument(whole.subarray(0, end), true)?.text,
          'ab',
          `${made} ${end}`,
        );
      }
      assert.equal(decodeDocument(whole, true)?.text, 'ab🎉');
    }
  });

  test('a byte of the Western encoding is a whole character', () => {
    const bytes = Uint8Array.from([0xe9, 0xe8]);
    assert.equal(wholeCharacters(bytes, 'windows-1252').length, 2);
  });

  test('enough bytes are read for the most characters in any encoding', () => {
    assert.ok(MAX_DOCUMENT_BYTES >= MAX_DOCUMENT_CHARS * 4);
  });
});

describe('a long text, cut', () => {
  test('a short one is kept whole', () => {
    assert.deepEqual(capText('short', 10), { text: 'short', cut: false });
    assert.deepEqual(capText('0123456789', 10), {
      text: '0123456789',
      cut: false,
    });
  });

  test('at the last line break in its final tenth', () => {
    const text = `${'a'.repeat(95)}\n${'b'.repeat(20)}`;
    assert.deepEqual(capText(text, 100), {
      text: `${'a'.repeat(95)}\n`,
      cut: true,
    });
  });

  test('at the limit when there is no line break near it', () => {
    const text = `${'a'.repeat(50)}\n${'b'.repeat(80)}`;
    const capped = capText(text, 100);
    assert.equal(capped.text.length, 100);
    assert.ok(capped.cut);
  });

  test('never half way through an emoji', () => {
    const text = `${'a'.repeat(99)}🎉🎉`;
    const capped = capText(text, 100);
    assert.equal(capped.text, 'a'.repeat(99));
    assert.ok(capped.cut);
  });

  test('two million characters by default, said in plain words', () => {
    const capped = capText('x'.repeat(MAX_DOCUMENT_CHARS + 1));
    assert.equal(capped.text.length, MAX_DOCUMENT_CHARS);
    assert.equal(
      cutNote(),
      'Only the first 2,000,000 characters were read; the rest was left out.',
    );
  });
});
