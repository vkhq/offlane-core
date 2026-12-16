// SPDX-License-Identifier: GPL-3.0-or-later
// What the last release shipped of the Offlane folder's format stays as it
// was: the check is run on a real repository in a temporary folder, with
// another as its `origin`. Nothing here reaches the network.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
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
  changedSinceRelease,
  problemsSince,
  releasedTag,
  tagsOf,
} from '../../scripts/ci/folder-released.mjs';

const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'offlane-rel-')));
after(() => rmSync(base, { recursive: true, force: true }));

/** Git in `dir`, as nobody in particular, with no settings of this Mac's. */
const gitIn = (dir: string) => (args: string[]) =>
  execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: base,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  });

describe('reading what git says', () => {
  test('only files a release had count, changed or taken away', () => {
    assert.deepEqual(
      changedSinceRelease(
        [
          'M\tsrc/folder/migrations/2.ts',
          'A\tsrc/folder/migrations/3.ts',
          'D\ttests/fixtures/folder/kept/1/forms.json',
          'M\tsrc/folder/migrations/index.ts',
          '',
        ].join('\n'),
      ),
      [
        'src/folder/migrations/2.ts was changed',
        'tests/fixtures/folder/kept/1/forms.json was taken away',
      ],
    );
    assert.deepEqual(changedSinceRelease(''), []);
  });

  test('tags are read from what the remote lists, peeled ones once', () => {
    assert.deepEqual(
      tagsOf(
        [
          'aaa\trefs/tags/v1.2.0',
          'bbb\trefs/tags/v1.2.0^{}',
          'ccc\trefs/tags/v1.10.0',
          '',
        ].join('\n'),
      ),
      ['v1.2.0', 'v1.10.0'],
    );
  });
});

describe('on a repository', () => {
  const origin = path.join(base, 'origin.git');
  const work = path.join(base, 'work');
  const git = gitIn(work);
  const file = (relative: string, text: string) => {
    const at = path.join(work, relative);
    mkdirSync(path.dirname(at), { recursive: true });
    writeFileSync(at, text);
  };

  test('with no release, there is no tag to hold to', () => {
    execFileSync('git', ['init', '--quiet', '--bare', origin]);
    mkdirSync(work);
    git(['init', '--quiet', '-b', 'main']);
    git(['remote', 'add', 'origin', origin]);
    file('src/folder/migrations/index.ts', 'export const MIGRATIONS = [];\n');
    file('tests/fixtures/folder/kept/1/forms.json', '{}\n');
    git(['add', '.']);
    git(['commit', '--quiet', '-m', 'First']);
    git(['push', '--quiet', 'origin', 'main']);
    assert.equal(releasedTag(git), null);
  });

  test('what a release had may be added to, never changed', () => {
    git(['tag', 'v1.0.0']);
    git(['tag', 'not-a-release']);
    git(['push', '--quiet', 'origin', '--tags']);
    assert.equal(releasedTag(git), 'v1.0.0');

    file('tests/fixtures/folder/kept/2/forms.json', '{}\n');
    file('src/folder/migrations/2.ts', 'export {};\n');
    // A new migration is added to the list, which a release has too.
    file(
      'src/folder/migrations/index.ts',
      "import './2';\nexport const MIGRATIONS = [];\n",
    );
    file('README.md', 'Anything else may change.\n');
    git(['add', '.']);
    git(['commit', '--quiet', '-m', 'Second']);
    assert.deepEqual(problemsSince('v1.0.0', git), []);

    git(['tag', 'v1.1.0']);
    git(['push', '--quiet', 'origin', '--tags']);
    assert.equal(releasedTag(git), 'v1.1.0');

    file('tests/fixtures/folder/kept/1/forms.json', '{ "edited": true }\n');
    file('src/folder/migrations/2.ts', 'export const edited = true;\n');
    git(['rm', '--quiet', 'tests/fixtures/folder/kept/2/forms.json']);
    git(['add', '.']);
    git(['commit', '--quiet', '-m', 'Third']);
    assert.deepEqual(problemsSince('v1.1.0', git), [
      'src/folder/migrations/2.ts was changed',
      'tests/fixtures/folder/kept/1/forms.json was changed',
      'tests/fixtures/folder/kept/2/forms.json was taken away',
    ]);
  });
});
