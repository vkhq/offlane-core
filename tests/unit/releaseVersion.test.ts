// SPDX-License-Identifier: GPL-3.0-or-later
// Which versions the Prepare release workflow takes, and which changed
// files its commit may hold. GitHub's answers are stand-ins; the script is
// also started as a program, with a stand-in `gh` on the PATH. Nothing here
// talks to GitHub.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  NOTES_MAX,
  compareVersions,
  newestTag,
  parseVersion,
  problemsWith,
  tagsAndReleases,
  unexpectedChanges,
} from '../../scripts/ci/release-version.mjs';

const root = path.resolve(__dirname, '..', '..');
const script = path.join(root, 'scripts', 'ci', 'release-version.mjs');

const ok = {
  version: '1.50.0',
  notes: 'a plain line of notes',
  tags: ['v1.48.1', 'v1.49.0', 'v1.9.0'],
  releases: ['v1.48.1', 'v1.49.0'],
  packageVersion: '1.49.0',
};

describe('versions', () => {
  test('only three plain numbers are a version', () => {
    assert.deepEqual(parseVersion('1.50.0'), [1, 50, 0]);
    assert.deepEqual(parseVersion('0.0.0'), [0, 0, 0]);
    for (const text of [
      '',
      'v1.2.3',
      '1.2',
      '1.2.3.4',
      '01.2.3',
      '1.02.3',
      '1.2.3-beta.1',
      '1.2.3+build',
      ' 1.2.3',
      '1.2.3\n',
      '1.2.3;rm',
      '1234567890.0.0',
    ]) {
      assert.equal(parseVersion(text), null, text);
    }
  });

  test('versions compare by number, not by text', () => {
    assert.ok(compareVersions([1, 10, 0], [1, 9, 0]) > 0);
    assert.ok(compareVersions([1, 9, 9], [2, 0, 0]) < 0);
    assert.equal(compareVersions([1, 2, 3], [1, 2, 3]), 0);
  });

  test('the newest tag is the highest vX.Y.Z, other tags passed over', () => {
    assert.equal(newestTag(['v1.9.0', 'v1.10.0', 'v1.2.0']), 'v1.10.0');
    assert.equal(newestTag(['v9.0.0-beta', 'nightly', 'v1.0.0']), 'v1.0.0');
    assert.equal(newestTag(['nightly']), null);
    assert.equal(newestTag([]), null);
  });
});

describe('what stands in the way of a release', () => {
  test('nothing, for the next version with plain notes', () => {
    assert.deepEqual(problemsWith(ok), []);
    assert.deepEqual(problemsWith({ ...ok, version: '1.49.1' }), []);
    assert.deepEqual(problemsWith({ ...ok, version: '2.0.0' }), []);
  });

  test('the first release of all needs no tag before it', () => {
    assert.deepEqual(
      problemsWith({ ...ok, tags: [], releases: [], version: '1.50.0' }),
      [],
    );
  });

  test('a tag that exists', () => {
    const problems = problemsWith({
      ...ok,
      tags: [...ok.tags, 'v1.50.0'],
    });
    assert.ok(problems.includes('The tag v1.50.0 exists already.'));
  });

  test('a release that exists, even without its tag', () => {
    assert.deepEqual(
      problemsWith({ ...ok, releases: [...ok.releases, 'v1.50.0'] }),
      ['A release v1.50.0 exists already.'],
    );
  });

  test('a version not above the newest tag', () => {
    for (const version of ['1.49.0', '1.48.2', '1.10.0', '0.1.0']) {
      const problems = problemsWith({
        ...ok,
        version,
        packageVersion: '0.0.1',
      });
      assert.ok(
        problems.includes(`${version} isn't above the newest tag, v1.49.0.`),
        `${version}: ${problems.join(' ')}`,
      );
    }
  });

  test('a version not above the package’s own', () => {
    assert.deepEqual(
      problemsWith({ ...ok, tags: [], releases: [], packageVersion: '1.50.0' }),
      ["1.50.0 isn't above the package's version on main, 1.50.0."],
    );
  });

  test('a version that isn’t one, without reading anything into it', () => {
    const problems = problemsWith({ ...ok, version: '1.50' });
    assert.deepEqual(problems, [
      `The version "1.50" isn't three numbers such as 1.4.0, with nothing else.`,
    ]);
  });

  test('notes that don’t fit a commit’s first line', () => {
    const cases: [string, string][] = [
      ['', 'The notes are empty.'],
      ['   ', 'The notes are empty.'],
      ['two\nlines', 'The notes must be one line.'],
      ['carriage\rreturn', 'The notes must be one line.'],
      [' spaced', 'The notes start or end with a space.'],
      [
        'x'.repeat(NOTES_MAX + 1),
        `The notes are longer than ${NOTES_MAX} characters.`,
      ],
      ['a\u0007bell', 'The notes hold a control character.'],
      ['a\ttab', 'The notes hold a control character.'],
    ];
    for (const [notes, problem] of cases) {
      assert.deepEqual(problemsWith({ ...ok, notes }), [problem], notes);
    }
    assert.deepEqual(problemsWith({ ...ok, notes: 'x'.repeat(NOTES_MAX) }), []);
  });
});

describe('what a version commit may change', () => {
  test('the version and the launcher fixtures', () => {
    assert.deepEqual(
      unexpectedChanges([
        'package.json',
        'package-lock.json',
        'tests/fixtures/launcher/messages.json',
        'tests/fixtures/launcher/frames.json',
      ]),
      [],
    );
  });

  test('nothing else', () => {
    assert.deepEqual(
      unexpectedChanges([
        'package.json',
        'src/main.ts',
        '.github/workflows/release.yml',
        'tests/fixtures/launcher/../keychain/item.json',
        'tests/fixtures/launcher-other.json',
        'sub/package.json',
      ]),
      [
        'src/main.ts',
        '.github/workflows/release.yml',
        'tests/fixtures/launcher/../keychain/item.json',
        'tests/fixtures/launcher-other.json',
        'sub/package.json',
      ],
    );
  });
});

describe('reading GitHub', () => {
  test('tags and releases come from their own endpoints', () => {
    const asked: string[][] = [];
    const found = tagsAndReleases('owner/name', (args) => {
      asked.push(args);
      return args[2].includes('matching-refs')
        ? 'refs/tags/v1.0.0\nrefs/tags/v1.1.0\n'
        : 'v1.0.0\n';
    });
    assert.deepEqual(found, {
      tags: ['v1.0.0', 'v1.1.0'],
      releases: ['v1.0.0'],
    });
    assert.deepEqual(
      asked.map((args) => args[2]),
      [
        'repos/owner/name/git/matching-refs/tags/v',
        'repos/owner/name/releases?per_page=100',
      ],
    );
  });
});

describe('as a program', () => {
  const folder = realpathSync(mkdtempSync(path.join(tmpdir(), 'olc-rv-')));
  after(() => rmSync(folder, { recursive: true, force: true }));

  // A stand-in for gh: tags up to v1.49.0, one release.
  const bin = path.join(folder, 'bin');
  const gh = path.join(bin, 'gh');
  mkdirSync(bin);
  writeFileSync(
    gh,
    [
      '#!/bin/sh',
      'case "$3" in',
      '  *matching-refs*) printf "refs/tags/v1.48.0\\nrefs/tags/v1.49.0\\n" ;;',
      '  *releases*) printf "v1.49.0\\n" ;;',
      '  *) exit 1 ;;',
      'esac',
      '',
    ].join('\n'),
  );
  chmodSync(gh, 0o755);
  writeFileSync(
    path.join(folder, 'package.json'),
    JSON.stringify({ version: '1.49.0' }),
  );

  const run = (args: string[], notes = 'notes') =>
    spawnSync(process.execPath, [script, ...args], {
      cwd: folder,
      encoding: 'utf8',
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_REPOSITORY: 'owner/name',
        RELEASE_NOTES: notes,
      },
    });

  test('check prints the tag of a version that may be released', () => {
    const result = run(['check', '1.50.0']);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'v1.50.0\n');
  });

  test('check refuses a taken version and says why', () => {
    const result = run(['check', '1.49.0']);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /The tag v1\.49\.0 exists already\./);
    assert.match(result.stderr, /A release v1\.49\.0 exists already\./);
  });

  test('check refuses bad notes', () => {
    const result = run(['check', '1.50.0'], '');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /The notes are empty\./);
  });

  test('changes refuses a file outside a version commit', () => {
    assert.equal(
      run(['changes', 'package.json', 'tests/fixtures/launcher/frames.json'])
        .status,
      0,
    );
    const result = run(['changes', 'package.json', 'src/main.ts']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /src\/main\.ts/);
  });

  test('anything else is a usage error', () => {
    assert.equal(run([]).status, 2);
    assert.equal(run(['check']).status, 2);
    assert.equal(run(['check', '1.0.0', '2.0.0']).status, 2);
  });
});
