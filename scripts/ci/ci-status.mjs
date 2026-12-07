// SPDX-License-Identifier: GPL-3.0-or-later
// Publishes the results of a ci/ branch's checks as plain files, on the
// branch `ci-status` of this repository, so that anything able to read a
// file of a public repository can learn how a ci/ branch did without
// calling GitHub's API:
//
// - `<id>.json`: the commit, each workflow's result, the overall result,
//   the time, and whether there is a log to read. `<id>` is the branch's
//   name after `ci/`.
// - `<id>.log`: only when something failed. Its first line is the full id
//   of the commit the results are for, alone on the line; the failing
//   steps' log follows, the last 200 lines of each job. The two files are
//   fetched one by one, and a cache may answer for either, so a reader
//   compares that line with the json's commit: a log that names another
//   commit is a stale one, not this result's.
//
// Everything in them is already public in the runs' own pages. Even so,
// like every commit made on a runner, this one is scanned for secrets
// before it is made: gitleaks reads each file's text. A log it flags is
// left out, and the json says so, so a reader doesn't wait for a log that
// will never come. When the json itself is flagged, or gitleaks is missing
// or can't run, nothing is written and the script fails.
//
//   node scripts/ci/ci-status.mjs <branch> <commit>
//
// The CI status workflow runs it each time a workflow finishes on a ci/
// branch. It gathers every run for the commit and writes nothing while one
// is still going: the run that finishes last writes the files. It also
// writes nothing for a commit that is no longer the branch's tip, so an
// older push's late result never replaces a newer one's.
//
// It reads GITHUB_REPOSITORY (owner/name), asks GitHub through `gh` (which
// needs GH_TOKEN), scans with `gitleaks` (which must be on the PATH), and
// uses the checkout it runs in, and its `origin`, to push. The `ci-status` branch always holds one commit: each update
// replaces it, and tries again when another run got there first. Files of
// ci/ branches that no longer exist are dropped on the way, so the branch
// stays small. Runs with Node alone: it imports nothing outside Node.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** The branch the files are published on. */
export const STATUS_BRANCH = 'ci-status';

/** How many lines of each failed job's log are kept. */
export const LOG_LINES = 200;

/** What gitleaks exits with when it found something. It is asked for a
 *  code of its own, because its usual one is also what a plain error
 *  gives, and an error must never be read as "found" or as "clean". */
const FOUND = 3;

/** A ci/ branch's name: the prefix and ten hex digits, nothing else. The id
 *  becomes a file name, so no other shape is ever accepted. */
const CI_BRANCH = /^ci\/([0-9a-f]{10})$/;
/** A full commit id. */
const COMMIT = /^[0-9a-f]{40}$/;
/** A file this script owns on the status branch. Anything else there is
 *  left alone. */
const STATUS_FILE = /^([0-9a-f]{10})\.(?:json|log)$/;

/**
 * The id of a ci/ branch, or null for any other branch.
 *
 * @param {string} branch
 * @returns {string | null}
 */
export const idOf = (branch) => CI_BRANCH.exec(branch)?.[1] ?? null;

/**
 * The runs of one commit on one branch, oldest first, from GitHub's answer
 * to "the runs with this head commit". Runs of the same commit on another
 * branch, or from a fork that used the same branch name, are not this
 * branch's.
 *
 * @param {{ workflow_runs?: any[] }} answer
 * @param {{ repository: string, branch: string, commit: string }} of
 */
export const runsOf = (answer, { repository, branch, commit }) =>
  (answer.workflow_runs ?? [])
    .filter(
      (run) =>
        run.head_sha === commit &&
        run.head_branch === branch &&
        run.event === 'push' &&
        (run.head_repository?.full_name ?? repository) === repository,
    )
    .toSorted((a, b) => a.id - b.id);

/**
 * What `<id>.json` holds, or null when there is nothing to say yet: no run
 * at all, or one that is still going. The result is `success` only when
 * every run finished with success; cancelled, timed out and failed all
 * count as `failure`. The time is the last run's own, so the same answers
 * always give the same file.
 *
 * @param {{ branch: string, commit: string, runs: any[] }} of
 */
export const statusOf = ({ branch, commit, runs }) => {
  if (runs.length === 0 || runs.some((run) => run.status !== 'completed'))
    return null;
  return {
    branch,
    commit,
    result: runs.every((run) => run.conclusion === 'success')
      ? 'success'
      : 'failure',
    time: runs
      .map((run) => run.updated_at)
      .toSorted()
      .at(-1),
    workflows: runs.map((run) => ({
      name: run.name,
      result: run.conclusion,
      url: run.html_url,
    })),
  };
};

/**
 * The last lines of each job in a failed run's log. `gh run view
 * --log-failed` starts every line with the job's name and a tab, and that
 * is what tells jobs apart; their order is kept.
 *
 * @param {string} log
 * @param {number} [keep]
 * @returns {string}
 */
export const lastLines = (log, keep = LOG_LINES) => {
  /** @type {Map<string, string[]>} */
  const jobs = new Map();
  for (const line of log.split('\n')) {
    if (line === '') continue;
    const job = line.split('\t', 1)[0];
    if (!jobs.has(job)) jobs.set(job, []);
    jobs.get(job).push(line);
  }
  return [...jobs.values()].flatMap((lines) => lines.slice(-keep)).join('\n');
};

/**
 * What `<id>.log` holds after its first line, the commit, which `report`
 * puts in front: for each run that didn't succeed, a line naming it
 * and the end of its failing steps' log. A run with no such log (a
 * cancelled one, say) still gets its line, so the file names every run
 * that needs a look.
 *
 * @param {any[]} runs
 * @param {(run: any) => string} failedLog Throws when there is none.
 */
export const logOf = (runs, failedLog) =>
  runs
    .filter((run) => run.conclusion !== 'success')
    .map((run) => {
      let lines = '';
      try {
        lines = lastLines(failedLog(run));
      } catch {
        // Said below, in the file itself.
      }
      const head = `== ${run.name}: ${run.conclusion} (${run.html_url})`;
      return `${head}\n${lines || 'No log of failing steps for this run.'}\n`;
    })
    .join('\n');

/**
 * A scanner: given a text, says whether gitleaks finds a secret in it. The
 * text goes in on standard input, so it is never a file anywhere; what
 * gitleaks prints is dropped, so a finding is not repeated in this run's
 * own log. It throws when gitleaks is missing or stops for any other
 * reason: a text that could not be scanned is not a clean one.
 *
 * @param {string} [program] For tests: a stand-in for gitleaks.
 * @returns {(text: string) => boolean}
 */
export const scannerOf =
  (program = 'gitleaks') =>
  (text) => {
    try {
      execFileSync(
        program,
        [
          'stdin',
          '--redact',
          '--no-banner',
          '--log-level',
          'error',
          '--exit-code',
          String(FOUND),
        ],
        { input: text, stdio: ['pipe', 'ignore', 'ignore'] },
      );
      return false;
    } catch (error) {
      if (error.status === FOUND) return true;
      throw new Error(
        error.code === 'ENOENT'
          ? "gitleaks isn't installed, so the files can't be scanned for secrets: nothing written."
          : 'gitleaks could not scan the files for secrets: nothing written.',
      );
    }
  };

/**
 * Puts the files on the status branch of `origin`, as one commit that
 * replaces the branch's previous one. The work is done in an index of its
 * own, so the checkout's files and index are never touched. When the
 * branch moved since it was read (another run got there first) the push is
 * refused and the whole thing is done again on what is there now.
 *
 * `live` is the ids whose ci/ branch still exists: other ids' files are
 * dropped. A null `log` removes the id's old log, so a branch that turned
 * green doesn't keep saying why it was red.
 *
 * It scans nothing itself: `report`, its only caller, hands it texts that
 * were scanned.
 *
 * @param {{
 *   cwd: string,
 *   id: string,
 *   json: string,
 *   log: string | null,
 *   live: Set<string>,
 *   tries?: number,
 *   beforePush?: () => void,
 * }} what `beforePush` is for tests: it stands in for the other run.
 */
const publish = ({ cwd, id, json, log, live, tries = 5, beforePush }) => {
  const scratch = mkdtempSync(path.join(tmpdir(), 'ci-status-'));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(scratch, 'index') };
  /** @param {string[]} args @param {string} [input] */
  const git = (args, input) =>
    execFileSync('git', args, { cwd, env, input, encoding: 'utf8' }).trim();
  const ref = `refs/heads/${STATUS_BRANCH}`;
  try {
    for (let attempt = 1; ; attempt += 1) {
      const there = git(['ls-remote', 'origin', ref]).split('\t')[0];
      if (there) {
        git(['fetch', '--quiet', '--depth=1', 'origin', ref]);
        git(['read-tree', 'FETCH_HEAD']);
      } else {
        git(['read-tree', '--empty']);
      }
      for (const name of git(['ls-files']).split('\n')) {
        const owner = STATUS_FILE.exec(name)?.[1];
        const stale = name === `${id}.log` && log === null;
        if (owner && (stale || (owner !== id && !live.has(owner)))) {
          git(['update-index', '--force-remove', name]);
        }
      }
      for (const [name, text] of [
        [`${id}.json`, json],
        [`${id}.log`, log],
      ]) {
        if (text === null) continue;
        const blob = git(['hash-object', '-w', '--stdin'], text);
        git(['update-index', '--add', '--cacheinfo', `100644,${blob},${name}`]);
      }
      const commit = git([
        'commit-tree',
        git(['write-tree']),
        '-m',
        'Results of ci/ branches',
      ]);
      beforePush?.();
      try {
        // An empty expected value means "only if the branch isn't there".
        git([
          'push',
          '--quiet',
          `--force-with-lease=${ref}:${there}`,
          'origin',
          `${commit}:${ref}`,
        ]);
        return;
      } catch (error) {
        if (attempt >= tries) throw error;
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

/**
 * The whole job for one finished workflow. Returns a line saying what was
 * done, or why nothing was.
 *
 * @param {{
 *   repository: string,
 *   branch: string,
 *   commit: string,
 *   cwd: string,
 *   gh: (args: string[]) => string,
 *   scan: (text: string) => boolean,
 *   beforePush?: () => void,
 * }} what `gh` runs GitHub's CLI and gives back what it printed; `scan`
 *   says whether a text holds a secret, and throws when it can't tell.
 * @returns {string}
 */
export const report = ({
  repository,
  branch,
  commit,
  cwd,
  gh,
  scan,
  beforePush,
}) => {
  const id = idOf(branch);
  if (!id) return `${branch} isn't a ci/ branch: nothing written.`;
  if (!COMMIT.test(commit))
    throw new Error('The commit must be a full commit id.');

  /** @type {Map<string, string>} */
  const tips = new Map();
  const heads = execFileSync(
    'git',
    ['ls-remote', 'origin', 'refs/heads/ci/*'],
    {
      cwd,
      encoding: 'utf8',
    },
  );
  for (const line of heads.split('\n')) {
    const [tip, ref] = line.split('\t');
    const live = ref && idOf(ref.replace('refs/heads/', ''));
    if (live) tips.set(live, tip);
  }
  if (tips.get(id) !== commit) {
    return `${branch} is no longer at ${commit.slice(0, 10)}: nothing written.`;
  }

  const answer = JSON.parse(
    gh([
      'api',
      `repos/${repository}/actions/runs?head_sha=${commit}&per_page=100`,
    ]),
  );
  const runs = runsOf(answer, { repository, branch, commit });
  const status = statusOf({ branch, commit, runs });
  if (!status) {
    return runs.length === 0
      ? `No run for ${commit.slice(0, 10)}: nothing written.`
      : 'A run for this commit is still going: nothing written.';
  }
  // The log starts with the commit it is for, alone on its line, so that a
  // reader who got the json and the log separately can tell an old log
  // from this one.
  const failedLog =
    status.result === 'success'
      ? null
      : `${commit}\n${logOf(runs, (run) =>
          gh([
            'run',
            'view',
            String(run.id),
            '--repo',
            repository,
            '--log-failed',
          ]),
        )}`;
  // Both files are scanned before anything is committed. A flagged log is
  // left out rather than failing the whole thing: the result still gets
  // out, and the json says why no log comes with it.
  const withheld = failedLog !== null && scan(failedLog);
  const log = withheld ? null : failedLog;
  const json = `${JSON.stringify(
    {
      ...status,
      log: withheld ? 'withheld' : log === null ? 'none' : 'written',
    },
    null,
    2,
  )}\n`;
  if (scan(json)) {
    throw new Error(
      `The secret scan flagged ${id}.json itself: nothing written.`,
    );
  }
  publish({
    cwd,
    id,
    json,
    log,
    live: new Set(tips.keys()),
    beforePush,
  });
  const wrote =
    log === null ? `${id}.json written` : `${id}.json and ${id}.log written`;
  const kept = withheld
    ? ` ${id}.log was withheld: the secret scan flagged it.`
    : '';
  return `${wrote}: ${status.result}.${kept}`;
};

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [branch, commit] = process.argv.slice(2);
  const repository = process.env.GITHUB_REPOSITORY;
  if (!branch || !commit || !repository) {
    console.error(
      'Usage: GITHUB_REPOSITORY=owner/name node scripts/ci/ci-status.mjs <branch> <commit>',
    );
    process.exit(2);
  }
  const gh = (args) =>
    execFileSync('gh', args, {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    });
  try {
    console.log(
      report({
        repository,
        branch,
        commit,
        cwd: process.cwd(),
        gh,
        scan: scannerOf(),
      }),
    );
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
