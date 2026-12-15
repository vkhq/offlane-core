// SPDX-License-Identifier: GPL-3.0-or-later
// The files a page of HTML uses: found in tags, attributes and style
// sheets, however they are written, in one pass over hostile text; and
// copied into a job's folder only from beside the page.
import assert from 'node:assert/strict';
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
  type Link,
  MAX_LINKED_FILES,
  bringLinked,
  bringable,
  fits,
  decodeEntities,
  scanCss,
  scanHtml,
} from '../../../src/pdf/worker/linked';

let root = '';
let cases = 0;

before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'linked-')));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

const urls = (links: Link[]) => links.map((link) => `${link.kind} ${link.url}`);

describe('finding what a page uses', () => {
  test('pictures, styles and frames, by the tags that show them', () => {
    const { links, base } = scanHtml(`
      <IMG SRC="a.png" srcset="b.png 2x, c%20d.png 3x">
      <picture><source srcset="e.webp"><source src="f.mp4"></picture>
      <input type=image src=g.png>
      <svg><image href="h.svg"/><use xlink:href="sprite.svg#i"/></svg>
      <video poster='i.jpg' src="film.mp4"></video>
      <link rel="Stylesheet preload" href="s.css"><link rel=icon href=fav.ico>
      <iframe src="frame.html"></iframe><object data="o.pdf"></object>
      <table background="bg.gif"><tr><td style="background: url('td.png')">
      <a href="other.html">not shown</a>
      <script src="x.js">document.write('<img src="never.png">')</script>
      <!-- <img src="commented.png"> -->
      <style>@import "more.css"; p { background: url(p.png) }</style>
    `);
    assert.equal(base, null);
    assert.deepEqual(urls(links), [
      'picture a.png',
      'picture b.png',
      'picture c%20d.png',
      'picture e.webp',
      'picture g.png',
      'picture h.svg',
      'other sprite.svg#i',
      'picture i.jpg',
      'style s.css',
      'frame frame.html',
      'frame o.pdf',
      'picture bg.gif',
      'picture td.png',
      'style more.css',
      'picture p.png',
    ]);
  });

  test('references in attributes are read, and the first base is kept', () => {
    const { links, base } = scanHtml(
      '<base href="https://example.com/"><base href="/ignored/"><img src="a&amp;b.png?x=1&#38;y=2&#x26;z">',
    );
    assert.equal(base, 'https://example.com/');
    assert.deepEqual(urls(links), ['picture a&b.png?x=1&y=2&z']);
    assert.equal(
      decodeEntities('&lt;&gt;&quot;&apos;&nbsp;&bogus;&#0;'),
      '<>"\' &bogus;�',
    );
  });

  test('a style sheet’s imports, fonts and pictures', () => {
    const links = scanCss(`
      /* url(commented.png) */
      @import url("a.css") screen;
      @import 'b.css';
      @font-face { font-family: X; src: url(x.woff2) format("woff2"), URL( 'y.ttf' ) }
      body { background: url( "z.png" ) }
      .e { background: url() }
    `);
    assert.deepEqual(urls(links), [
      'style a.css',
      'style b.css',
      'font x.woff2',
      'font y.ttf',
      'picture z.png',
    ]);
  });

  test('broken markup is read to its end without going wrong', () => {
    for (const html of [
      '<img src="never closed',
      "<img src='a.png' alt='never closed",
      '<style>url(',
      '<script>never closed <img src="no.png">',
      '<!-- never closed <img src="no.png">',
      '< img src="no.png"><',
      '<img =src="a.png" ="x">',
      '</img src="no.png">',
    ]) {
      assert.doesNotThrow(() => scanHtml(html), html);
    }
    assert.deepEqual(urls(scanHtml('<img =src="a.png" src=b.png>').links), [
      'picture b.png',
    ]);
  });

  test('hostile text is read in one pass, not over and over', () => {
    // Each of these would take minutes if every open quote or comment sent
    // the reading back over the rest of the text.
    const pages = [
      '<img src="'.repeat(200_000),
      `<style>${'url("'.repeat(200_000)}</style>`,
      `<p style="${"url('".repeat(200_000)}">`,
      '<!--'.repeat(200_000),
      `<style>${'/*'.repeat(200_000)}</style>`,
      `<style>${'@font-face {'.repeat(100_000)}</style>`,
      '<script>'.repeat(200_000),
      '<a b="c" '.repeat(200_000),
    ];
    for (const page of pages) {
      // The best of a few tries, with room to spare: the whole suite runs
      // at once.
      let best = Infinity;
      for (let tries = 0; tries < 3; tries++) {
        const start = performance.now();
        scanHtml(page);
        best = Math.min(best, performance.now() - start);
      }
      assert.ok(best < 2_000, `${page.slice(0, 12)}… took ${best} ms`);
    }
  });

  test('a style sheet of font faces is read once, however many it opens', () => {
    // Megabytes of these, braces open or missing, would each send the
    // reading on to the end of the sheet again, and take hours.
    const sheets = [
      '@font-face'.repeat(1_000_000),
      '@font-face {'.repeat(1_000_000),
      `${'@font-face'.repeat(1_000_000)}{`,
    ];
    for (const sheet of sheets) {
      let best = Infinity;
      for (let tries = 0; tries < 3; tries++) {
        const start = performance.now();
        scanHtml(`<style>${sheet}</style>`);
        best = Math.min(best, performance.now() - start);
      }
      assert.ok(best < 2_000, `${sheet.slice(0, 12)}… took ${best} ms`);
    }
  });

  test('what a font face names is still told as a font', () => {
    const css =
      '@font-face { src: url(a.woff) } b { background: url(b.png) }' +
      '@font-face { src: url(c.woff) } @font-face { src: url(d.woff)';
    assert.deepEqual(urls(scanCss(css)), [
      'font a.woff',
      'picture b.png',
      'font c.woff',
      'font d.woff',
    ]);
  });
});

/** A page's folder, with what is beside it, one folder outside it, and an
 *  empty folder for the job. */
async function site(files: Record<string, string | Buffer>) {
  const at = path.join(root, `case-${cases++}`);
  const folder = path.join(at, 'site');
  const into = path.join(at, 'job');
  await mkdir(into, { recursive: true });
  for (const [name, data] of Object.entries(files)) {
    const file = path.join(at, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, data);
  }
  await mkdir(folder, { recursive: true });
  return { at, folder, into };
}

/** Every file under `folder`, by its path inside it. */
async function filesIn(folder: string): Promise<string[]> {
  const found = await readdir(folder, { recursive: true, withFileTypes: true });
  return found
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(folder, path.join(entry.parentPath, entry.name)),
    )
    .sort();
}

describe('copying what a page uses', () => {
  test('files beside the page come in their places; the web and elsewhere do not', async () => {
    const { at, folder, into } = await site({
      'site/index.html': '',
      'site/img/a.png': 'a',
      'site/img/b c.png': 'bc',
      'site/css/s.css':
        '@import "t.css"; body { background: url(../img/bg.png) }',
      'site/css/t.css': '@font-face { src: url(../fonts/f.woff) }',
      'site/img/bg.png': 'bg',
      'site/fonts/f.woff': 'font',
      'site/frame.html': '<img src="img/framed.png">',
      'site/img/framed.png': 'framed',
      'outside.png': 'secret',
      'site/unused.png': 'not named',
    });
    await symlink(path.join(at, 'outside.png'), path.join(folder, 'link.png'));
    const page = `
      <img src="img/a.png"><img src="img/b%20c.png"><img src="img/a.png#again">
      <link rel=stylesheet href="css/s.css"><iframe src="frame.html"></iframe>
      <img src="../outside.png"><img src="link.png"><img src="/etc/hosts">
      <img src="file:///etc/hosts"><img src="nowhere.png">
      <img src="https://example.com/x.png"><img src="//cdn.example.com/y.png">
      <link rel=stylesheet href="https://fonts.example.com/css">
      <img src="data:image/png;base64,AAAA"><img src="#top">
    `;
    const brought = await bringLinked(page, path.join(folder, 'index.html'), {
      root: folder,
      into,
      page: path.join(into, 'index.html'),
      room: 1_000_000,
      signal: new AbortController().signal,
    });
    assert.deepEqual(await filesIn(into), [
      'css/s.css',
      'css/t.css',
      'fonts/f.woff',
      'frame.html',
      'img/a.png',
      'img/b c.png',
      'img/bg.png',
      'img/framed.png',
    ]);
    assert.equal(await readFile(path.join(into, 'img/b c.png'), 'utf8'), 'bc');
    assert.deepEqual([...brought.remote].sort(), ['picture', 'style']);
    assert.deepEqual([...brought.missing], ['picture']);
    let bytes = 0;
    for (const file of await filesIn(into)) {
      bytes += (await readFile(path.join(into, file))).length;
    }
    assert.equal(brought.bytes, bytes);
  });

  test('only pictures, when only pictures are asked for', async () => {
    const { folder, into } = await site({
      'site/a.png': 'a',
      'site/s.css': 'body {}',
      'site/notes.txt': 'words',
    });
    const brought = await bringLinked(
      '<img src="a.png"><link rel=stylesheet href="s.css"><img src="notes.txt"><link rel=stylesheet href="https://x.example/s.css">',
      path.join(folder, 'notes.md'),
      {
        root: folder,
        into,
        page: path.join(into, 'notes.html'),
        only: new Set(['picture']),
        room: 1_000_000,
        signal: new AbortController().signal,
      },
    );
    assert.deepEqual(await filesIn(into), ['a.png']);
    // Not a picture, by its name: left out.
    assert.deepEqual([...brought.missing], ['picture']);
    assert.deepEqual([...brought.remote], []);
  });

  test('a frame brings only a page or a picture, never any other file', async () => {
    const { folder, into } = await site({
      'site/inner.html': '<p>Inner</p>',
      'site/chart.svg': '<svg/>',
      'site/diary.txt': 'private',
      'site/tax.pdf': '%PDF-1.7',
    });
    const brought = await bringLinked(
      '<iframe src="inner.html"></iframe><object data="chart.svg"></object><iframe src="diary.txt"></iframe><embed src="tax.pdf">',
      path.join(folder, 'index.html'),
      {
        root: folder,
        into,
        page: path.join(into, 'index.html'),
        room: 1_000,
        signal: new AbortController().signal,
      },
    );
    assert.deepEqual(await filesIn(into), ['chart.svg', 'inner.html']);
    assert.deepEqual([...brought.missing], ['frame']);
  });

  test('a file is brought only when its type fits what named it', async () => {
    for (const [kind, fine, wrong] of [
      [
        'picture',
        ['.png', '.jpg', '.svg', '.webp'],
        ['.txt', '.pdf', '.css', ''],
      ],
      ['style', ['.css'], ['.txt', '.png', '.html']],
      ['font', ['.woff2', '.woff', '.ttf', '.otf', '.ttc'], ['.txt', '.css']],
      ['other', ['.svg'], ['.png', '.txt']],
      ['frame', ['.html', '.htm', '.xhtml', '.png'], ['.txt', '.pdf', '.js']],
    ] as const) {
      for (const extension of fine)
        assert.ok(fits(kind, extension), kind + extension);
      for (const extension of wrong) {
        assert.equal(fits(kind, extension), false, kind + extension);
      }
    }
    const { folder, into } = await site({
      'site/notes.txt': 'private',
      'site/fake.css': 'not a sheet',
      'site/real.css': 'body {}',
      'site/f.woff2': 'font',
      'site/f.txt': 'not a font',
      'site/icons.svg': '<svg/>',
      'site/icons.txt': 'not a drawing',
      'site/both.svg': '<svg/>',
    });
    const brought = await bringLinked(
      [
        '<link rel=stylesheet href="notes.txt"><link rel=stylesheet href="real.css">',
        '<style>@font-face { src: url(f.woff2), url(f.txt) }</style>',
        '<svg><use href="icons.svg#a"/><use href="icons.txt#b"/></svg>',
        // Not fit for a sheet, then fit for a picture: brought as that.
        '<link rel=stylesheet href="both.svg"><img src="both.svg">',
        '<img src="fake.css">',
      ].join(''),
      path.join(folder, 'index.html'),
      {
        root: folder,
        into,
        page: path.join(into, 'index.html'),
        room: 1_000,
        signal: new AbortController().signal,
      },
    );
    assert.deepEqual(await filesIn(into), [
      'both.svg',
      'f.woff2',
      'icons.svg',
      'real.css',
    ]);
    assert.deepEqual([...brought.missing].sort(), [
      'font',
      'other',
      'picture',
      'style',
    ]);
  });

  test('a file named as a picture, then as a frame, is left out both times', async () => {
    const { folder, into } = await site({ 'site/diary.txt': 'private' });
    const brought = await bringLinked(
      '<img src="diary.txt"><iframe src="diary.txt"></iframe>',
      path.join(folder, 'index.html'),
      {
        root: folder,
        into,
        page: path.join(into, 'index.html'),
        room: 1_000,
        signal: new AbortController().signal,
      },
    );
    assert.deepEqual(await filesIn(into), []);
    assert.deepEqual([...brought.missing].sort(), ['frame', 'picture']);
  });

  test('a link with a fitting name is judged by the file it leads to', async () => {
    const { folder, into } = await site({
      'site/diary.txt': 'private',
      'site/photo.jpg': 'photo',
    });
    // Links that stay inside the page's folder, named as a picture and as
    // a page, to a file that is neither, and one to a real picture.
    await symlink('diary.txt', path.join(folder, 'pic.png'));
    await symlink('diary.txt', path.join(folder, 'part.html'));
    await symlink('photo.jpg', path.join(folder, 'logo.png'));
    const brought = await bringLinked(
      '<img src="pic.png"><iframe src="part.html"></iframe><img src="logo.png">',
      path.join(folder, 'index.html'),
      {
        root: folder,
        into,
        page: path.join(into, 'index.html'),
        room: 1_000,
        signal: new AbortController().signal,
      },
    );
    assert.deepEqual(await filesIn(into), ['logo.png']);
    assert.deepEqual([...brought.missing].sort(), ['frame', 'picture']);
  });

  test('nothing hidden, in a Library folder, or with another name is brought', async () => {
    const { at, folder, into } = await site({
      'site/.private/a.png': 'hidden folder',
      'site/.b.png': 'hidden file',
      'site/Library/Messages/c.png': 'an app’s data',
      'site/library/d.css': 'body {}',
      'site/LIBRARY.png': 'a picture named so',
      'site/shown/e.png': 'kept',
      'other/f.png': 'elsewhere',
      'site/.keys/g.png': 'hidden, reached by a link',
    });
    // A second name for a file outside the page's folder, and a plain
    // name that leads into a hidden folder.
    await link(path.join(at, 'other/f.png'), path.join(folder, 'f.png'));
    await symlink('.keys/g.png', path.join(folder, 'g.png'));
    const brought = await bringLinked(
      [
        '<img src=".private/a.png"><img src=".b.png">',
        '<img src="Library/Messages/c.png">',
        '<link rel=stylesheet href="library/d.css">',
        '<img src="LIBRARY.png"><img src="shown/e.png">',
        '<img src="f.png"><img src="g.png">',
      ].join(''),
      path.join(folder, 'index.html'),
      {
        root: folder,
        into,
        page: path.join(into, 'index.html'),
        room: 1_000,
        signal: new AbortController().signal,
      },
    );
    assert.deepEqual(await filesIn(into), ['LIBRARY.png', 'shown/e.png']);
    assert.deepEqual([...brought.missing].sort(), ['picture', 'style']);
  });

  test('which places a file may be brought from', () => {
    assert.ok(bringable(path.join('img', 'a.png')));
    assert.ok(bringable('Libraryish.png'));
    assert.ok(!bringable(path.join('.git', 'a.png')));
    assert.ok(!bringable(path.join('Library', 'a.png')));
    assert.ok(!bringable(path.join('a', 'library', 'b.png')));
    assert.ok(!bringable(''));
  });

  test('a base on the web sends every name there', async () => {
    const { folder, into } = await site({ 'site/a.png': 'a' });
    const brought = await bringLinked(
      '<base href="https://example.com/"><img src="a.png">',
      path.join(folder, 'index.html'),
      {
        root: folder,
        into,
        page: path.join(into, 'index.html'),
        room: 1_000_000,
        signal: new AbortController().signal,
      },
    );
    assert.deepEqual(await filesIn(into), []);
    assert.deepEqual([...brought.remote], ['picture']);
  });

  test('no more than there is room for, and never over the page', async () => {
    const { folder, into } = await site({
      'site/big.png': Buffer.alloc(5_000),
      'site/small.png': 'ab',
      'site/index.html': 'the page',
    });
    const page = path.join(into, 'index.html');
    await writeFile(page, 'the copy');
    const brought = await bringLinked(
      '<img src="big.png"><img src="small.png"><iframe src="index.html">',
      path.join(folder, 'index.html'),
      {
        root: folder,
        into,
        page,
        room: 100,
        signal: new AbortController().signal,
      },
    );
    assert.deepEqual(await filesIn(into), ['index.html', 'small.png']);
    assert.equal(await readFile(page, 'utf8'), 'the copy');
    assert.deepEqual([...brought.missing], ['picture']);
  });

  test('a folder, or something that only looks like a file, is left out', async () => {
    const { folder, into } = await site({ 'site/dir.png/inner': 'x' });
    const brought = await bringLinked(
      '<img src="dir.png"><img src=".">',
      path.join(folder, 'index.html'),
      {
        root: folder,
        into,
        page: path.join(into, 'index.html'),
        room: 1_000,
        signal: new AbortController().signal,
      },
    );
    assert.deepEqual(await filesIn(into), []);
    assert.deepEqual([...brought.missing], ['picture']);
  });

  test('a file already there by another name is not told as missing', async () => {
    const { folder, into } = await site({ 'site/a.png': 'a' });
    // As the Mac's disk has it when a page names `A.PNG` and `a.png`.
    await writeFile(path.join(into, 'a.png'), 'a');
    const brought = await bringLinked(
      '<img src="a.png">',
      path.join(folder, 'index.html'),
      {
        root: folder,
        into,
        page: path.join(into, 'index.html'),
        room: 1_000,
        signal: new AbortController().signal,
      },
    );
    assert.deepEqual([...brought.missing], []);
  });

  test('a page naming more files than any real one is looked through only so far', async () => {
    const { folder, into } = await site({ 'site/last.png': 'z' });
    const names = Array.from(
      { length: 4 * MAX_LINKED_FILES },
      (_, index) => `<img src="gone-${index}.png">`,
    );
    const brought = await bringLinked(
      `${names.join('')}<img src="last.png">`,
      path.join(folder, 'index.html'),
      {
        root: folder,
        into,
        page: path.join(into, 'index.html'),
        room: 1_000,
        signal: new AbortController().signal,
      },
    );
    assert.deepEqual(await filesIn(into), []);
    assert.deepEqual([...brought.missing], ['picture']);
  });

  test('cancelling stops it', async () => {
    const { folder, into } = await site({ 'site/a.png': 'a' });
    const stop = new AbortController();
    stop.abort();
    await assert.rejects(
      bringLinked('<img src="a.png">', path.join(folder, 'index.html'), {
        root: folder,
        into,
        page: path.join(into, 'index.html'),
        room: 1_000,
        signal: stop.signal,
      }),
      { message: 'Cancelled' },
    );
  });
});
