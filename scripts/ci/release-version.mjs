// SPDX-License-Identifier: GPL-3.0-or-later
// Decides whether a version may be released, before the Prepare release
// workflow spends anything on it, and afterwards which files its commit may
// change.
//
//   node scripts/ci/release-version.mjs check <version>
//   node scripts/ci/release-version.mjs changes <path>...
//
// `check` refuses a version that isn't a plain X.Y.Z, whose tag or GitHub
// release exists already, or that isn't above both the newest vX.Y.Z tag
// and the package's own version: a release only ever moves forward. It
// reads the notes for the commit from RELEASE_NOTES and refuses notes that
// are empty or don't fit on the commit's first line. It reads the tags and
// releases through `gh` (which needs GH_TOKEN) and GITHUB_REPOSITORY, and
// the package's version from ./package.json. On success it prints the tag.
//
// `changes` is given the files the prepared tree changed and refuses any
// outside what a version commit holds: the package's version and the
// launcher fixtures recorded with it. Anything else would mean main itself
// wasn't as its checks expect, and is never committed by a robot.
//
// Runs with Node alone: it imports nothing outside Node.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** A plain version: three numbers without leading zeros, nothing else. A
 *  pre-release or build suffix isn't accepted, so that "above" is never in
 *  doubt and the tag is always one `v*` the release workflow takes. */
const VERSION = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;

/** The longest the notes may be. With "Version X.Y.Z: " in front they still
 *  read as a commit's first line. */
export const NOTES_MAX = 100;

/** The files a version commit may change. */
const VERSION_FILES = new Set(['package.json', 'package-lock.json']);
const FIXTURES = 'tests/fixtures/launcher/';

/**
 * A version's three numbers, or null when it isn't a plain X.Y.Z.
 *
 * @param {string} text
 * @returns {[number, number, number] | null}
 */
export const parseVersion = (text) => {
  const match = VERSION.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
};

/**
 * Below zero when `a` comes before `b`, zero when they are the same, above
 * zero when it comes after.
 *
 * @param {[number, number, number]} a
 * @param {[number, number, number]} b
 */
export const compareVersions = (a, b) =>
  a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/**
 * The newest of the tags shaped vX.Y.Z, or null when there is none. Tags of
 * any other shape are not releases and are passed over.
 *
 * @param {string[]} tags
 * @returns {string | null}
 */
export const newestTag = (tags) => {
  let newest = null;
  let newestVersion = null;
  for (const tag of tags) {
    const version = tag.startsWith('v') ? parseVersion(tag.slice(1)) : null;
    if (!version) continue;
    if (!newestVersion || compareVersions(version, newestVersion) > 0) {
      newest = tag;
      newestVersion = version;
    }
  }
  return newest;
};

/**
 * What stands in the way of releasing `version`, as plain sentences; empty
 * when nothing does.
 *
 * @param {{
 *   version: string,
 *   notes: string,
 *   tags: string[],
 *   releases: string[],
 *   packageVersion: string,
 * }} given
 * @returns {string[]}
 */
export const problemsWith = ({
  version,
  notes,
  tags,
  releases,
  packageVersion,
}) => {
  const problems = [];
  const parsed = parseVersion(version);
  if (!parsed) {
    problems.push(
      `The version "${version}" isn't three numbers such as 1.4.0, with nothing else.`,
    );
  } else {
    const tag = `v${version}`;
    if (tags.includes(tag)) problems.push(`The tag ${tag} exists already.`);
    if (releases.includes(tag)) {
      problems.push(`A release ${tag} exists already.`);
    }
    const newest = newestTag(tags);
    if (newest && compareVersions(parsed, parseVersion(newest.slice(1))) <= 0) {
      problems.push(`${version} isn't above the newest tag, ${newest}.`);
    }
    const current = parseVersion(packageVersion);
    if (!current) {
      problems.push(
        `The package's version on main, "${packageVersion}", isn't three numbers.`,
      );
    } else if (compareVersions(parsed, current) <= 0) {
      problems.push(
        `${version} isn't above the package's version on main, ${packageVersion}.`,
      );
    }
  }
  if (!notes.trim()) {
    problems.push('The notes are empty.');
  } else if (/[\r\n]/.test(notes)) {
    problems.push('The notes must be one line.');
  } else if (notes !== notes.trim()) {
    problems.push('The notes start or end with a space.');
  } else if (notes.length > NOTES_MAX) {
    problems.push(`The notes are longer than ${NOTES_MAX} characters.`);
  } else if (/[\p{Cc}]/u.test(notes)) {
    problems.push('The notes hold a control character.');
  }
  return problems;
};

/**
 * The changed files a version commit may not hold.
 *
 * @param {string[]} paths
 * @returns {string[]}
 */
export const unexpectedChanges = (paths) =>
  paths.filter(
    (file) =>
      !VERSION_FILES.has(file) &&
      !(
        file.startsWith(FIXTURES) && !file.slice(FIXTURES.length).includes('..')
      ),
  );

/**
 * The repository's tag names and release tag names, from GitHub.
 *
 * @param {string} repository owner/name
 * @param {(args: string[]) => string} gh
 */
export const tagsAndReleases = (repository, gh) => {
  const lines = (text) => text.split('\n').filter(Boolean);
  // Every tag whose name starts with v; the API answers with an empty list
  // when there is none.
  const tags = lines(
    gh([
      'api',
      '--paginate',
      `repos/${repository}/git/matching-refs/tags/v`,
      '--jq',
      '.[].ref',
    ]),
  ).map((ref) => ref.replace(/^refs\/tags\//, ''));
  // Drafts too: their tags may not exist yet, but their names are taken.
  const releases = lines(
    gh([
      'api',
      '--paginate',
      `repos/${repository}/releases?per_page=100`,
      '--jq',
      '.[].tag_name',
    ]),
  );
  return { tags, releases };
};

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'check' && rest.length === 1) {
    const repository = process.env.GITHUB_REPOSITORY;
    if (!repository) {
      console.error('GITHUB_REPOSITORY isn’t set.');
      process.exit(2);
    }
    const gh = (args) =>
      execFileSync('gh', args, {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      });
    let found;
    let packageVersion;
    try {
      found = tagsAndReleases(repository, gh);
      packageVersion = String(
        JSON.parse(readFileSync('package.json', 'utf8')).version,
      );
    } catch (error) {
      console.error(`The tags and releases couldn’t be read: ${error.message}`);
      process.exit(1);
    }
    const problems = problemsWith({
      version: rest[0],
      notes: process.env.RELEASE_NOTES ?? '',
      packageVersion,
      ...found,
    });
    if (problems.length > 0) {
      for (const problem of problems) console.error(problem);
      process.exit(1);
    }
    console.log(`v${rest[0]}`);
  } else if (command === 'changes') {
    const unexpected = unexpectedChanges(rest);
    if (unexpected.length > 0) {
      console.error(
        'Preparing the release changed files a version commit never holds:',
      );
      for (const file of unexpected) console.error(`  ${file}`);
      process.exit(1);
    }
  } else {
    console.error(
      'Usage: node scripts/ci/release-version.mjs check <version>\n' +
        '       node scripts/ci/release-version.mjs changes <path>...',
    );
    process.exit(2);
  }
}
