// Any document as text: each kind of test document read as a tool would,
// with a fake of macOS's converter where it isn't, and PDFs through the
// reader with its worker's own code in this process.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { WorkerHandle } from '../../../src/pdf/pool';
import { PdfReader } from '../../../src/pdf/reader';
import { serveReader } from '../../../src/pdf/worker/serve';
import {
  DocumentError,
  NOT_CONVERTED,
  NOT_READ,
  NOT_TEXT,
  NO_CONVERTER,
  PDF_LOCKED,
  type ReadDeps,
  TEXTUTIL,
  readDocument,
  scannedNote,
} from '../../../src/text/read';
import { MAX_DOCUMENT_CHARS, cutNote } from '../../../shared/text/detect';
import {
  type TextEncoding,
  cues,
  docx,
  documentParts,
  freshDir,
  html,
  longText,
  md,
  noTextutil,
  rtf,
  srt,
  txt,
  unicodeText,
  vtt,
  westernText,
  writeFixture,
} from '../../fixtures/texts';
import * as pdfs from '../pdf/documents';

// ---------------------------------------------------------------------------
// What reading needs, in tests

/** A PDF reader over the worker's own code, in this process. */
function inProcessWorker(): WorkerHandle {
  const events = new EventEmitter();
  const take = serveReader(
    (message) =>
      setImmediate(() => events.emit('message', structuredClone(message))),
    () => 1,
  );
  return {
    postMessage: (message) => take(structuredClone(message)),
    kill: () => {
      setImmediate(() => events.emit('exit', 0));
      return true;
    },
    on: events.on.bind(events) as WorkerHandle['on'],
  };
}

const reader = new PdfReader({ fork: inProcessWorker });
after(() => reader.stop());

/** A program standing in for textutil: a shell script running `body`,
 *  which writes the arguments it was given beside itself. */
function fakeConverter(body: string): { program: string; args: string } {
  const dir = freshDir('textutil');
  const program = path.join(dir, 'textutil');
  const args = path.join(dir, 'args');
  writeFileSync(
    program,
    `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > '${args}'\n${body}\n`,
  );
  chmodSync(program, 0o755);
  return { program, args };
}

/** What `documentParts` comes out of textutil as: the heading and each
 *  paragraph on a line of its own. */
const convertedParts = [documentParts.heading, ...documentParts.paragraphs];

const fakeDeps = (textutil: string | null): ReadDeps => ({
  textutil,
  reader: () => reader,
});

/** The real converter where this machine has it, else a fake that writes
 *  what it would. */
const converterHere = (): ReadDeps =>
  fakeDeps(
    noTextutil
      ? fakeConverter(
          `printf '%s\\n' ${convertedParts.map((p) => `'${p}'`).join(' ')}`,
        ).program
      : TEXTUTIL,
  );

/** Reads `bytes` saved as `name`. */
async function read(
  name: string,
  bytes: string | Uint8Array,
  deps = fakeDeps(null),
) {
  return readDocument(writeFixture(name, bytes), {}, deps);
}

async function refused(promise: Promise<unknown>, words: string) {
  await assert.rejects(promise, (error: Error) => {
    assert.ok(error instanceof DocumentError, String(error));
    assert.equal(error.message, words);
    return true;
  });
}

// ---------------------------------------------------------------------------

describe('text files, read as they are', () => {
  const cases: [TextEncoding, string][] = [
    ['utf8', unicodeText],
    ['utf8-bom', unicodeText],
    ['utf16le-bom', unicodeText],
    ['utf16be-bom', unicodeText],
    ['latin1', westernText],
  ];
  for (const [encoding, text] of cases) {
    test(`a .txt in ${encoding}`, async () => {
      assert.deepEqual(await read('notes.txt', txt(text, encoding)), {
        kind: 'plain',
        text,
        note: null,
        pages: null,
        scanned: [],
      });
    });
  }

  test('Markdown and subtitles keep their kind and every character', async () => {
    const markdown = await read('Trip.md', md());
    assert.equal(markdown.kind, 'markdown');
    assert.equal(markdown.text, md());
    const subtitles = await read('Film.srt', srt());
    assert.equal(subtitles.kind, 'srt');
    assert.equal(subtitles.text, srt());
    const captions = await read('Film.VTT', vtt());
    assert.equal(captions.kind, 'vtt');
    assert.equal(captions.text, vtt());
    for (const cue of cues) assert.ok(subtitles.text.includes(cue.text));
  });

  test('Windows line endings come out plain', async () => {
    const result = await read('notes.txt', 'one\r\ntwo\r\n');
    assert.equal(result.text, 'one\ntwo\n');
  });

  test('a long text is read whole', async () => {
    const text = longText(20_000);
    assert.equal((await read('long.txt', text)).text, text);
  });

  test('past two million characters, the rest is left out and said', async () => {
    const line = `${'word '.repeat(19)}word\n`;
    const text = line.repeat(
      Math.ceil((MAX_DOCUMENT_CHARS * 1.5) / line.length),
    );
    const result = await read('huge.txt', text);
    assert.ok(result.text.length <= MAX_DOCUMENT_CHARS);
    assert.ok(result.text.length > MAX_DOCUMENT_CHARS * 0.9);
    assert.ok(text.startsWith(result.text));
    assert.ok(result.text.endsWith('\n'));
    assert.equal(result.note, cutNote());
  });

  test('a file of many-byte characters cut by bytes is still whole characters', async () => {
    // Four bytes each in UTF-8, so the bytes read run out first.
    const text = '🎉'.repeat(MAX_DOCUMENT_CHARS);
    const result = await read('party.txt', text);
    assert.equal(result.note, cutNote());
    assert.equal(result.text.length % 2, 0);
    assert.match(result.text, /^(?:🎉)+$/u);
  });

  test('a picture named .txt isn’t text', async () => {
    const png = Uint8Array.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13,
    ]);
    await refused(read('photo.txt', png), NOT_TEXT);
  });

  test('an empty file is empty text', async () => {
    const result = await read('empty.txt', '');
    assert.equal(result.text, '');
    assert.equal(result.note, null);
  });
});

describe('what isn’t read', () => {
  test('a kind Offlane doesn’t read as text', async () => {
    await refused(read('photo.jpg', 'x'), NOT_READ);
    await refused(read('notes', 'x'), NOT_READ);
  });

  test('a path that isn’t a whole, absolute one', async () => {
    await refused(readDocument('notes.txt'), NOT_READ);
    await refused(readDocument('/tmp/../etc/notes.txt'), NOT_READ);
    await refused(readDocument('/tmp/a\0b.txt'), NOT_READ);
  });

  test('a folder named like a document', async () => {
    const dir = path.join(freshDir('folder'), 'notes.txt');
    mkdirSync(dir);
    await refused(readDocument(dir, {}, fakeDeps(null)), NOT_READ);
  });

  test('a pipe named like a document, without waiting on it', async () => {
    const fifo = path.join(freshDir('fifo'), 'notes.txt');
    const made = spawnSync('mkfifo', [fifo]);
    if (made.status !== 0) return;
    await refused(readDocument(fifo, {}, fakeDeps(null)), NOT_READ);
  });

  test('a file that is gone', async () => {
    const gone = path.join(freshDir('gone'), 'notes.txt');
    await refused(
      readDocument(gone, {}, fakeDeps(null)),
      'This file isn’t there any more.',
    );
  });

  test('a link is read as the file it leads to', async () => {
    const target = writeFixture('real.txt', 'Linked words');
    const link = path.join(freshDir('link'), 'link.txt');
    symlinkSync(target, link);
    assert.equal(
      (await readDocument(link, {}, fakeDeps(null))).text,
      'Linked words',
    );
  });

  test('cancelled before it starts', async () => {
    const file = writeFixture('notes.txt', 'words');
    await assert.rejects(
      readDocument(file, { signal: AbortSignal.abort() }, fakeDeps(null)),
      /Cancelled/,
    );
  });
});

describe('documents macOS turns into text', () => {
  test('without textutil, each such kind is refused in words', async () => {
    for (const name of [
      'a.rtf',
      'a.doc',
      'a.docx',
      'a.html',
      'a.htm',
      'a.odt',
    ]) {
      await refused(read(name, 'x', fakeDeps(null)), NO_CONVERTER);
    }
  });

  test('an HTML page, with nothing it links to fetched', async () => {
    const deps = converterHere();
    const file = writeFixture('notes.html', html());
    const result = await readDocument(file, {}, deps);
    assert.equal(result.kind, 'plain');
    for (const part of convertedParts)
      assert.ok(result.text.includes(part), part);
    assert.equal(result.note, null);
  });

  test('the converter is asked for plain UTF-8, loading nothing, on the file', async () => {
    const fake = fakeConverter(`printf 'Words'`);
    const file = writeFixture('Report.docx', 'not really Word');
    const result = await readDocument(file, {}, fakeDeps(fake.program));
    assert.equal(result.text, 'Words');
    assert.deepEqual(readFileSync(fake.args, 'utf8').trim().split('\n'), [
      '-convert',
      'txt',
      '-encoding',
      'UTF-8',
      '-noload',
      '-stdout',
      file,
    ]);
  });

  test('pictures’ marks and page breaks are taken out of converted text', async () => {
    const fake = fakeConverter(
      `printf 'A\\357\\277\\274B\\342\\200\\250C\\fD'`,
    );
    const result = await read('a.rtf', 'x', fakeDeps(fake.program));
    assert.equal(result.text, 'AB\nC\n\nD');
  });

  test('a document the converter can’t read', async () => {
    const fake = fakeConverter(`echo 'Error reading' >&2; exit 1`);
    await refused(read('a.doc', 'x', fakeDeps(fake.program)), NOT_CONVERTED);
  });

  test('a converter that writes too much is stopped, and the cut said', async () => {
    const fake = fakeConverter(
      `yes 'A line of converted words.' | head -c ${MAX_DOCUMENT_CHARS * 6}`,
    );
    const result = await read('big.odt', 'x', fakeDeps(fake.program));
    assert.ok(result.text.length <= MAX_DOCUMENT_CHARS);
    assert.ok(result.text.startsWith('A line of converted words.\n'));
    assert.equal(result.note, cutNote());
  });

  test('cancelling stops the converter', async () => {
    const fake = fakeConverter('sleep 30');
    const controller = new AbortController();
    const file = writeFixture('slow.docx', 'x');
    const started = Date.now();
    const reading = readDocument(
      file,
      { signal: controller.signal },
      fakeDeps(fake.program),
    );
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(reading, /Cancelled/);
    assert.ok(Date.now() - started < 10_000);
  });

  for (const [name, make] of [
    ['rtf', rtf],
    ['docx', docx],
  ] as const) {
    test(`a real ${name} document`, { skip: noTextutil ?? false }, async () => {
      const result = await read(`notes.${name}`, make()!, fakeDeps(TEXTUTIL));
      for (const part of convertedParts)
        assert.ok(result.text.includes(part), part);
    });
  }
});

describe('PDFs, through the reader', () => {
  test('each page’s words, in order, with progress', async () => {
    const seen: number[] = [];
    const file = writeFixture('Lease.pdf', await pdfs.text(3));
    const result = await readDocument(
      file,
      { progress: (fraction) => seen.push(fraction) },
      fakeDeps(null),
    );
    assert.equal(result.kind, 'plain');
    assert.deepEqual(result.pages, ['Page 1', 'Page 2', 'Page 3']);
    assert.equal(result.text, 'Page 1\n\nPage 2\n\nPage 3');
    assert.deepEqual(result.scanned, []);
    assert.equal(result.note, null);
    assert.deepEqual(seen, [1 / 3, 2 / 3, 1]);
  });

  test('scanned pages are listed and said, not read', async () => {
    const file = writeFixture('Scan.pdf', await pdfs.scan(2));
    const result = await readDocument(file, {}, fakeDeps(null));
    assert.deepEqual(result.scanned, [0, 1]);
    assert.equal(result.text, '');
    assert.equal(result.note, scannedNote(2, 2));
  });

  test('a PDF with a password is refused in words', async () => {
    const file = writeFixture('Locked.pdf', await pdfs.locked('secret'));
    await refused(readDocument(file, {}, fakeDeps(null)), PDF_LOCKED);
  });

  test('a file named .pdf that isn’t one', async () => {
    const file = writeFixture('Fake.pdf', pdfs.notPdf());
    await assert.rejects(readDocument(file, {}, fakeDeps(null)), DocumentError);
  });

  test('a cancelled reading fails as cancelled', async () => {
    const controller = new AbortController();
    const file = writeFixture('Long.pdf', await pdfs.text(20));
    const reading = readDocument(
      file,
      {
        signal: controller.signal,
        progress: (fraction) => {
          if (fraction > 0.2) controller.abort();
        },
      },
      fakeDeps(null),
    );
    await assert.rejects(reading, /Cancelled/);
  });

  test('the reader lets go of each PDF it was asked to read', async () => {
    const asked: string[] = [];
    const counting: ReadDeps = {
      textutil: null,
      reader: () => ({
        ask: (ask, options) => {
          asked.push(ask.do);
          return reader.ask(ask, options);
        },
      }),
    };
    const file = writeFixture('Two.pdf', await pdfs.text(2));
    await readDocument(file, {}, counting);
    const locked = writeFixture('Locked.pdf', await pdfs.locked('pw'));
    await assert.rejects(readDocument(locked, {}, counting));
    assert.deepEqual(asked, ['open', 'text', 'text', 'close', 'open', 'close']);
  });

  test('the notes for scanned pages', () => {
    assert.equal(
      scannedNote(1, 1),
      'This PDF’s page is a picture, with no words to read.',
    );
    assert.equal(
      scannedNote(3, 3),
      'This PDF’s pages are pictures, with no words to read.',
    );
    assert.equal(
      scannedNote(1, 4),
      '1 page is a picture, with no words to read; it was left out.',
    );
    assert.equal(
      scannedNote(2, 4),
      '2 pages are pictures, with no words to read; they were left out.',
    );
  });
});
