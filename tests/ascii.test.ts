// SPDX-License-Identifier: GPL-3.0-or-later
// A bundle built as dist/ is: regular expressions written with characters
// outside ASCII still find what they found in the source, the file is all
// ASCII, and its source map still points at the code it was made from.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { SourceMap } from 'node:module';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { build } from 'esbuild';

import { isAscii } from '../scripts/ascii';
import { bundleOptions } from '../scripts/build';
import * as source from './fixtures/ascii/regexps';

const root = path.resolve(__dirname, '..');
const FROM = 'tests/fixtures/ascii/regexps.ts';

describe('a bundle with regular expressions outside ASCII', () => {
  let dist: string;
  let file: string;

  before(async () => {
    await mkdir(path.join(root, '.cache'), { recursive: true });
    dist = path.join(root, '.cache', `ascii-${randomUUID()}`);
    await build(bundleOptions(root, { from: FROM, to: 'regexps.js' }, dist));
    file = path.join(dist, 'regexps.js');
  });

  after(async () => {
    await rm(dist, { recursive: true, force: true });
  });

  test('is all ASCII', () => {
    assert.ok(isAscii(readFileSync(file, 'utf8')));
  });

  test('finds what the source finds', () => {
    const built = require(file) as typeof source;
    const expected = source.found();
    assert.ok(expected.every((match) => match !== null));
    assert.deepEqual(built.found(), expected);
  });

  test('has a source map that still points at the source', () => {
    const code = readFileSync(file, 'utf8');
    const map = new SourceMap(JSON.parse(readFileSync(`${file}.map`, 'utf8')));
    // The call after a regular expression that was escaped, on its line.
    const lines = code.split('\n');
    const line = lines.findIndex((text) => text.includes('afterOne='));
    const column = lines[line].indexOf(
      'found()',
      lines[line].indexOf('afterOne='),
    );
    assert.ok(column > 0);
    const entry = map.findEntry(line, column) as {
      originalSource: string;
      originalLine: number;
      originalColumn: number;
    };
    const text = readFileSync(path.join(root, FROM), 'utf8').split('\n');
    assert.ok(entry.originalSource.endsWith(FROM), entry.originalSource);
    assert.equal(
      text[entry.originalLine].slice(
        entry.originalColumn,
        entry.originalColumn + 7,
      ),
      'found()',
    );
  });
});
