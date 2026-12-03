import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { RunOwners, readOutputText } from '../../main/tools/outputs';
import { localOwner, type OwnerKey, ownerKey } from '../../shared/core/owner';
import {
  MAX_TEXT_BYTES,
  SHOWN_CHARS,
  cueClock,
  decodeText,
  madeOnThisMac,
  parseCues,
  shownCues,
  shownPart,
  textKindOf,
  wordsOf,
} from '../../shared/textResult';

// The temporary folder is reached through a link on macOS.
const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'text-result-')));
after(() => rmSync(dir, { recursive: true, force: true }));

const write = (name: string, body: string | Uint8Array) => {
  const file = path.join(dir, name);
  writeFileSync(file, body);
  return file;
};

const bytes = (...values: number[]) => new Uint8Array(values);

// Subtitles with what real ones hold: accents, right-to-left and CJK
// lines, markup, a cue past the end of a short clip, and cues that overlap.
const srt = [
  '1',
  '00:00:01,000 --> 00:00:03,500',
  'Café crème, s’il vous plaît.',
  '',
  '2',
  '00:00:04,000 --> 00:00:06,000',
  '<i>مرحبا بالعالم</i>',
  '',
  '3',
  '00:00:05,000 --> 00:00:07,250',
  '{\\an8}你好，世界',
  'שלום',
  '',
  '4',
  '01:02:09,000 --> 01:02:10,000',
  'Past the end.',
  '',
].join('\r\n');

const vtt = [
  'WEBVTT - made by hand',
  '',
  'NOTE a note that is not a cue',
  '',
  'STYLE',
  '::cue { color: yellow }',
  '',
  'intro',
  '00:01.000 --> 00:02.500 align:start position:10%',
  '<v Ana>Olá, <b>mundo</b> &amp; more</v>',
  '',
  '00:00:00.500 --> 00:00:01.500',
  'Earlier, <00:00:01.000>karaoke',
  '',
  '00:03.000 --> 00:02.000',
  'Ends before it starts.',
  '',
  'broken --> nothing',
  'Not a cue.',
  '',
].join('\n');

describe('textKindOf', () => {
  test('text files by their extension, in any case', () => {
    assert.equal(textKindOf('notes.txt'), 'plain');
    assert.equal(textKindOf('Summary.MD'), 'markdown');
    assert.equal(textKindOf('a.b.srt'), 'srt');
    assert.equal(textKindOf('talk.vtt'), 'vtt');
  });

  test('nothing else is text', () => {
    for (const name of ['clip.mp4', 'doc.pdf', 'txt', 'notes.txt.png', '']) {
      assert.equal(textKindOf(name), null, name);
    }
  });
});

describe('decodeText', () => {
  test('UTF-8, with or without its mark', () => {
    const text = 'Crème brûlée 🍮';
    const encoded = new TextEncoder().encode(text);
    assert.equal(decodeText(encoded), text);
    assert.equal(
      decodeText(new Uint8Array([0xef, 0xbb, 0xbf, ...encoded])),
      text,
    );
  });

  test('UTF-16 either way round, by its mark', () => {
    assert.equal(decodeText(bytes(0xff, 0xfe, 0x48, 0, 0xe9, 0)), 'Hé');
    assert.equal(decodeText(bytes(0xfe, 0xff, 0, 0x48, 0, 0xe9)), 'Hé');
  });

  test('anything that is not text is refused', () => {
    // Latin-1, which no text tool writes.
    assert.equal(decodeText(bytes(0x63, 0x61, 0x66, 0xe9)), null);
    // A PNG's first bytes.
    assert.equal(
      decodeText(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)),
      null,
    );
    // Valid UTF-8, but holding a NUL.
    assert.equal(decodeText(bytes(0x61, 0x00, 0x62)), null);
  });

  test('an empty file is empty text', () => {
    assert.equal(decodeText(new Uint8Array()), '');
  });
});

describe('parseCues', () => {
  test('an SRT file: times, words without markup, every line', () => {
    assert.deepEqual(parseCues(srt), [
      { start: 1, end: 3.5, text: 'Café crème, s’il vous plaît.' },
      { start: 4, end: 6, text: 'مرحبا بالعالم' },
      { start: 5, end: 7.25, text: '你好，世界\nשלום' },
      { start: 3729, end: 3730, text: 'Past the end.' },
    ]);
  });

  test('a VTT file: header, notes and styles passed over; short times', () => {
    assert.deepEqual(parseCues(vtt), [
      { start: 0.5, end: 1.5, text: 'Earlier, karaoke' },
      { start: 1, end: 2.5, text: 'Olá, mundo & more' },
      { start: 3, end: 3, text: 'Ends before it starts.' },
    ]);
  });

  test('cues that start together keep the file’s order', () => {
    const together = [
      '00:00:01,000 --> 00:00:02,000',
      'First',
      '',
      '00:00:01,000 --> 00:00:03,000',
      'Second',
    ].join('\n');
    assert.deepEqual(
      parseCues(together).map((cue) => cue.text),
      ['First', 'Second'],
    );
  });

  test('damaged blocks and empty files give no cues', () => {
    assert.deepEqual(parseCues(''), []);
    assert.deepEqual(parseCues('just some words\n\nmore words'), []);
    assert.deepEqual(parseCues('1\n00:00:99,000 --> 00:01:00,000\nBad'), []);
    assert.deepEqual(
      parseCues('1\n2\n3\n00:00:01,000 --> 00:00:02,000\nx'),
      [],
    );
    assert.deepEqual(parseCues('00:00:01,000 --> 00:00:02,000\n<i></i>'), []);
  });

  test('copying a transcript copies its words, without times', () => {
    assert.equal(
      wordsOf(parseCues(srt)),
      'Café crème, s’il vous plaît.\nمرحبا بالعالم\n你好，世界\nשלום\nPast the end.',
    );
  });

  test('times read as the card shows them', () => {
    assert.equal(cueClock(0), '0:00');
    assert.equal(cueClock(42.9), '0:42');
    assert.equal(cueClock(3729), '1:02:09');
  });
});

describe('shownPart', () => {
  test('a short text is shown whole', () => {
    assert.deepEqual(shownPart('Short.'), { shown: 'Short.', more: false });
    const exact = 'x'.repeat(SHOWN_CHARS);
    assert.deepEqual(shownPart(exact), { shown: exact, more: false });
  });

  test('a long one ends at a word, within the limit', () => {
    const text = 'word '.repeat(2000);
    const { shown, more } = shownPart(text);
    assert.equal(more, true);
    assert.ok(shown.length <= SHOWN_CHARS);
    assert.ok(shown.length > SHOWN_CHARS * 0.8);
    assert.ok(shown.endsWith('word'));
  });

  test('never half of an emoji', () => {
    const text = `${'x'.repeat(9)}😀${'y'.repeat(20)}`;
    const { shown } = shownPart(text, 10);
    assert.equal(shown, 'x'.repeat(9));
    assert.equal(shownPart(text, 11).shown, `${'x'.repeat(9)}😀`);
  });

  test('a transcript shows as many lines as fit, and always the first', () => {
    const cues = Array.from({ length: 100 }, (_, index) => ({
      start: index,
      end: index + 1,
      text: 'w'.repeat(99),
    }));
    const { shown, more } = shownCues(cues);
    assert.equal(shown.length, SHOWN_CHARS / 100);
    assert.equal(more, true);
    const long = [{ start: 0, end: 1, text: 'w'.repeat(SHOWN_CHARS * 2) }];
    assert.deepEqual(shownCues(long), { shown: long, more: false });
    assert.deepEqual(shownCues([]), { shown: [], more: false });
  });
});

describe('madeOnThisMac', () => {
  test('each text tool says what it did here', () => {
    assert.equal(madeOnThisMac('extract-text'), 'Recognized on this Mac');
    assert.equal(madeOnThisMac('transcribe'), 'Transcribed on this Mac');
    assert.equal(madeOnThisMac('translate'), 'Translated on this Mac');
    assert.equal(
      madeOnThisMac('summarize'),
      'Summarized on this Mac. Check it before relying on it.',
    );
  });

  test('with the engine, once there is a choice', () => {
    assert.equal(
      madeOnThisMac('transcribe', 'Whisper Small'),
      'Transcribed on this Mac with Whisper Small',
    );
    assert.equal(
      madeOnThisMac('summarize', 'macOS'),
      'Summarized on this Mac with macOS. Check it before relying on it.',
    );
  });

  test('other tools say nothing', () => {
    assert.equal(madeOnThisMac('convert-video'), null);
    assert.equal(madeOnThisMac(''), null);
  });
});

describe('readOutputText', () => {
  test('a text output, as its kind', async () => {
    assert.deepEqual(await readOutputText(write('a.txt', 'Hello\nthere')), {
      kind: 'plain',
      text: 'Hello\nthere',
    });
    assert.deepEqual(await readOutputText(write('b.md', '# Title\n- one')), {
      kind: 'markdown',
      text: '# Title\n- one',
    });
    const read = await readOutputText(write('c.srt', srt));
    assert.equal(read.kind, 'srt');
    assert.equal(parseCues(read.text).length, 4);
  });

  test('up to the limit, but never past it', async () => {
    const full = write('full.txt', 'a'.repeat(MAX_TEXT_BYTES));
    assert.equal((await readOutputText(full)).text.length, MAX_TEXT_BYTES);
    const big = write('big.txt', 'a'.repeat(3 * 1024 * 1024));
    await assert.rejects(readOutputText(big), /too long to show/);
  });

  test('a binary file is refused, whatever its name', async () => {
    const png = write('picture.txt', bytes(0x89, 0x50, 0x4e, 0x47, 0, 0, 0));
    await assert.rejects(readOutputText(png), /isn’t text/);
    const video = write('clip.mp4', 'not really a video');
    await assert.rejects(readOutputText(video), /isn’t text/);
  });

  test('a link put in its place is not followed', async () => {
    const secret = write('secret.txt', 'private');
    const link = path.join(dir, 'swapped.txt');
    symlinkSync(secret, link);
    await assert.rejects(readOutputText(link), /no longer there/);
  });

  test('a pipe of that name is refused, not waited on', async () => {
    const pipe = path.join(dir, 'pipe.txt');
    execFileSync('mkfifo', [pipe]);
    await assert.rejects(readOutputText(pipe), /isn’t text/);
  });

  test('a folder or a missing file is refused', async () => {
    await assert.rejects(
      readOutputText(path.join(dir, 'gone.txt')),
      /no longer there/,
    );
    const folder = path.join(dir, 'folder.txt');
    mkdirSync(folder);
    await assert.rejects(readOutputText(folder));
  });
});

describe('RunOwners', () => {
  const run = '11111111-1111-1111-1111-111111111111';
  const open = (pages: number[]) => (owner: OwnerKey) =>
    pages.some((page) => localOwner(page) === owner);

  test('a run is read by the page that ran it', () => {
    const owners = new RunOwners();
    owners.claim([run], localOwner(1));
    assert.equal(owners.mayRead(run, localOwner(1), open([1, 2])), true);
  });

  test('another open window’s run is refused', () => {
    const owners = new RunOwners();
    owners.claim([run], localOwner(1));
    assert.equal(owners.mayRead(run, localOwner(2), open([1, 2])), false);
  });

  test('a run whose page has gone, or from before, is anyone’s', () => {
    const owners = new RunOwners();
    owners.claim([run], localOwner(1));
    assert.equal(owners.mayRead(run, localOwner(2), open([2])), true);
    const kept = '22222222-2222-2222-2222-222222222222';
    assert.equal(owners.mayRead(kept, localOwner(2), open([1, 2])), true);
  });

  test('a run from the same page number on another connection is refused', () => {
    const owners = new RunOwners();
    owners.claim([run], ownerKey('c7', 1));
    const live = () => true;
    assert.equal(owners.mayRead(run, localOwner(1), live), false);
    assert.equal(owners.mayRead(run, ownerKey('c7', 1), live), true);
  });

  test('a connection closing lets go of the runs its pages started', () => {
    const owners = new RunOwners();
    const kept = '22222222-2222-2222-2222-222222222222';
    owners.claim([run], ownerKey('c7', 1));
    owners.claim([kept], localOwner(1));
    const live = () => true;
    owners.forgetConnection('c');
    assert.equal(owners.mayRead(run, localOwner(2), live), false);
    owners.forgetConnection('c7');
    assert.equal(owners.mayRead(run, localOwner(2), live), true);
    assert.equal(owners.mayRead(kept, localOwner(2), live), false);
  });

  test('a run taken off the list is forgotten', () => {
    const owners = new RunOwners();
    owners.claim([run], localOwner(1));
    owners.forget(run);
    assert.equal(owners.mayRead(run, localOwner(2), open([1, 2])), true);
  });
});
