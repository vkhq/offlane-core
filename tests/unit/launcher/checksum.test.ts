// SPDX-License-Identifier: GPL-3.0-or-later
// Checksum: a SHA-256 read from what is typed or copied only when it is
// one; a file's hash, read as a stream; its rows, which name held files by
// name only and read nothing as the person types; and what is said once it
// is known, compared with the one typed or copied, or copied itself.
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import {
  type PhraseMatch,
  readPhrase,
} from '../../../shared/launcher/systemPhrases';
import {
  checksumSaid,
  hashIn,
  readHash,
  shortHash,
} from '../../../shared/system/checksum';
import { CARDS } from '../../../src/launcher/system/cards';
import { checksumFeature } from '../../../src/launcher/system/checksum';
import type { PhraseRun } from '../../../src/launcher/system/phrases';
import { sha256File } from '../../../src/system/checksum';

/** The SHA-256 of "hello\n". */
const HELLO =
  '5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03';
const OTHER =
  'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const read = (text: string): PhraseMatch => {
  const match = readPhrase(CARDS, text, 'en-GB');
  assert.ok(match, text);
  return match;
};

describe('a hash', () => {
  test('typed: 64 hexadecimal digits, in either case', () => {
    assert.equal(readHash(HELLO.toUpperCase()), HELLO);
    assert.equal(readHash(HELLO.slice(1)), null);
    assert.equal(readHash(`${HELLO}0`), null);
    assert.equal(readHash(`-${HELLO.slice(1)}`), null);
    assert.deepEqual(read(`sha256 ${HELLO}`).blanks, { hash: HELLO });
    assert.equal(read('checksum').card, 'checksum');
    assert.equal(readPhrase(CARDS, 'checksum of my file'), null);
  });

  test('copied: alone, or as shasum and download pages write it', () => {
    assert.equal(hashIn(HELLO), HELLO);
    assert.equal(hashIn(`  ${HELLO.toUpperCase()}\n`), HELLO);
    assert.equal(hashIn(`${HELLO}  Offlane.dmg`), HELLO);
    assert.equal(hashIn(`SHA256: ${HELLO}`), HELLO);
    assert.equal(hashIn(`${HELLO} ${OTHER}`), null);
    assert.equal(hashIn(`${HELLO}0`), null);
    assert.equal(hashIn(`${'x'.repeat(400)} ${HELLO}`), null);
    assert.equal(hashIn('hello'), null);
  });

  test('what is said', () => {
    assert.equal(shortHash(HELLO), '5891b5b5…46f6be03');
    assert.equal(
      checksumSaid('a.dmg', HELLO, null),
      'SHA-256 of a.dmg copied: 5891b5b5…46f6be03',
    );
    assert.equal(
      checksumSaid('a.dmg', HELLO, { hash: HELLO, from: 'copied' }),
      'a.dmg matches the SHA-256 you copied',
    );
    assert.equal(
      checksumSaid('a.dmg', HELLO, { hash: OTHER, from: 'typed' }),
      'a.dmg doesn’t match the SHA-256 you typed. Its own is 5891b5b5…46f6be03',
    );
  });
});

describe('a file’s hash', () => {
  test('read as a stream; a folder is refused', async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), 'checksum-')));
    try {
      const file = join(folder, 'hello.txt');
      await writeFile(file, 'hello\n');
      assert.equal(await sha256File(file), HELLO);
      await assert.rejects(sha256File(folder));
      await assert.rejects(sha256File(join(folder, 'missing')));
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});

function setup(
  options: { held?: string[]; copied?: string; chosen?: string | null } = {},
) {
  const copied: string[] = [];
  const hashed: string[] = [];
  let clipboardReads = 0;
  let chosen = 0;
  const feature = checksumFeature({
    held: () => options.held ?? [],
    choose: async () => {
      chosen += 1;
      return options.chosen === undefined ? '/Users/me/b.zip' : options.chosen;
    },
    hash: async (path) => {
      hashed.push(path);
      if (path.endsWith('/broken')) throw new Error('EACCES');
      return HELLO;
    },
    copied: async () => {
      clipboardReads += 1;
      return options.copied ?? '';
    },
    copy: (text) => copied.push(text),
  });
  return {
    feature,
    copied,
    hashed,
    clipboardReads: () => clipboardReads,
    chosen: () => chosen,
  };
}

const run = { action: 'run' } as PhraseRun;

describe('the rows', () => {
  test('a row for each held file, by name; nothing read to make them', () => {
    const one = setup({ held: ['/Users/me/Downloads/Offlane.dmg', '/tmp/x/'] });
    const rows = one.feature.rows(read('checksum'));
    assert.deepEqual(
      rows.map(({ title, command }) => [title, command]),
      [
        ['Checksum of Offlane.dmg', 'shasum -a 256'],
        ['Checksum of x', 'shasum -a 256'],
      ],
    );
    assert.ok(!JSON.stringify(rows).includes('/Users'));
    assert.deepEqual(one.hashed, []);
    assert.equal(one.clipboardReads(), 0);
  });

  test('with nothing held, one to choose a file', async () => {
    const one = setup();
    const [row] = one.feature.rows(read('sha256'));
    assert.equal(row.title, 'Checksum of a File…');
    const said = await one.feature.run(run, read('sha256'), row);
    assert.equal(one.chosen(), 1);
    assert.deepEqual(one.hashed, ['/Users/me/b.zip']);
    assert.ok(
      said.kind === 'done' && said.toast?.startsWith('SHA-256 of b.zip copied'),
    );
    assert.deepEqual(one.copied, [HELLO]);
    const none = setup({ chosen: null });
    const [again] = none.feature.rows(read('sha256'));
    assert.deepEqual(await none.feature.run(run, read('sha256'), again), {
      kind: 'done',
      hide: false,
    });
    assert.deepEqual(none.hashed, []);
  });

  test('compared with the one typed; what was copied isn’t read then', async () => {
    const one = setup({ held: ['/a/Offlane.dmg'], copied: OTHER });
    const match = read(`verify ${OTHER}`);
    const [row] = one.feature.rows(match);
    const said = await one.feature.run(run, match, row);
    assert.ok(
      said.kind === 'done' &&
        said.toast?.includes('doesn’t match the SHA-256 you typed'),
    );
    assert.equal(one.clipboardReads(), 0);
    assert.deepEqual(one.copied, []);
  });

  test('compared with one copied, which is left as it was', async () => {
    const one = setup({
      held: ['/a/Offlane.dmg'],
      copied: `${HELLO}  Offlane.dmg`,
    });
    const [row] = one.feature.rows(read('checksum'));
    const said = await one.feature.run(run, read('checksum'), row);
    assert.deepEqual(said, {
      kind: 'done',
      hide: false,
      toast: 'Offlane.dmg matches the SHA-256 you copied',
      slow: true,
    });
    assert.deepEqual(one.copied, []);
  });

  test('a file that can’t be read is said by name', async () => {
    const one = setup({ held: ['/a/broken'] });
    const [row] = one.feature.rows(read('checksum'));
    const said = await one.feature.run(run, read('checksum'), row);
    assert.deepEqual(said, {
      kind: 'done',
      hide: false,
      toast: 'broken couldn’t be read',
    });
  });
});
