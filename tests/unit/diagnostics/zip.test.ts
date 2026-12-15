// SPDX-License-Identifier: GPL-3.0-or-later
// The zip a diagnostics file is: read back whole, by these tests and by
// the system's own unzip where there is one.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { zip } from '../../../src/diagnostics/zip';
import { unzip } from './unzip';

const entries = [
  { name: 'summary.txt', data: Buffer.from('Offlane Diagnostics\n') },
  { name: 'logs/core.log', data: Buffer.from('line\n'.repeat(5000)) },
  { name: 'logs/empty.log', data: Buffer.alloc(0) },
  { name: 'logs/naïve.log', data: Buffer.from('é\n') },
];
const at = new Date(2026, 11, 7, 9, 5, 3);

describe('the zip', () => {
  test('gives back every file as it went in', () => {
    const files = unzip(zip(entries, at));
    assert.deepEqual(
      [...files.keys()],
      entries.map((entry) => entry.name),
    );
    for (const entry of entries) {
      assert.ok(files.get(entry.name)?.equals(entry.data), entry.name);
    }
  });

  test('is smaller than what it holds', () => {
    assert.ok(zip(entries, at).length < 2000);
  });

  test('keeps a file stored as it is when asked, first and readable', () => {
    const first = {
      name: 'mimetype',
      data: Buffer.from('application/epub+zip'),
      stored: true,
    };
    const bytes = zip([first, ...entries], at);
    // Its name and words sit plainly after the first header.
    assert.equal(bytes.readUInt16LE(8), 0);
    assert.equal(
      bytes.toString('latin1', 30, 58),
      'mimetypeapplication/epub+zip',
    );
    const files = unzip(bytes);
    assert.ok(files.get('mimetype')?.equals(first.data));
    assert.ok(files.get('summary.txt')?.equals(entries[0].data));
  });

  test('may hold nothing', () => {
    assert.equal(unzip(zip([], at)).size, 0);
  });

  test('is read by the system’s unzip', (t) => {
    if (!existsSync('/usr/bin/unzip')) {
      t.skip('no /usr/bin/unzip here');
      return;
    }
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'zip-')));
    const file = path.join(dir, 'a.zip');
    writeFileSync(file, zip(entries, at));
    const listed = execFileSync('/usr/bin/unzip', ['-t', file], {
      encoding: 'utf8',
    });
    assert.match(listed, /No errors detected/);
    assert.equal(
      execFileSync('/usr/bin/unzip', ['-p', file, 'summary.txt'], {
        encoding: 'utf8',
      }),
      'Offlane Diagnostics\n',
    );
  });
});
