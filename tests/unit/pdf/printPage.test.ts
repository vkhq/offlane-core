// SPDX-License-Identifier: GPL-3.0-or-later
// Printing a page of HTML to PDF (src/pdf/print.ts), over fake windows that
// play a hostile page: whatever it tries to fetch or do is put to the
// guard, which lets through only files inside the job's folder. A print
// can be cancelled or run out of time, prints go one at a time, and the
// window is closed however a print ends.
import assert from 'node:assert/strict';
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
import { pathToFileURL } from 'node:url';
import { after, describe, test } from 'node:test';

import { setAppProcesses } from '../../../src/appProcesses';
import { CANCELLED, PdfError } from '../../../src/pdf/messages';
import {
  type PageAttempt,
  PagePrinter,
  type Paper,
  PRINT_FAILED,
  PRINT_REFUSED,
  PRINT_TOO_LONG,
  type PrintGuard,
  type PrintWindows,
  mayLoad,
  pagePrinter,
  paperFor,
  setPagePrinter,
} from '../../../src/pdf/print';

// The temporary folder is reached through a link on macOS.
const root = mkdtempSync(path.join(realpathSync(tmpdir()), 'print-test-'));
after(() => rmSync(root, { recursive: true, force: true }));

let folders = 0;

/** A job's folder with a page and a picture in it, and, outside it, a
 *  secret and a link to it from inside. */
function jobFolder() {
  const folder = path.join(root, `job-${++folders}`);
  mkdirSync(folder);
  const outside = path.join(root, `outside-${folders}`);
  mkdirSync(outside);
  const page = path.join(folder, 'page.html');
  writeFileSync(page, '<p>Hello</p>');
  writeFileSync(path.join(folder, 'picture.png'), 'png');
  writeFileSync(path.join(folder, 'other.html'), '<p>Other</p>');
  const secret = path.join(outside, 'secret.txt');
  writeFileSync(secret, 'secret');
  symlinkSync(secret, path.join(folder, 'link.png'));
  symlinkSync(outside, path.join(folder, 'away'));
  return { folder, page, secret };
}

const url = (file: string) => pathToFileURL(file).href;

/** How a fake page behaves. */
type Play = {
  /** What it tries as it loads. */
  attempts?: (folder: string) => PageAttempt[];
  /** Where it stops answering. */
  hang?: 'load' | 'print';
  /** Why its load fails. */
  failLoad?: Error;
  /** What its print gives in place of a PDF. */
  answer?: Uint8Array;
};

type FakeWindow = {
  guard: PrintGuard;
  file: string | null;
  paper: Paper | null;
  closed: boolean;
  /** Each attempt and whether the guard allowed it. */
  tried: { attempt: PageAttempt; allowed: boolean }[];
};

/** Fake print windows, each playing `play` with `folder`'s files. */
function fakeWindows(play: Play = {}, folder = '') {
  const opened: FakeWindow[] = [];
  let open = 0;
  let mostOpen = 0;
  const windows: PrintWindows = (guard) => {
    const window: FakeWindow = {
      guard,
      file: null,
      paper: null,
      closed: false,
      tried: [],
    };
    opened.push(window);
    open += 1;
    mostOpen = Math.max(mostOpen, open);
    // A window closed under a load or print ends it, as Electron's does.
    let abandon: (error: Error) => void = () => {};
    const pending = () =>
      new Promise<never>((_resolve, reject) => (abandon = reject));
    return {
      load: async (file) => {
        window.file = file;
        for (const attempt of play.attempts?.(folder) ?? []) {
          window.tried.push({ attempt, allowed: guard.allows(attempt) });
        }
        if (play.failLoad) throw play.failLoad;
        if (play.hang === 'load') await pending();
      },
      print: async (paper) => {
        window.paper = paper;
        if (play.hang === 'print') await pending();
        return play.answer ?? new TextEncoder().encode(`%PDF-1.7 ${paper}`);
      },
      close: () => {
        if (window.closed) return;
        window.closed = true;
        open -= 1;
        abandon(new Error(`net::ERR_ABORTED loading ${window.file}`));
      },
    };
  };
  return {
    windows,
    opened,
    get open() {
      return open;
    },
    get mostOpen() {
      return mostOpen;
    },
  };
}

/** A fake clock whose timers run only when told. */
function fakeClock() {
  const timers = new Map<number, () => void>();
  let next = 0;
  return {
    setTimer: (run: () => void) => {
      timers.set(++next, run);
      return next;
    },
    clearTimer: (timer: unknown) => void timers.delete(timer as number),
    runAll: () => {
      for (const [id, run] of Array.from(timers)) {
        timers.delete(id);
        run();
      }
    },
    get count() {
      return timers.size;
    },
  };
}

const letter = async (): Promise<Paper> => 'Letter';

/** Waits until `check` holds, as a fake page's steps settle: a few
 *  seconds at most, as the whole suite runs at once. */
async function until(check: () => boolean) {
  const end = Date.now() + 10_000;
  while (!check() && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.ok(check(), 'never happened');
}

const failsWith = (message: string) => (error: unknown) =>
  error instanceof PdfError && error.message === message;

describe('printing a page', () => {
  test('prints the page on the Mac’s paper, then closes its window', async () => {
    const { folder, page } = jobFolder();
    const fake = fakeWindows();
    const clock = fakeClock();
    const printer = new PagePrinter({
      windows: fake.windows,
      paper: letter,
      ...clock,
    });
    const pdf = await printer.print({
      folder,
      file: page,
      signal: new AbortController().signal,
    });
    assert.equal(pdf.toString(), '%PDF-1.7 Letter');
    assert.equal(fake.opened.length, 1);
    assert.equal(fake.opened[0].file, page);
    assert.equal(fake.opened[0].paper, 'Letter');
    assert.equal(fake.opened[0].closed, true);
    // Its time limit went with it.
    assert.equal(clock.count, 0);
  });

  test('prints on A4 when the paper can’t be found', async () => {
    const { folder, page } = jobFolder();
    const fake = fakeWindows();
    const printer = new PagePrinter({
      windows: fake.windows,
      paper: () => Promise.reject(new Error('no defaults')),
    });
    const pdf = await printer.print({
      folder,
      file: page,
      signal: new AbortController().signal,
    });
    assert.equal(pdf.toString(), '%PDF-1.7 A4');
  });

  test('prints on the paper chosen in place of the Mac’s, and only on one it knows', async () => {
    const { folder, page } = jobFolder();
    const fake = fakeWindows();
    let asked = 0;
    const printer = new PagePrinter({
      windows: fake.windows,
      paper: async () => {
        asked += 1;
        return 'Letter';
      },
    });
    const signal = new AbortController().signal;
    const chosen = await printer.print({
      folder,
      file: page,
      signal,
      paper: 'A4',
    });
    assert.equal(chosen.toString(), '%PDF-1.7 A4');
    assert.equal(asked, 0);
    // A paper it doesn't know, however it came, is the Mac's.
    const unknown = await printer.print({
      folder,
      file: page,
      signal,
      paper: 'Tabloid' as Paper,
    });
    assert.equal(unknown.toString(), '%PDF-1.7 Letter');
    assert.equal(asked, 1);
  });

  test('a page that loads from the network gets only its own folder’s files', async () => {
    const { folder, page, secret } = jobFolder();
    const fake = fakeWindows(
      {
        attempts: (dir) =>
          [
            'https://example.com/tracker.png',
            'http://example.com/font.woff2',
            'wss://example.com/socket',
            'ftp://example.com/file',
            'file://server/share/picture.png',
            'file://localhost' + path.join(dir, 'picture.png'),
            url(secret),
            url(path.join(dir, 'link.png')),
            url(path.join(dir, 'away', 'secret.txt')),
            url(dir) +
              '/../' +
              path.basename(path.dirname(secret)) +
              '/secret.txt',
            url(dir),
            url(path.join(dir, 'missing.png')),
            'file:///etc/passwd',
            'blob:https://example.com/1234',
            'javascript:alert(1)',
            'about:blank',
            'not a url',
            url(path.join(dir, 'picture.png')),
            url(path.join(dir, 'picture.png')) + '?v=2#top',
            'data:image/png;base64,iVBORw0KGgo=',
          ].map((address): PageAttempt => ({ kind: 'load', url: address })),
      },
      folder,
    );
    const printer = new PagePrinter({ windows: fake.windows, paper: letter });
    await printer.print({
      folder,
      file: page,
      signal: new AbortController().signal,
    });
    const allowed = fake.opened[0].tried
      .filter((one) => one.allowed)
      .map((one) => (one.attempt as { url: string }).url);
    assert.deepEqual(allowed, [
      // The same as no host at all.
      'file://localhost' + path.join(folder, 'picture.png'),
      url(path.join(folder, 'picture.png')),
      url(path.join(folder, 'picture.png')) + '?v=2#top',
      'data:image/png;base64,iVBORw0KGgo=',
    ]);
    assert.equal(fake.opened[0].closed, true);
  });

  test('a page that tries to go elsewhere stays, and is printed as it is', async () => {
    const { folder, page } = jobFolder();
    const fake = fakeWindows(
      {
        attempts: (dir) => [
          { kind: 'navigate', url: 'https://example.com/' },
          // Even to a page beside it: what was asked for is what is printed.
          { kind: 'navigate', url: url(path.join(dir, 'other.html')) },
          { kind: 'window', url: 'https://example.com/popup' },
          { kind: 'window', url: url(path.join(dir, 'other.html')) },
          { kind: 'download', url: url(path.join(dir, 'picture.png')) },
          { kind: 'permission', name: 'geolocation' },
          { kind: 'permission', name: 'media' },
        ],
      },
      folder,
    );
    const printer = new PagePrinter({ windows: fake.windows, paper: letter });
    const pdf = await printer.print({
      folder,
      file: page,
      signal: new AbortController().signal,
    });
    assert.equal(pdf.toString(), '%PDF-1.7 Letter');
    assert.equal(fake.opened[0].tried.length, 7);
    assert.ok(fake.opened[0].tried.every((one) => !one.allowed));
    assert.equal(fake.opened[0].closed, true);
  });

  test('cancelling stops the print, closes its window and lets the next go', async () => {
    const one = jobFolder();
    const two = jobFolder();
    const fake = fakeWindows({ hang: 'load' });
    const printer = new PagePrinter({ windows: fake.windows, paper: letter });
    const cancel = new AbortController();
    const first = printer.print({
      folder: one.folder,
      file: one.page,
      signal: cancel.signal,
    });
    const second = printer.print({
      folder: two.folder,
      file: two.page,
      signal: new AbortController().signal,
    });
    await until(() => fake.opened.length === 1);
    assert.equal(printer.queued, 1);
    cancel.abort();
    await assert.rejects(first, failsWith(CANCELLED));
    assert.equal(fake.opened[0].closed, true);
    // The next was started, and hangs as this page does; it too is closed
    // when the printer stops.
    await until(() => fake.opened.length === 2);
    assert.equal(fake.opened[1].file, two.page);
    printer.stop();
    await assert.rejects(second, failsWith(CANCELLED));
    assert.equal(fake.opened[1].closed, true);
    assert.equal(fake.open, 0);
  });

  test('a print cancelled while it waits its turn never opens a window', async () => {
    const one = jobFolder();
    const two = jobFolder();
    const fake = fakeWindows({ hang: 'print' });
    const printer = new PagePrinter({ windows: fake.windows, paper: letter });
    const first = printer.print({
      folder: one.folder,
      file: one.page,
      signal: new AbortController().signal,
    });
    const cancel = new AbortController();
    const second = printer.print({
      folder: two.folder,
      file: two.page,
      signal: cancel.signal,
    });
    cancel.abort();
    await assert.rejects(second, failsWith(CANCELLED));
    assert.equal(printer.queued, 0);
    await until(() => fake.opened[0]?.paper === 'Letter');
    printer.stop();
    await assert.rejects(first, failsWith(CANCELLED));
    assert.equal(fake.opened.length, 1);
    assert.equal(fake.opened[0].closed, true);
  });

  test('a print already cancelled never starts', async () => {
    const { folder, page } = jobFolder();
    const fake = fakeWindows();
    const printer = new PagePrinter({ windows: fake.windows, paper: letter });
    await assert.rejects(
      printer.print({ folder, file: page, signal: AbortSignal.abort() }),
      failsWith(CANCELLED),
    );
    assert.equal(fake.opened.length, 0);
  });

  for (const hang of ['load', 'print'] as const) {
    test(`a page that hangs as it ${hang}s runs out of time, and its window is closed`, async () => {
      const { folder, page } = jobFolder();
      const play: Play = { hang };
      const fake = fakeWindows(play);
      const clock = fakeClock();
      const printer = new PagePrinter({
        windows: fake.windows,
        paper: letter,
        ...clock,
      });
      const printing = printer.print({
        folder,
        file: page,
        signal: new AbortController().signal,
      });
      await until(() =>
        hang === 'load'
          ? fake.opened.length === 1
          : fake.opened[0]?.paper !== null && fake.opened.length === 1,
      );
      clock.runAll();
      await assert.rejects(printing, failsWith(PRINT_TOO_LONG));
      assert.equal(fake.opened[0].closed, true);
      // The same printer goes on: the next page prints.
      delete play.hang;
      const again = jobFolder();
      const pdf = await printer.print({
        folder: again.folder,
        file: again.page,
        signal: new AbortController().signal,
      });
      assert.equal(pdf.toString(), '%PDF-1.7 Letter');
      assert.equal(fake.opened.length, 2);
      assert.equal(fake.open, 0);
    });
  }

  test('a page that ran out of time with its paper still coming opens no window', async () => {
    const { folder, page } = jobFolder();
    const fake = fakeWindows();
    const clock = fakeClock();
    let givePaper: (paper: Paper) => void = () => {};
    const printer = new PagePrinter({
      windows: fake.windows,
      paper: () => new Promise((resolve) => (givePaper = resolve)),
      ...clock,
    });
    const printing = printer.print({
      folder,
      file: page,
      signal: new AbortController().signal,
    });
    await until(() => clock.count === 1);
    clock.runAll();
    await assert.rejects(printing, failsWith(PRINT_TOO_LONG));
    givePaper('A4');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fake.opened.length, 0);
  });

  test('pages are printed one at a time', async () => {
    const jobs = [jobFolder(), jobFolder(), jobFolder()];
    const fake = fakeWindows();
    const printer = new PagePrinter({ windows: fake.windows, paper: letter });
    const pdfs = await Promise.all(
      jobs.map(({ folder, page }) =>
        printer.print({
          folder,
          file: page,
          signal: new AbortController().signal,
        }),
      ),
    );
    assert.equal(pdfs.length, 3);
    assert.equal(fake.opened.length, 3);
    assert.equal(fake.mostOpen, 1);
    assert.deepEqual(
      fake.opened.map((window) => window.file),
      jobs.map((job) => job.page),
    );
  });

  test('a page that fails to load is said plainly, and its window closed', async () => {
    const { folder, page } = jobFolder();
    const fake = fakeWindows({
      failLoad: new Error(`ERR_FAILED (-2) loading '${page}'`),
    });
    const printer = new PagePrinter({ windows: fake.windows, paper: letter });
    await assert.rejects(
      printer.print({
        folder,
        file: page,
        signal: new AbortController().signal,
      }),
      failsWith(PRINT_FAILED),
    );
    assert.equal(fake.opened[0].closed, true);
  });

  test('a window that can’t be opened fails the print, and the next goes on', async () => {
    const { folder, page } = jobFolder();
    let calls = 0;
    const fake = fakeWindows();
    const printer = new PagePrinter({
      windows: (guard) => {
        if (++calls === 1) throw new Error('No windows now');
        return fake.windows(guard);
      },
      paper: letter,
    });
    const signal = new AbortController().signal;
    await assert.rejects(
      printer.print({ folder, file: page, signal }),
      failsWith(PRINT_FAILED),
    );
    assert.ok(await printer.print({ folder, file: page, signal }));
  });

  test('what isn’t a PDF fails the print', async () => {
    const { folder, page } = jobFolder();
    const fake = fakeWindows({ answer: new TextEncoder().encode('<html>') });
    const printer = new PagePrinter({ windows: fake.windows, paper: letter });
    await assert.rejects(
      printer.print({
        folder,
        file: page,
        signal: new AbortController().signal,
      }),
      failsWith(PRINT_FAILED),
    );
    assert.equal(fake.opened[0].closed, true);
  });

  test('only an HTML file inside the job’s folder is opened', async () => {
    const { folder, page, secret } = jobFolder();
    const htmlOutside = path.join(path.dirname(secret), 'outside.html');
    writeFileSync(htmlOutside, '<p>Outside</p>');
    symlinkSync(htmlOutside, path.join(folder, 'linked.html'));
    mkdirSync(path.join(folder, 'folder.html'));
    const fake = fakeWindows();
    const printer = new PagePrinter({ windows: fake.windows, paper: letter });
    const signal = new AbortController().signal;
    for (const [jobFolderGiven, file] of [
      [folder, htmlOutside],
      [folder, path.join(folder, 'linked.html')],
      [folder, `${folder}/away/../page.html`],
      [folder, path.join(folder, 'picture.png')],
      [folder, path.join(folder, 'missing.html')],
      [folder, path.join(folder, 'folder.html')],
      [folder, 'page.html'],
      [folder, folder],
      [path.dirname(secret), page],
      ['relative', page],
      [`${folder}\0`, page],
    ]) {
      await assert.rejects(
        printer.print({ folder: jobFolderGiven, file, signal }),
        (error: unknown) =>
          failsWith(PRINT_REFUSED)(error) &&
          !(error as Error).message.includes(root),
        file,
      );
    }
    assert.equal(fake.opened.length, 0);
  });

  test('a job’s folder given through a link is followed', async () => {
    const { folder, page } = jobFolder();
    const linked = path.join(root, `linked-${folders}`);
    symlinkSync(folder, linked);
    const fake = fakeWindows(
      {
        attempts: (dir) => [
          { kind: 'load', url: url(path.join(dir, 'picture.png')) },
        ],
      },
      folder,
    );
    const printer = new PagePrinter({ windows: fake.windows, paper: letter });
    await printer.print({
      folder: linked,
      file: path.join(linked, 'page.html'),
      signal: new AbortController().signal,
    });
    assert.equal(fake.opened[0].file, page);
    assert.equal(fake.opened[0].tried[0].allowed, true);
  });
});

describe('what a page may load', () => {
  test('nothing that isn’t a string, or is too long', () => {
    const { folder } = jobFolder();
    assert.equal(mayLoad(42 as unknown as string, folder), false);
    assert.equal(
      mayLoad(`data:text/plain,${'a'.repeat(33 * 1024 * 1024)}`, folder),
      false,
    );
  });
});

describe('the paper', () => {
  test('is the Mac’s default paper size where it is A4 or Letter', () => {
    assert.equal(paperFor('na-letter\n', 'en-GB'), 'Letter');
    assert.equal(paperFor('iso-a4', 'en-US'), 'A4');
    assert.equal(paperFor('A4', 'en-US'), 'A4');
    assert.equal(paperFor('Letter', 'de-DE'), 'Letter');
  });

  test('is the region’s otherwise', () => {
    assert.equal(paperFor(null, 'en-US'), 'Letter');
    assert.equal(paperFor(null, 'en_US'), 'Letter');
    assert.equal(paperFor(null, 'es-MX'), 'Letter');
    assert.equal(paperFor(null, 'fr-CA'), 'Letter');
    assert.equal(paperFor('na-legal', 'en-US'), 'Letter');
    assert.equal(paperFor('iso-a5', 'en-US'), 'Letter');
    assert.equal(paperFor(null, 'en-GB'), 'A4');
    assert.equal(paperFor(null, 'zh-Hans-CN'), 'A4');
    assert.equal(paperFor(null, 'de'), 'A4');
    assert.equal(paperFor(null, ''), 'A4');
    assert.equal(paperFor(null, 'nonsense'), 'A4');
  });
});

describe('the core’s printer', () => {
  test('is only in the app', () => {
    setPagePrinter(null);
    assert.throws(() => pagePrinter(), PdfError);
  });

  test('prints in the windows the app gives, and stops with the core', async () => {
    const { folder, page } = jobFolder();
    const fake = fakeWindows({ hang: 'load' });
    const stops: (() => void)[] = [];
    setPagePrinter(null);
    setAppProcesses({
      fork: () => {
        throw new Error('No workers here');
      },
      onShutdown: (stop) => stops.push(stop),
      helper: '/nowhere/offlane-helper',
      print: { windows: fake.windows, paper: letter },
    });
    try {
      const printer = pagePrinter();
      assert.equal(pagePrinter(), printer);
      const printing = printer.print({
        folder,
        file: page,
        signal: new AbortController().signal,
      });
      await until(() => fake.opened.length === 1);
      assert.equal(stops.length, 1);
      stops[0]();
      await assert.rejects(printing, failsWith(CANCELLED));
      assert.equal(fake.opened[0].closed, true);
    } finally {
      setAppProcesses(null);
      setPagePrinter(null);
    }
  });
});
