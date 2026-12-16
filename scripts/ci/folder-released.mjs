// SPDX-License-Identifier: GPL-3.0-or-later
// Holds what the last release shipped of the Offlane folder's format to
// what it was: a released migration of the folder is never edited, and the
// forms and sample folders kept from a release are never changed or taken
// away. New ones may be added.
//
//   node scripts/ci/folder-released.mjs tag     prints the newest release's
//                                               tag, or nothing
//   node scripts/ci/folder-released.mjs check   fetches that release and
//                                               compares
//
// The tags are read from `origin`, and the release is fetched from there
// with its tree only. With no release yet, there is nothing to compare.
//
// Runs with Node alone: it imports nothing outside Node and its own folder.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { newestTag } from './release-version.mjs';

/** What a release's commit fixes for good, from the repository's root. */
export const RELEASED_PATHS = [
  'src/folder/migrations',
  'tests/fixtures/folder/kept',
];

/** The list of migrations, which grows by one with each new migration: it
 *  may change, while each migration's own file may not. */
export const MIGRATION_LIST = 'src/folder/migrations/index.ts';

/**
 * The files a release had that are now changed or gone, from what
 * `git diff --name-status --no-renames <release> HEAD` printed: one line
 * each, its status, a tab, and its path. Files added since are allowed, and
 * so is a change to the list of migrations.
 */
export const changedSinceRelease = (nameStatus) =>
  nameStatus
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf('\t');
      return { status: line.slice(0, tab), file: line.slice(tab + 1) };
    })
    .filter(({ status, file }) => status !== 'A' && file !== MIGRATION_LIST)
    .map(({ status, file }) =>
      status === 'D' ? `${file} was taken away` : `${file} was changed`,
    );

/** The tags `origin` has, from `git ls-remote --tags` output. */
export const tagsOf = (lsRemote) =>
  lsRemote
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\t')[1] ?? '')
    .filter((ref) => ref.startsWith('refs/tags/') && !ref.endsWith('^{}'))
    .map((ref) => ref.slice('refs/tags/'.length));

const git = (args) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

/** The newest release's tag on `origin`, or null. */
export const releasedTag = (run = git) =>
  newestTag(tagsOf(run(['ls-remote', '--tags', 'origin', 'v*'])));

/** What the release `tag`, fetched already, had and no longer has as it
 *  was. */
export const problemsSince = (tag, run = git) =>
  changedSinceRelease(
    run([
      'diff',
      '--name-status',
      '--no-renames',
      `refs/tags/${tag}`,
      'HEAD',
      '--',
      ...RELEASED_PATHS,
    ]),
  );

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [command] = process.argv.slice(2);
  try {
    const tag = releasedTag();
    if (command === 'tag') {
      if (tag) console.log(tag);
    } else if (command === 'check') {
      if (!tag) {
        console.log('No release yet: nothing of the folder’s format to keep.');
      } else {
        git([
          'fetch',
          '--quiet',
          '--no-tags',
          '--depth=1',
          'origin',
          `+refs/tags/${tag}:refs/tags/${tag}`,
        ]);
        const problems = problemsSince(tag);
        if (problems.length > 0) {
          console.error(
            `What ${tag} released of the folder’s format can’t change:`,
          );
          for (const problem of problems) console.error(`  ${problem}`);
          process.exitCode = 1;
        } else {
          console.log(
            `What ${tag} released of the folder’s format is as it was.`,
          );
        }
      }
    } else {
      console.error('Use: folder-released.mjs tag | check');
      process.exitCode = 2;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
