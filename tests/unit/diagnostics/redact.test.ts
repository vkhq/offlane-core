// SPDX-License-Identifier: GPL-3.0-or-later
// The filter a log goes through before it leaves this Mac: paths, file
// names, email addresses, keys, quoted text and the person's own names come
// out, and what says how Offlane is doing stays.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { redactLine, redactLog } from '../../../shared/diagnostics/redact';

/** The fixtures' made-up keys are marked, so the check for real secrets
 *  in this repository passes them by. */
const fixture = (name: string) =>
  readFileSync(
    path.join(import.meta.dirname, '..', 'fixtures', 'diagnostics', name),
    'utf8',
  );

const names = ['morgan', 'Morgans-MacBook-Pro'];

/** Everything in the fixtures that must not be in what comes out. */
const PERSONAL = [
  // Paths and their folders.
  '/Users',
  'Movies',
  'Holiday',
  '~/Downloads',
  '/Applications',
  'app.asar',
  '/Volumes',
  'Finance',
  'Photos',
  'Scripts',
  'backup',
  // File names, with or without spaces.
  'Beach',
  'Day.mov',
  'Old Trip',
  'Quarterly',
  'Report',
  'Final.pdf',
  'Tax',
  'Return',
  '.xlsx',
  'IMG_0042',
  'notes.txt',
  // Who the person is and whom they write to.
  'morgan',
  'Morgan',
  'example.com/v1',
  'users/8841',
  '@example.com',
  'work.example.org',
  // Keys and secrets.
  'olk_Zm9v',
  'eyJhbGci',
  'c2lnbmF0dXJl',
  '0gAbCdEf',
  'abc123',
  '9f86d081',
  'hunter2',
  'sk-live',
  // What was copied.
  'door code',
  '4471',
  'usual place',
];

describe('the diagnostics filter', () => {
  test('leaves nothing personal in the fixture logs', () => {
    for (const file of ['core-log.txt', 'main-log.txt']) {
      const out = redactLog(fixture(file), { names });
      for (const word of PERSONAL) {
        assert.ok(!out.includes(word), `${file} still holds ${word}:\n${out}`);
      }
      assert.equal(out.split('\n').length, fixture(file).split('\n').length);
    }
  });

  test('keeps when, how bad and what Offlane was doing', () => {
    const out = redactLog(fixture('core-log.txt'), { names }).split('\n');
    assert.equal(
      out[0],
      "2026-12-01T08:00:00.000Z info  Offlane's core 1.7.0 starting (4242)",
    );
    assert.equal(
      out[4],
      "2026-12-05T09:15:09.000Z error [tools] convert-video failed: ENOENT: no such file or directory, open '<path>'",
    );
    assert.equal(out[5], '    at Object.openSync (node:fs:573:18)');
    assert.equal(out[6], '    at run (<path>)');
    assert.equal(
      out[8],
      '2026-12-05T09:17:30.000Z warn  [account] sign-in failed for <email>: 401',
    );
    assert.equal(
      out[9],
      '2026-12-05T09:17:31.000Z info  [account] GET https://api.example.com/… → 401 # gitleaks:allow',
    );
    assert.equal(
      out[10],
      '2026-12-05T09:18:00.000Z warn  [grants] key <token> refused # gitleaks:allow',
    );
    assert.equal(
      out[15],
      '2026-12-05T09:19:30.000Z info  [launcher] script <path> ended with 1',
    );
    // A quoted word, a method's name, a count and I/O are no one's secret.
    assert.equal(
      out[16],
      "2026-12-05T09:20:00.000Z error [pdf] Unexpected token 'x' in launcher.search after 3/5 tries (I/O error)",
    );
    assert.equal(
      out[17],
      '2026-12-05T09:21:00.000Z info  <name> woke; user <name> is back',
    );
  });

  test('keeps the app’s own way of dating a line', () => {
    const out = redactLog(fixture('main-log.txt'), { names }).split('\n');
    assert.equal(out[0], '[2026-12-06 10:00:00.250] [info]  window opened');
    assert.equal(
      out[1],
      '[2026-12-06 10:00:04.100] [error] <file> at <path> <file>',
    );
    assert.equal(
      out[3],
      '[2026-12-06 10:00:06.000] [info]  password: <token> api_key=<token> # gitleaks:allow',
    );
    assert.equal(
      out[4],
      '[2026-12-06 10:00:07.000] [info]  copied ‘<text>’ to the clipboard',
    );
  });

  test('hides paths however they are written', () => {
    for (const [line, shown] of [
      ['read /private/var/folders/ab/T/x', 'read <path>'],
      ['read ~/Desktop', 'read <path>'],
      ['read ./relative/thing', 'read <path>'],
      ['read Documents/Letters', 'read <path>'],
      ['read C:\\Users\\sam', 'read <path>'],
      ['read "/Users/sam/My Files/a b"', 'read "<path>"'],
      ['read (/tmp/x)', 'read (<path>)'],
    ] as const) {
      assert.equal(redactLine(line), shown);
    }
  });

  test('hides a file’s name with the words that may be part of it', () => {
    assert.equal(redactLine('opened My Summer Film.mp4'), '<file>');
    assert.equal(
      redactLine('convert failed: My Summer Film.mp4 is empty'),
      'convert failed: <file> is empty',
    );
    assert.equal(redactLine('made “clip one.gif”'), 'made “<file>”');
    assert.equal(redactLine('archive.tar.gz, b.ZIP'), '<file>, <file>');
    // Not file names: a version, a method, a number.
    assert.equal(
      redactLine('core 1.7.0 answered pdf.open in 2.5 ms'),
      'core 1.7.0 answered pdf.open in 2.5 ms',
    );
  });

  test('cuts a link down to whose it is', () => {
    assert.equal(
      redactLine('GET https://user:pw@files.example.net:8443/a/b?c=d#e'),
      'GET https://files.example.net:8443/…',
    );
    assert.equal(
      redactLine('GET https://example.net'),
      'GET https://example.net',
    );
    assert.equal(redactLine('open file:///Users/sam/a.txt'), 'open <path>');
  });

  test('hides keys by their shape and by their name', () => {
    for (const [line, shown] of [
      ['key olk_abcdefgh12345678', 'key <token>'],
      ['an earlier olk_… stays hidden', 'an earlier <token> stays hidden'],
      ['Bearer abcdefgh.ijkl', 'Bearer <token>'],
      ['X-Api-Key: zzz', 'X-Api-Key: <token>'],
      ['{"client_secret":"s3cr3t","n":1}', '{"client_secret":<token>,"n":1}'],
      ['cookie=sid=1; path', 'cookie=<token>; path'],
      ['id AbCdEfGhIjKlMnOpQrStUvWxYz0123456789 seen', 'id <token> seen'],
    ] as const) {
      assert.equal(redactLine(line), shown);
    }
  });

  test('hides quoted text that could be somebody’s words', () => {
    assert.equal(redactLine('typed "hello there"'), 'typed "<text>"');
    assert.equal(redactLine('typed `a b`'), 'typed `<text>`');
    assert.equal(redactLine(`typed '${'a.'.repeat(21)}'`), "typed '<text>'");
    assert.equal(redactLine("can't find 'engine'"), "can't find 'engine'");
  });

  test('hides the names it is given, whole words only', () => {
    assert.equal(
      redactLine('Sam and SAM, not Samantha', { names: ['sam'] }),
      '<name> and <name>, not Samantha',
    );
    // Too short to tell from part of a word.
    assert.equal(redactLine('al is here', { names: ['al'] }), 'al is here');
    // A name with a pattern's marks in it is taken as written.
    assert.equal(redactLine('a.b+c', { names: ['a.b+c'] }), '<name>');
  });

  test('is not slowed by a long line with nothing in it', () => {
    const line = `${'word '.repeat(4000)}end`;
    const started = performance.now();
    assert.equal(redactLine(line), line);
    assert.ok(performance.now() - started < 2000);
  });
});
