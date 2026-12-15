// SPDX-License-Identifier: GPL-3.0-or-later
// Books, comics and other documents made into PDFs by the job worker, over
// the real engine: each kind it opens, laid out on the paper asked for,
// what it had to do without told, and what is refused: copy-protected and
// locked books, damaged ones, and files that aren't what they say.
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { CANCELLED } from '../../../src/pdf/messages';
import {
  BOOK_UNREADABLE,
  MOBI_UNREADABLE,
  PROTECTED,
  ZIP_LOCKED,
  protectsMoreThanFonts,
} from '../../../src/pdf/worker/bookLocks';
import { runJob } from '../../../src/pdf/worker/dispatch';
import { BOOK_CSS, openPdf } from '../../../src/pdf/worker/engine';
import {
  ALREADY_PDF,
  BOOK_GONE,
  BOOK_TOO_BIG,
  FONTS_REPLACED,
  NO_PAGES,
  NO_XPS,
  PICTURES_LEFT_OUT,
  bookNotes,
  pagesLeftOut,
} from '../../../src/pdf/worker/fromBook';
import type { BookFormat } from '../../../shared/pdf/convert';
import { checkJob } from '../../../shared/pdf/jobs';
import { PAPER_SIZES } from '../../../shared/pdf/sheets';
import { MAX_PDF_BYTES } from '../../../shared/pdf/types';
import {
  LONG_TEXT,
  compoundFile,
  encryptionXml,
  epubOf,
  fb2Of,
  mobiOf,
  png,
  tarOf,
  xpsOf,
  zipOf,
} from './books';

let root = '';
let cases = 0;

before(async () => {
  // The temporary folder is reached through a link on a Mac.
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'from-book-')));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** `bytes` saved as `name` in a folder of its own, with an empty folder for
 *  the job to write in. */
async function setup(name: string, bytes: Uint8Array) {
  const at = path.join(root, `case-${cases++}`);
  const dir = path.join(at, 'job');
  await mkdir(dir, { recursive: true });
  const input = path.join(at, name);
  await writeFile(input, bytes);
  return { input, dir };
}

/** Runs the job as the worker does, after checking it as the worker does. */
async function make(
  name: string,
  bytes: Uint8Array,
  {
    paper = 'a4',
    signal = new AbortController().signal,
  }: { paper?: 'a4' | 'letter'; signal?: AbortSignal } = {},
) {
  const { input, dir } = await setup(name, bytes);
  const format = path.extname(name).slice(1) as BookFormat;
  const job = checkJob({ kind: 'from-book', input, format, paper });
  assert.ok(job, name);
  const told: number[] = [];
  const result = await runJob(job, {
    dir,
    secrets: {},
    signal,
    progress: (percent) => told.push(percent),
  });
  return { result, dir, told };
}

/** The PDF at `file`: its pages' sizes and the text on them. */
async function opened(file: string) {
  const document = await openPdf(await readFile(file));
  try {
    const pages: { size: [number, number]; text: string }[] = [];
    for (let index = 0; index < document.countPages(); index++) {
      const page = document.loadPage(index);
      try {
        const [x0, y0, x1, y1] = page.getBounds();
        pages.push({
          size: [x1 - x0, y1 - y0],
          text: page.toStructuredText('preserve-whitespace').asText(),
        });
      } finally {
        page.destroy();
      }
    }
    return pages;
  } finally {
    document.destroy();
  }
}

/** Whether `size` is `paper`'s, as near as a PDF keeps it. */
const isPaper = (size: [number, number], paper: 'a4' | 'letter') =>
  Math.abs(size[0] - PAPER_SIZES[paper][0]) < 0.5 &&
  Math.abs(size[1] - PAPER_SIZES[paper][1]) < 0.5;

/** Runs a job expected to fail, giving its words. */
async function refusal(name: string, bytes: Uint8Array): Promise<string> {
  try {
    await make(name, bytes);
  } catch (error) {
    return (error as Error).message;
  }
  assert.fail(`${name} was made into a PDF`);
}

describe('each kind it opens', () => {
  test('an EPUB is laid out on A4, page after page, words and all', async () => {
    const { result, dir, told } = await make('Novel.epub', epubOf());
    assert.deepEqual(result.files, [path.join(dir, 'Novel.pdf')]);
    assert.equal(result.note, undefined);
    const pages = await opened(result.files[0]);
    assert.ok(pages.length > 1, `${pages.length} pages`);
    for (const page of pages) assert.ok(isPaper(page.size, 'a4'));
    assert.match(pages[0].text, /Chapter One/);
    assert.match(pages[0].text, /quick brown fox/);
    assert.equal(told.at(-1), 100);
    // Nothing else is left in the job's folder.
    assert.deepEqual(await readdir(dir), ['Novel.pdf']);
  });

  test('on Letter, where the Mac uses it', async () => {
    const { result } = await make('Novel.epub', epubOf(), { paper: 'letter' });
    for (const page of await opened(result.files[0])) {
      assert.ok(isPaper(page.size, 'letter'));
    }
  });

  test('a book’s words keep a printed page’s margins', async () => {
    assert.match(BOOK_CSS, /@page\s*\{\s*margin:\s*2cm/);
    const { result } = await make('Novel.epub', epubOf());
    const document = await openPdf(await readFile(result.files[0]));
    try {
      const page = document.loadPage(0);
      let left = Infinity;
      page.toStructuredText('preserve-whitespace').walk({
        beginLine: (bbox) => {
          left = Math.min(left, bbox[0]);
        },
      });
      page.destroy();
      // Two centimetres is about 57 points.
      assert.ok(left > 50, `text starts ${left} points in`);
    } finally {
      document.destroy();
    }
  });

  test('a MOBI book, uncompressed, is read: MOBI works', async () => {
    const { result } = await make(
      'Old.mobi',
      mobiOf(
        `<html><body><h1>Title Here</h1><p>${LONG_TEXT}</p></body></html>`,
      ),
    );
    const pages = await opened(result.files[0]);
    assert.ok(pages.length > 1);
    assert.match(pages[0].text, /Title Here/);
    assert.match(pages[0].text, /quick brown fox/);
  });

  test('a MOBI book in its own compression, as most are, is read', async () => {
    const { result } = await make(
      'Café.mobi',
      mobiOf(
        `<html><body><h1>Café Title</h1><p>${LONG_TEXT}</p></body></html>`,
        { compression: 2 },
      ),
    );
    const pages = await opened(result.files[0]);
    assert.ok(pages.length > 1);
    assert.match(pages[0].text, /Café Title/);
    assert.match(pages[0].text, /quick brown fox/);
  });

  test('a FictionBook, with its picture', async () => {
    const { result } = await make('Tale.fb2', fb2Of(await png()));
    const pages = await opened(result.files[0]);
    assert.match(pages[0].text, /quick brown fox/);
    assert.equal(result.note, undefined);
  });

  test('a comic book zip keeps each picture’s own page size', async () => {
    const picture = await png(400, 600);
    const { result } = await make(
      'Comic.cbz',
      zipOf([
        { name: '01.png', data: picture },
        { name: '02.png', data: await png(600, 400) },
      ]),
    );
    const pages = await opened(result.files[0]);
    assert.equal(pages.length, 2);
    assert.ok(pages[0].size[1] > pages[0].size[0], 'first is tall');
    assert.ok(pages[1].size[0] > pages[1].size[1], 'second is wide');
  });

  test('a comic book tar', async () => {
    const { result } = await make(
      'Comic.cbt',
      tarOf([
        { name: '01.png', data: await png() },
        { name: '02.png', data: await png() },
        { name: '03.png', data: await png() },
      ]),
    );
    assert.equal((await opened(result.files[0])).length, 3);
  });

  test('XPS and OpenXPS are said plainly not to be made yet', async () => {
    // The engine the core has opens neither; should one that does come,
    // these make PDFs, and this test says so.
    for (const [name, bytes] of [
      ['Form.xps', xpsOf()],
      ['Form.oxps', xpsOf(true)],
    ] as const) {
      try {
        const { result } = await make(name, bytes);
        assert.equal((await opened(result.files[0])).length, 1);
      } catch (error) {
        assert.equal((error as Error).message, NO_XPS);
      }
    }
  });
});

describe('what it does without is told', () => {
  test('a font it can’t find, and pictures it can’t read', async () => {
    const { result } = await make(
      'Styled.epub',
      epubOf({
        css: '@font-face { font-family: Gone; src: url(gone.ttf) } body { font-family: Gone }',
        body: `<p>${LONG_TEXT}</p><img src="missing.png"/><img src="broken.png"/>`,
        extra: [{ name: 'OEBPS/broken.png', data: 'not a picture' }],
      }),
    );
    const notes = result.note?.split('\n');
    assert.deepEqual(notes, [FONTS_REPLACED, PICTURES_LEFT_OUT]);
    // The words are still there.
    assert.match((await opened(result.files[0]))[0].text, /quick brown fox/);
  });

  test('a picture from the web is never fetched, and is told as left out', async () => {
    const { result } = await make(
      'Web.epub',
      epubOf({ body: '<p>Hi</p><img src="https://example.com/a.png"/>' }),
    );
    assert.equal(result.note, PICTURES_LEFT_OUT);
  });

  test('notes are made from the engine’s warnings and the pages left out', () => {
    assert.deepEqual(bookNotes([], 0), []);
    assert.deepEqual(bookNotes(['cannot load font-face: x.ttf'], 0), [
      FONTS_REPLACED,
    ]);
    assert.deepEqual(bookNotes(["html: cannot load image src='a.png'"], 2), [
      PICTURES_LEFT_OUT,
      pagesLeftOut(2),
    ]);
    assert.equal(
      pagesLeftOut(1),
      '1 page couldn’t be read, so it was left out.',
    );
    assert.equal(
      pagesLeftOut(1200),
      '1,200 pages couldn’t be read, so they were left out.',
    );
  });
});

describe('copy-protected and locked books are refused', () => {
  test('an EPUB whose chapters are encrypted', async () => {
    const book = epubOf({
      extra: [
        {
          name: 'META-INF/encryption.xml',
          data: encryptionXml('http://www.w3.org/2001/04/xmlenc#aes128-cbc'),
          deflate: true,
        },
      ],
    });
    assert.equal(await refusal('Bought.epub', book), PROTECTED);
  });

  test('an EPUB with a protection scheme’s rights or licence file', async () => {
    for (const name of [
      'META-INF/rights.xml',
      'META-INF/sinf.xml',
      'META-INF/license.lcpl',
    ]) {
      const book = epubOf({ extra: [{ name, data: '<rights/>' }] });
      assert.equal(await refusal('Bought.epub', book), PROTECTED, name);
    }
  });

  test('an EPUB whose list of what is encrypted is itself encrypted', async () => {
    const book = epubOf({
      extra: [
        {
          name: 'META-INF/encryption.xml',
          data: 'scrambled',
          encrypted: true,
        },
      ],
    });
    assert.equal(await refusal('Bought.epub', book), PROTECTED);
  });

  test('an EPUB whose only scrambled files are fonts is made', async () => {
    for (const scheme of [
      'http://www.idpf.org/2008/embedding',
      'http://ns.adobe.com/pdf/enc#RC',
    ]) {
      const book = epubOf({
        extra: [
          {
            name: 'META-INF/encryption.xml',
            data: encryptionXml(scheme, 'OEBPS/font.otf'),
          },
        ],
      });
      const { result } = await make('Fonts.epub', book);
      assert.match((await opened(result.files[0]))[0].text, /quick brown/);
    }
  });

  test('what encryption.xml says is judged as a scheme would be', () => {
    assert.equal(protectsMoreThanFonts('<encryption/>'), false);
    assert.equal(
      protectsMoreThanFonts(
        encryptionXml('http://www.idpf.org/2008/embedding'),
      ),
      false,
    );
    assert.equal(
      protectsMoreThanFonts(
        encryptionXml('http://www.idpf.org/2008/embedding') +
          encryptionXml('http://www.w3.org/2001/04/xmlenc#aes256-cbc'),
      ),
      true,
    );
    // Encrypted, with no way of it named: taken as protected.
    assert.equal(
      protectsMoreThanFonts('<EncryptedData><CipherData/></EncryptedData>'),
      true,
    );
    // Quoted either way, with a prefix or none.
    assert.equal(
      protectsMoreThanFonts(
        "<EncryptedData><EncryptionMethod Algorithm='http://ns.adobe.com/pdf/enc#RC'/></EncryptedData>",
      ),
      false,
    );
  });

  test('a MOBI book that is encrypted, in either way', async () => {
    for (const encryption of [1, 2]) {
      const book = mobiOf('<p>Secret</p>', { encryption });
      assert.equal(await refusal('Bought.mobi', book), PROTECTED);
    }
  });

  test('a MOBI book compressed by Huffman coding, as a shop’s are', async () => {
    const book = mobiOf('<p>Words</p>', { compression: 17480 });
    assert.equal(await refusal('Bought.mobi', book), MOBI_UNREADABLE);
  });

  test('an XPS document wrapped by rights management', async () => {
    assert.equal(await refusal('Form.xps', compoundFile()), PROTECTED);
    assert.equal(await refusal('Form.oxps', compoundFile()), PROTECTED);
  });

  test('a comic book zip with a password', async () => {
    const comic = zipOf([
      { name: '01.png', data: await png(), encrypted: true },
    ]);
    assert.equal(await refusal('Locked.cbz', comic), ZIP_LOCKED);
  });

  test('a protected book is told by what it holds, not by its name', async () => {
    const book = epubOf({
      extra: [
        {
          name: 'META-INF/encryption.xml',
          data: encryptionXml('http://www.w3.org/2001/04/xmlenc#aes128-cbc'),
        },
      ],
    });
    // Called a comic, or a FictionBook, it is still a protected EPUB.
    assert.equal(await refusal('Bought.cbz', book), PROTECTED);
    assert.equal(await refusal('Bought.fb2', book), PROTECTED);
    const mobi = mobiOf('<p>Secret</p>', { encryption: 2 });
    assert.equal(await refusal('Bought.epub', mobi), PROTECTED);
  });
});

describe('damaged files and others are refused plainly', () => {
  test('an EPUB cut short, an empty file and plain noise', async () => {
    const whole = epubOf();
    for (const [name, bytes] of [
      ['Cut.epub', whole.subarray(0, Math.floor(whole.length / 2))],
      ['Empty.epub', Buffer.alloc(0)],
      ['Noise.epub', Buffer.from('PK\u0003\u0004 and then nothing a zip has')],
      ['Noise.cbz', Buffer.from('not a zip at all')],
      ['Cut.mobi', mobiOf('<p>Hi</p>').subarray(0, 60)],
      ['Noise.cbt', Buffer.alloc(2048, 7)],
    ] as const) {
      const message = await refusal(name, bytes);
      assert.equal(message, BOOK_UNREADABLE, name);
      assert.doesNotMatch(message, /\//, 'no path is said');
    }
  });

  test('a comic book zip with no pictures in it', async () => {
    const message = await refusal(
      'Empty.cbz',
      zipOf([{ name: 'notes.txt', data: 'no pictures' }]),
    );
    assert.equal(message, NO_PAGES);
  });

  test('a PDF given a book’s name is already a PDF', async () => {
    const { result } = await make('Novel.epub', epubOf());
    const pdf = await readFile(result.files[0]);
    assert.equal(await refusal('Really.epub', pdf), ALREADY_PDF);
  });

  test('a file bigger than the PDF tools read', async () => {
    const { input, dir } = await setup('Huge.epub', Buffer.alloc(0));
    // Sparse: nothing is written to the disk.
    await truncate(input, MAX_PDF_BYTES + 1);
    const job = checkJob({
      kind: 'from-book',
      input,
      format: 'epub',
      paper: 'a4',
    })!;
    await assert.rejects(
      runJob(job, {
        dir,
        secrets: {},
        signal: new AbortController().signal,
        progress: () => {},
      }),
      { message: BOOK_TOO_BIG },
    );
  });

  test('a file that isn’t there, or is a link', async () => {
    const { input, dir } = await setup('Novel.epub', epubOf());
    const job = (file: string) =>
      checkJob({
        kind: 'from-book',
        input: file,
        format: 'epub',
        paper: 'a4',
      })!;
    const context = {
      dir,
      secrets: {},
      signal: new AbortController().signal,
      progress: () => {},
    };
    await assert.rejects(runJob(job(`${input}.gone`), context), {
      message: BOOK_GONE,
    });
    const link = path.join(path.dirname(input), 'Link.epub');
    await symlink(input, link);
    await assert.rejects(runJob(job(link), context), { message: BOOK_GONE });
  });

  test('a job cancelled leaves nothing', async () => {
    const stop = new AbortController();
    stop.abort();
    const { input, dir } = await setup('Novel.epub', epubOf());
    const job = checkJob({
      kind: 'from-book',
      input,
      format: 'epub',
      paper: 'a4',
    })!;
    await assert.rejects(
      runJob(job, {
        dir,
        secrets: {},
        signal: stop.signal,
        progress: () => {},
      }),
      { message: CANCELLED },
    );
    assert.deepEqual(await readdir(dir), []);
  });
});
