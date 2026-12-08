// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  ENGINE_WAIT_MS,
  type FoundCapture,
  type KnownCapture,
  MAX_CAPTURES,
  MAX_PAGE_SIZE,
  MAX_TEXT,
  PAGE_SIZE,
  RETRY_AFTER_MS,
  captureKind,
  captureName,
  checkPageRequest,
  engineWait,
  listedCaptures,
  overallBlame,
  pageCursor,
  readBlame,
  readCursor,
  retryAfter,
  scanChanges,
  textOfLines,
} from '../../../shared/launcher/screenshots';
import { HELPER_ERROR_CODES } from '../../../shared/helper/protocol';

const found = (
  path: string,
  over: Partial<FoundCapture> = {},
): FoundCapture => ({
  path,
  kind: captureKind(path) ?? 'picture',
  created: 1000,
  modified: 1000,
  size: 10,
  ...over,
});
const known = (
  id: number,
  path: string,
  over: Partial<FoundCapture> = {},
): KnownCapture => ({ id, ...found(path, over) });

describe('which files are captures', () => {
  test('pictures and recordings, by their ending, in any case', () => {
    assert.equal(captureKind('/a/Screenshot 2026-12-07.png'), 'picture');
    assert.equal(captureKind('/a/shot.JPG'), 'picture');
    assert.equal(captureKind('/a/shot.heic'), 'picture');
    assert.equal(captureKind('/a/Screen Recording.mov'), 'recording');
    assert.equal(captureKind('/a/clip.MP4'), 'recording');
  });

  test('anything else is not one', () => {
    for (const file of [
      '/a/notes.txt',
      '/a/shot.pdf',
      '/a/png',
      '/a/.png',
      '/a.png/x',
    ]) {
      assert.equal(captureKind(file), null, file);
    }
  });

  test('a name is the path without its folders', () => {
    assert.equal(captureName('/Users/someone/Desktop/a b.png'), 'a b.png');
    assert.equal(captureName('plain.png'), 'plain.png');
  });

  test('what Spotlight listed is split at each NUL, each path once', () => {
    const listed = listedCaptures(
      ['/d/one.png', '/d/two\nlines.png', '/d/one.png', '/d/film.mov', ''].join(
        '\0',
      ),
    );
    assert.deepEqual(listed, [
      '/d/one.png',
      '/d/two\nlines.png',
      '/d/film.mov',
    ]);
  });

  test('paths that aren’t whole, are too long or aren’t captures are left out', () => {
    const long = `/${'a'.repeat(1100)}.png`;
    assert.deepEqual(
      listedCaptures(
        ['relative.png', long, '/d/doc.pdf', '/d/ok.png'].join('\0'),
      ),
      ['/d/ok.png'],
    );
    assert.deepEqual(listedCaptures(''), []);
  });

  test('no more are taken than are kept track of', () => {
    const many = Array.from(
      { length: MAX_CAPTURES + 50 },
      (_, n) => `/d/${n}.png`,
    );
    assert.equal(listedCaptures(many.join('\0')).length, MAX_CAPTURES);
  });
});

describe('what a look at the disk changes', () => {
  test('a new file is added, and one unchanged is left alone', () => {
    const changes = scanChanges(
      [known(1, '/d/a.png')],
      [found('/d/a.png'), found('/d/b.png', { created: 2000 })],
      new Set(),
    );
    assert.deepEqual(
      changes.added.map((one) => one.path),
      ['/d/b.png'],
    );
    assert.deepEqual(changes.changed, []);
    assert.deepEqual(changes.moved, []);
    assert.deepEqual(changes.removed, []);
  });

  test('a deleted file leaves', () => {
    const changes = scanChanges(
      [known(1, '/d/a.png'), known(2, '/d/b.png', { created: 5 })],
      [found('/d/a.png')],
      new Set(),
    );
    assert.deepEqual(changes.removed, [2]);
  });

  test('one not listed whose file is still there is kept', () => {
    const changes = scanChanges(
      [known(1, '/d/a.png')],
      [],
      new Set(['/d/a.png']),
    );
    assert.deepEqual(changes.removed, []);
    assert.deepEqual(changes.added, []);
  });

  test('one written again in place is read again', () => {
    const now = found('/d/a.png', { modified: 2000, size: 99 });
    const changes = scanChanges([known(1, '/d/a.png')], [now], new Set());
    assert.deepEqual(changes.changed, [{ id: 1, now }]);
    assert.deepEqual(changes.added, []);
  });

  test('a renamed file moves, keeping what was read', () => {
    const to = found('/d/renamed.png', { created: 7, size: 42 });
    const changes = scanChanges(
      [known(1, '/d/a.png', { created: 7, size: 42 })],
      [to],
      new Set(),
    );
    assert.deepEqual(changes.moved, [{ id: 1, to }]);
    assert.deepEqual(changes.added, []);
    assert.deepEqual(changes.removed, []);
  });

  test('two alike that both moved each move once', () => {
    const same = { created: 7, size: 42 };
    const changes = scanChanges(
      [known(1, '/d/a.png', same), known(2, '/d/b.png', same)],
      [
        found('/e/a.png', same),
        found('/e/b.png', same),
        found('/e/c.png', same),
      ],
      new Set(),
    );
    assert.deepEqual(changes.moved.map((one) => one.id).sort(), [1, 2]);
    assert.equal(changes.added.length, 1);
    assert.deepEqual(changes.removed, []);
  });

  test('a new file isn’t taken for one that is still there', () => {
    const same = { created: 7, size: 42 };
    const changes = scanChanges(
      [known(1, '/d/a.png', same)],
      [found('/d/copy.png', same)],
      new Set(['/d/a.png']),
    );
    assert.deepEqual(changes.moved, []);
    assert.equal(changes.added.length, 1);
  });

  test('a picture is never taken for a recording that left', () => {
    const same = { created: 7, size: 42 };
    const changes = scanChanges(
      [known(1, '/d/a.mov', same)],
      [found('/d/a.png', same)],
      new Set(),
    );
    assert.deepEqual(changes.removed, [1]);
    assert.equal(changes.added.length, 1);
  });

  test('a file listed twice counts once', () => {
    const changes = scanChanges(
      [],
      [found('/d/a.png'), found('/d/a.png')],
      new Set(),
    );
    assert.equal(changes.added.length, 1);
  });
});

describe('how long a picture that couldn’t be read waits', () => {
  test('longer after each try, then no more', () => {
    assert.deepEqual(
      [1, 2, 3, 4].map(retryAfter),
      [60_000, 300_000, 1_800_000, 10_800_000],
    );
    for (let at = 1; at < RETRY_AFTER_MS.length; at += 1) {
      assert.ok(RETRY_AFTER_MS[at] > RETRY_AFTER_MS[at - 1]);
    }
    assert.equal(retryAfter(RETRY_AFTER_MS.length + 1), null);
    assert.equal(retryAfter(99), null);
  });

  test('a count that makes no sense waits the shortest time', () => {
    for (const tries of [0, -1, 1.5, Number.NaN]) {
      assert.equal(retryAfter(tries), RETRY_AFTER_MS[0]);
    }
  });

  test('with no engine, the wait grows and then stays', () => {
    assert.equal(engineWait(1), ENGINE_WAIT_MS[0]);
    assert.equal(engineWait(2), ENGINE_WAIT_MS[1]);
    assert.equal(engineWait(3), ENGINE_WAIT_MS[2]);
    assert.equal(engineWait(50), ENGINE_WAIT_MS[2]);
    assert.equal(engineWait(0), ENGINE_WAIT_MS[0]);
    assert.equal(engineWait(Number.NaN), ENGINE_WAIT_MS[0]);
  });
});

describe('whose fault a failed read was', () => {
  test('an engine that can’t be used here says nothing of the picture', () => {
    const engine = HELPER_ERROR_CODES.filter(
      (code) => readBlame(code) === 'engine',
    );
    assert.deepEqual(engine, [
      'unsupported-os',
      'not-enabled',
      'not-eligible',
      'model-not-ready',
      'language-missing',
      'language-unsupported',
    ]);
    assert.equal(readBlame('unreadable'), 'picture');
    assert.equal(readBlame('failed'), 'picture');
  });

  test('the picture’s, if any engine that ran found fault with it', () => {
    assert.equal(overallBlame(['engine', 'engine']), 'engine');
    assert.equal(overallBlame(['engine', 'picture']), 'picture');
    assert.equal(overallBlame(['picture', 'engine']), 'picture');
    assert.equal(overallBlame([]), 'engine');
  });
});

describe('a picture’s text', () => {
  const line = (text: string) => ({
    text,
    box: [0, 0, 1, 1] as [number, number, number, number],
    confidence: 1,
  });

  test('is its lines, one each, without empty ones', () => {
    assert.equal(
      textOfLines([line(' Invoice 42 '), line('  '), line('Total due')]),
      'Invoice 42\nTotal due',
    );
    assert.equal(textOfLines([]), '');
  });

  test('is cut where it is longer than is kept', () => {
    const text = textOfLines([line('a'.repeat(MAX_TEXT)), line('more')]);
    assert.equal(text.length, MAX_TEXT);
  });
});

describe('asking for a page', () => {
  test('nothing said is the first page of all, at the usual size', () => {
    const first = {
      query: '',
      kind: null,
      since: null,
      before: null,
      after: null,
      limit: PAGE_SIZE,
    };
    assert.deepEqual(checkPageRequest(undefined), first);
    assert.deepEqual(checkPageRequest({}), first);
  });

  test('a cursor says where the page before ended', () => {
    const cursor = pageCursor({ created: 1_796_000_000_000, id: 12 });
    assert.deepEqual(readCursor(cursor), {
      created: 1_796_000_000_000,
      id: 12,
    });
    assert.deepEqual(
      checkPageRequest({ query: 'invoice', kind: 'picture', cursor, limit: 5 }),
      {
        query: 'invoice',
        kind: 'picture',
        since: null,
        before: null,
        after: { created: 1_796_000_000_000, id: 12 },
        limit: 5,
      },
    );
  });

  test('a limit is never more than a page may hold', () => {
    assert.equal(checkPageRequest({ limit: 100_000 }).limit, MAX_PAGE_SIZE);
  });

  test('a long search is cut', () => {
    assert.equal(
      checkPageRequest({ query: 'x'.repeat(5000) }).query.length,
      200,
    );
  });

  test('anything else is refused', () => {
    for (const bad of [
      'text',
      7,
      [],
      { query: 5 },
      { kind: 'video' },
      { cursor: 'x' },
      { cursor: 12 },
      { cursor: '1.2.3' },
      { cursor: '-1.2' },
      { cursor: `${'9'.repeat(16)}.1` },
      { limit: 0 },
      { limit: -3 },
      { limit: 1.5 },
      { limit: '10' },
      { extra: true },
    ]) {
      assert.throws(() => checkPageRequest(bad), Error, JSON.stringify(bad));
    }
  });

  test('what isn’t a cursor of ours names no place', () => {
    for (const bad of ['', '5', 'a.b', '1.', '.1', ' 1.2']) {
      assert.equal(readCursor(bad), null, bad);
    }
  });
});
