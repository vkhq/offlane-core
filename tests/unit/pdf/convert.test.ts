// SPDX-License-Identifier: GPL-3.0-or-later
// Markdown, HTML and books made into PDFs, as the Convert to PDF tool will
// ask: the page written with what it uses from beside it, printed by the
// real printer over a fake window that tries to load everything the page
// names, and books made by the engine. The jobs run in this process, as
// the worker would run them.
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  CANT_CONVERT,
  type ConvertDeps,
  PRINTED_TOO_BIG,
  convertToPdf,
  markdownToPdf,
} from '../../../src/pdf/convert';
import { CANCELLED, PdfError, checkFromJob } from '../../../src/pdf/messages';
import type { PdfJobRunner } from '../../../src/pdf/pool';
import {
  PagePrinter,
  type Paper,
  type PrintWindows,
} from '../../../src/pdf/print';
import { PROTECTED } from '../../../src/pdf/worker/bookLocks';
import { runJob } from '../../../src/pdf/worker/dispatch';
import { openPdf } from '../../../src/pdf/worker/engine';
import { scanHtml } from '../../../src/pdf/worker/linked';
import { PRINT_STYLE, markdownPage } from '../../../src/pdf/worker/markdown';
import {
  FILES_NOT_FOUND,
  NOT_TEXT,
  PAGE_GONE,
  PAGE_TOO_BIG,
  PICTURES_NOT_FOUND,
  WEB_PARTS,
  WEB_PICTURES,
} from '../../../src/pdf/worker/toPage';
import { CONVERT_EXTENSIONS, convertKindOf } from '../../../shared/pdf/convert';
import { checkJob } from '../../../shared/pdf/jobs';
import { MAX_SAVE_BYTES } from '../../../shared/pdf/desk';
import { encryptionXml, epubOf } from './books';

let root = '';
let cases = 0;

before(async () => {
  // The temporary folder is reached through a link on a Mac.
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'convert-')));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Files saved beside each other, and an empty folder for the job. */
async function setup(files: Record<string, string | Buffer>) {
  const at = path.join(root, `case-${cases++}`);
  const dir = path.join(at, 'job');
  await mkdir(dir, { recursive: true });
  for (const [name, data] of Object.entries(files)) {
    const file = path.join(at, 'files', name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, data);
  }
  return { files: path.join(at, 'files'), dir };
}

/** Jobs run here, checked as the pool and the worker check them. */
const jobsHere: PdfJobRunner = {
  run: async (raw, { dir, signal, onProgress }) => {
    const job = checkJob(raw);
    assert.ok(job);
    const result = await runJob(job, {
      dir,
      secrets: {},
      signal,
      progress: (percent) => onProgress?.(percent),
    });
    // What main takes from a worker.
    const checked = checkFromJob(
      { type: 'done', id: 'j', result },
      'j',
      dir,
      [],
      job,
    );
    if (checked?.type !== 'done') throw new PdfError('Confused');
    return checked.result;
  },
};

/** What a fake window loaded: the page, each name in it with whether the
 *  printer let it load, and every file in the page's folder then. */
type Printed = {
  page: string;
  html: string;
  tried: Map<string, boolean>;
  present: string[];
};

/** The real printer over fake windows, each reading its page and trying
 *  to load every file the page names, as a browser would. */
function printer(answer?: Uint8Array) {
  const printed: Printed[] = [];
  const windows: PrintWindows = (guard) => {
    let file = '';
    return {
      load: async (page) => {
        file = page;
        const html = await readFile(page, 'utf8');
        const tried = new Map<string, boolean>();
        const { links, base } = scanHtml(html);
        const from = base
          ? new URL(base, pathToFileURL(page))
          : pathToFileURL(page);
        for (const link of links) {
          let url: string;
          try {
            url = new URL(link.url, from).href;
          } catch {
            continue;
          }
          tried.set(link.url, guard.allows({ kind: 'load', url }));
        }
        const folder = path.dirname(page);
        const present = (
          await readdir(folder, { recursive: true, withFileTypes: true })
        )
          .filter((entry) => entry.isFile())
          .map((entry) =>
            path.relative(folder, path.join(entry.parentPath, entry.name)),
          )
          .sort();
        printed.push({ page, html, tried, present });
      },
      print: async (paper: Paper) =>
        answer ?? new TextEncoder().encode(`%PDF-1.7 ${paper} ${file}`),
      close: () => {},
    };
  };
  return {
    printed,
    printer: new PagePrinter({ windows, paper: async () => 'A4' }),
  };
}

function deps(
  answer?: Uint8Array,
  paper: Paper = 'A4',
): ConvertDeps & { printed: Printed[] } {
  const made = printer(answer);
  return {
    jobs: () => jobsHere,
    printer: () => made.printer,
    paper: async () => paper,
    printed: made.printed,
  };
}

const options = (dir: string, signal = new AbortController().signal) => ({
  dir,
  signal,
});

describe('what can be made into a PDF', () => {
  test('is told by the extension', () => {
    assert.deepEqual(CONVERT_EXTENSIONS, [
      'md',
      'markdown',
      'html',
      'htm',
      'epub',
      'mobi',
      'fb2',
      'cbz',
      'cbt',
    ]);
    assert.deepEqual(convertKindOf('Notes.MD'), { kind: 'markdown' });
    assert.deepEqual(convertKindOf('/a/b/page.htm'), { kind: 'html' });
    assert.deepEqual(convertKindOf('Novel.Epub'), {
      kind: 'book',
      format: 'epub',
    });
    for (const name of ['a.pdf', 'a', 'md', 'a.md/b', 'a.toString', 'a.']) {
      assert.equal(convertKindOf(name), null, name);
    }
  });

  test('XPS documents are not offered: the engine can’t open them', async () => {
    for (const name of ['Form.xps', 'Form.oxps', 'FORM.XPS']) {
      assert.equal(convertKindOf(name), null, name);
    }
    assert.equal(
      checkJob({
        kind: 'from-book',
        input: '/Form.xps',
        format: 'xps',
        paper: 'a4',
      }),
      null,
    );
    const { files, dir } = await setup({ 'Form.xps': 'PK', 'Form.oxps': 'PK' });
    for (const name of ['Form.xps', 'Form.oxps']) {
      let ran = false;
      const made = deps();
      const watched: ConvertDeps = {
        ...made,
        jobs: () => {
          ran = true;
          return made.jobs();
        },
      };
      await assert.rejects(
        convertToPdf(path.join(files, name), options(dir), watched),
        { message: CANT_CONVERT },
        name,
      );
      assert.equal(ran, false, name);
    }
  });

  test('anything else, or a path that isn’t plain, is refused', async () => {
    const { files, dir } = await setup({ 'a.txt': 'words', 'a.md': '# A' });
    for (const input of [
      path.join(files, 'a.txt'),
      'a.md',
      `${files}/../files/a.md`,
    ]) {
      await assert.rejects(
        convertToPdf(input, options(dir), deps()),
        (error: unknown) =>
          error instanceof PdfError && error.message === CANT_CONVERT,
        input,
      );
    }
  });
});

describe('Markdown', () => {
  test('is a page in Offlane’s print style, titled by its first heading', () => {
    const page = markdownPage(
      [
        'Intro <b>bold</b>',
        '',
        '# Lease & Terms',
        '',
        '| Col | Right |',
        '| --- | ----: |',
        '| a   | 1     |',
        '',
        '```js',
        'const x = "<y>";',
        '```',
        '',
        'See https://example.com and `code`.',
      ].join('\n'),
      'Fallback',
    );
    assert.match(page, /^<!doctype html>/);
    assert.match(page, /<title>Lease &amp; Terms<\/title>/);
    assert.match(page, /<table>/);
    assert.match(page, /<th style="text-align:right">Right<\/th>/);
    assert.match(
      page,
      /<pre><code class="language-js">const x = &quot;&lt;y&gt;&quot;;/,
    );
    assert.match(page, /<b>bold<\/b>/);
    assert.match(page, /<a href="https:\/\/example.com">/);
    assert.match(page, /script-src 'none'/);
    // System fonts, code in a fixed-width one, tables with lines.
    assert.match(PRINT_STYLE, /-apple-system/);
    assert.match(PRINT_STYLE, /ui-monospace/);
    assert.match(PRINT_STYLE, /th, td \{[^}]*border: 1px solid/);
    assert.match(markdownPage('no heading', 'My Notes'), /<title>My Notes</);
  });

  test('prints with its pictures from beside it, and says what was left out', async () => {
    const { files, dir } = await setup({
      'Notes.md': [
        '# Notes',
        '![here](img/here.png)',
        '![web](https://example.com/a.png)',
        '![gone](img/gone.png)',
        '![up](../secret.png)',
        '<img src="raw.png">',
        '<link rel="stylesheet" href="s.css">',
      ].join('\n\n'),
      'img/here.png': 'png',
      'raw.png': 'png',
      's.css': 'body { color: red }',
    });
    await writeFile(path.join(files, '..', 'secret.png'), 'secret');
    const made = deps();
    const told: number[] = [];
    const result = await markdownToPdf(
      path.join(files, 'Notes.md'),
      { ...options(dir), onProgress: (percent) => told.push(percent) },
      made,
    );
    assert.equal(result.file, path.join(dir, 'Notes.pdf'));
    assert.match(await readFile(result.file, 'utf8'), /^%PDF-1\.7 A4/);
    assert.deepEqual(result.notes, [WEB_PICTURES, PICTURES_NOT_FOUND]);
    const [printed] = made.printed;
    assert.match(printed.html, /<title>Notes<\/title>/);
    assert.deepEqual(printed.present, [
      'Notes.html',
      'img/here.png',
      'raw.png',
    ]);
    // Pictures beside it load; nothing else does.
    assert.deepEqual(Object.fromEntries(printed.tried), {
      'img/here.png': true,
      'https://example.com/a.png': false,
      'img/gone.png': false,
      '../secret.png': false,
      'raw.png': true,
      's.css': false,
    });
    // Only the PDF is left in the job's folder.
    assert.deepEqual(await readdir(dir), ['Notes.pdf']);
    assert.equal(told.at(-1), 100);
  });

  test('prints on the paper chosen, or else the Mac’s', async () => {
    const { files, dir } = await setup({ 'A.md': '# A', 'B.html': '<p>B' });
    const mac = await markdownToPdf(path.join(files, 'A.md'), options(dir), {
      ...deps(),
      paper: async () => 'Letter',
    });
    // The printer asks the Mac itself; its fake here says A4.
    assert.match(await readFile(mac.file, 'utf8'), /^%PDF-1\.7 A4/);
    const chosen = await convertToPdf(
      path.join(files, 'B.html'),
      { ...options(dir), paper: 'Letter' },
      deps(),
    );
    assert.match(await readFile(chosen.file, 'utf8'), /^%PDF-1\.7 Letter/);
  });

  test('in any encoding text is written in', async () => {
    const { files, dir } = await setup({
      'Café.markdown': Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from('# Café\n\nZoë', 'utf16le'),
      ]),
    });
    const made = deps();
    const result = await convertToPdf(
      path.join(files, 'Café.markdown'),
      options(dir),
      made,
    );
    assert.equal(path.basename(result.file), 'Café.pdf');
    assert.match(made.printed[0].html, /<p>Zoë<\/p>/);
    assert.deepEqual(result.notes, []);
  });

  test('a file that isn’t text, isn’t there, or is too big is refused', async () => {
    const { files, dir } = await setup({
      'Binary.md': Buffer.from([0x00, 0x01, 0x02, 0xff, 0x00]),
      'Huge.md': '',
    });
    await truncate(path.join(files, 'Huge.md'), MAX_SAVE_BYTES + 1);
    for (const [name, message] of [
      ['Binary.md', NOT_TEXT],
      ['Gone.md', PAGE_GONE],
      ['Huge.md', PAGE_TOO_BIG],
    ]) {
      await assert.rejects(
        convertToPdf(path.join(files, name), options(dir), deps()),
        { message },
        name,
      );
    }
    // Nothing is left behind.
    assert.deepEqual(await readdir(dir), []);
  });
});

describe('HTML', () => {
  test('prints as it is, with the files it uses from beside it', async () => {
    const page = [
      '<html><head><title>Site</title>',
      '<link rel="stylesheet" href="css/site.css">',
      '<link rel="stylesheet" href="https://fonts.example.com/css">',
      '<script src="app.js"></script>',
      '</head><body>',
      '<img src="img/logo.png"><img src="https://example.com/ad.png">',
      '<img src="missing.png"><iframe src="inner.html"></iframe>',
      '</body></html>',
    ].join('\n');
    const { files, dir } = await setup({
      'index.html': page,
      'css/site.css': 'body { background: url(../img/bg.png) }',
      'img/logo.png': 'logo',
      'img/bg.png': 'bg',
      'inner.html': '<img src="img/inner.png">',
      'img/inner.png': 'inner',
      'app.js': 'alert(1)',
    });
    const made = deps(undefined, 'Letter');
    const result = await convertToPdf(
      path.join(files, 'index.html'),
      options(dir),
      made,
    );
    assert.equal(result.file, path.join(dir, 'index.pdf'));
    assert.deepEqual(result.notes, [WEB_PICTURES, WEB_PARTS, FILES_NOT_FOUND]);
    const [printed] = made.printed;
    // The page itself, byte for byte, under its own name.
    assert.equal(printed.html, page);
    assert.equal(path.basename(printed.page), 'index.html');
    assert.deepEqual(Object.fromEntries(printed.tried), {
      'css/site.css': true,
      'https://fonts.example.com/css': false,
      'img/logo.png': true,
      'https://example.com/ad.png': false,
      'missing.png': false,
      'inner.html': true,
    });
    // What the style sheet and the frame use came too, and nothing else.
    assert.deepEqual(printed.present, [
      'css/site.css',
      'img/bg.png',
      'img/inner.png',
      'img/logo.png',
      'index.html',
      'inner.html',
    ]);
    // The script was never looked for: it would never run.
    assert.equal(printed.tried.has('app.js'), false);
    assert.deepEqual(await readdir(dir), ['index.pdf']);
  });

  test('a file of the wrong type is left out, however the page names it', async () => {
    const { files, dir } = await setup({
      'index.html': '<img src="diary.txt"><iframe src="diary.txt"></iframe>',
      'diary.txt': 'private',
    });
    const made = deps();
    const result = await convertToPdf(
      path.join(files, 'index.html'),
      options(dir),
      made,
    );
    assert.deepEqual(result.notes, [FILES_NOT_FOUND]);
    const [printed] = made.printed;
    assert.deepEqual(printed.present, ['index.html']);
    assert.equal(printed.tried.get('diary.txt'), false);
  });

  test('a page with nothing left out says nothing', async () => {
    const { files, dir } = await setup({
      'plain.htm': '<p>Just words</p>',
    });
    const result = await convertToPdf(
      path.join(files, 'plain.htm'),
      options(dir),
      deps(),
    );
    assert.deepEqual(result.notes, []);
    assert.equal(path.basename(result.file), 'plain.pdf');
  });

  test('a printed PDF bigger than the PDF tools save is refused, and nothing is kept', async () => {
    const { files, dir } = await setup({ 'big.html': '<p>Big</p>' });
    const huge = new Uint8Array(MAX_SAVE_BYTES + 1);
    huge.set(new TextEncoder().encode('%PDF-1.7'));
    await assert.rejects(
      convertToPdf(path.join(files, 'big.html'), options(dir), deps(huge)),
      { message: PRINTED_TOO_BIG },
    );
    assert.deepEqual(await readdir(dir), []);
  });

  test('outside the app, where there is no printer, nothing is written', async () => {
    const { files, dir } = await setup({ 'a.html': '<p>A</p>' });
    let ran = false;
    const noPrinter: ConvertDeps = {
      jobs: () => ({
        run: async () => {
          ran = true;
          return { files: [] };
        },
      }),
      printer: () => {
        throw new PdfError('Making a PDF of a document only works in the app.');
      },
      paper: async () => 'A4',
    };
    await assert.rejects(
      convertToPdf(path.join(files, 'a.html'), options(dir), noPrinter),
      PdfError,
    );
    assert.equal(ran, false);
    assert.deepEqual(await readdir(dir), []);
  });

  test('a job cancelled leaves nothing', async () => {
    const { files, dir } = await setup({ 'a.html': '<p>A</p>' });
    const stop = new AbortController();
    stop.abort();
    await assert.rejects(
      convertToPdf(
        path.join(files, 'a.html'),
        options(dir, stop.signal),
        deps(),
      ),
      { message: CANCELLED },
    );
    assert.deepEqual(await readdir(dir), []);
  });
});

describe('books', () => {
  test('are made by the engine on the Mac’s paper', async () => {
    const { files, dir } = await setup({ 'Novel.epub': epubOf() });
    const result = await convertToPdf(
      path.join(files, 'Novel.epub'),
      options(dir),
      deps(undefined, 'Letter'),
    );
    assert.equal(result.file, path.join(dir, 'Novel.pdf'));
    assert.deepEqual(result.notes, []);
    const document = await openPdf(await readFile(result.file));
    try {
      const [x0, y0, x1, y1] = document.loadPage(0).getBounds();
      assert.ok(Math.abs(x1 - x0 - 612) < 0.5 && Math.abs(y1 - y0 - 792) < 0.5);
    } finally {
      document.destroy();
    }
  });

  test('are laid out on the paper chosen, whatever the Mac’s', async () => {
    const { files, dir } = await setup({ 'Novel.epub': epubOf() });
    const result = await convertToPdf(
      path.join(files, 'Novel.epub'),
      { ...options(dir), paper: 'A4' },
      deps(undefined, 'Letter'),
    );
    const document = await openPdf(await readFile(result.file));
    try {
      const [x0, y0, x1, y1] = document.loadPage(0).getBounds();
      assert.ok(Math.abs(x1 - x0 - 595) < 1 && Math.abs(y1 - y0 - 842) < 1);
    } finally {
      document.destroy();
    }
  });

  test('a copy-protected one is refused plainly', async () => {
    const { files, dir } = await setup({
      'Bought.epub': epubOf({
        extra: [
          {
            name: 'META-INF/encryption.xml',
            data: encryptionXml('http://www.w3.org/2001/04/xmlenc#aes128-cbc'),
          },
        ],
      }),
    });
    await assert.rejects(
      convertToPdf(path.join(files, 'Bought.epub'), options(dir), deps()),
      { message: PROTECTED },
    );
  });
});

describe('what a page job may hand back', () => {
  const dir = '/tmp/job';
  const page = { kind: 'page-from-html', input: '/a.html' } as const;
  const done = (files: string[]) => ({
    type: 'done',
    id: 'j',
    result: { files },
  });

  test('one page, in its folder', () => {
    assert.ok(checkFromJob(done([`${dir}/a.html`]), 'j', dir, [], page));
    assert.ok(checkFromJob(done([`${dir}/a.HTM`]), 'j', dir, [], page));
    for (const files of [
      [],
      [`${dir}/a.html`, `${dir}/b.html`],
      [`${dir}/a.pdf`],
      [`${dir}/a.js`],
      [`${dir}/sub/a.html`],
    ]) {
      assert.equal(
        checkFromJob(done(files), 'j', dir, [], page),
        null,
        files.join(),
      );
    }
  });

  test('and no other job may hand back a page', () => {
    const book = {
      kind: 'from-book',
      input: '/a.epub',
      format: 'epub',
      paper: 'a4',
    } as const;
    assert.equal(
      checkFromJob(done([`${dir}/a.html`]), 'j', dir, [], book),
      null,
    );
    assert.equal(checkFromJob(done([`${dir}/a.html`]), 'j', dir), null);
    assert.ok(checkFromJob(done([`${dir}/a.pdf`]), 'j', dir, [], book));
  });
});
