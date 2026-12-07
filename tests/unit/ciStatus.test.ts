// SPDX-License-Identifier: GPL-3.0-or-later
// The files that say how a ci/ branch's checks went: what they hold for
// each mix of finished, failed and still-running workflows, and how they
// reach the status branch. GitHub's answers here are saved ones, cut down
// to the fields that are read; the remote is a throwaway repository in a
// temporary folder; the secret scanner is a small stand-in program.
// Nothing here talks to GitHub.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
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
  LOG_LINES,
  STATUS_BRANCH,
  idOf,
  lastLines,
  logOf,
  report,
  runsOf,
  scannerOf,
  statusOf,
} from '../../scripts/ci/ci-status.mjs';

const root = path.resolve(__dirname, '..', '..');
const script = path.join(root, 'scripts', 'ci', 'ci-status.mjs');

// Git as the workflow's runner has it: a name to commit with, and nothing
// of this machine's own settings.
Object.assign(process.env, {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
});

const REPOSITORY = 'example/app';
const ID = '3fa91c0b2e';
const BRANCH = `ci/${ID}`;
const OTHER = '0123456789';

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const folder = () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'ci-status-test-')));
  dirs.push(dir);
  return dir;
};

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/** A remote with `main` and the given ci/ branches, each one commit above
 *  it, and a checkout of `main` beside it, as the workflow has. */
const remoteWith = (...branches: string[]) => {
  const dir = folder();
  const origin = path.join(dir, 'origin.git');
  const seed = path.join(dir, 'seed');
  const checkout = path.join(dir, 'checkout');
  git(dir, 'init', '--quiet', '--bare', '-b', 'main', origin);
  git(dir, 'init', '--quiet', '-b', 'main', seed);
  git(seed, 'commit', '--quiet', '--allow-empty', '-m', 'First');
  git(seed, 'push', '--quiet', origin, 'main');
  const tips: Record<string, string> = {};
  for (const branch of branches) {
    git(seed, 'checkout', '--quiet', '-b', branch, 'main');
    git(seed, 'commit', '--quiet', '--allow-empty', '-m', `Work on ${branch}`);
    git(seed, 'push', '--quiet', origin, branch);
    tips[branch] = git(seed, 'rev-parse', 'HEAD');
  }
  git(dir, 'clone', '--quiet', origin, checkout);
  return { origin, seed, checkout, tips };
};

/** The status branch's file names, or null when the branch isn't there. */
const published = (origin: string) => {
  try {
    return git(origin, 'ls-tree', '--name-only', STATUS_BRANCH)
      .split('\n')
      .toSorted();
  } catch {
    return null;
  }
};
const fileOf = (origin: string, name: string) =>
  git(origin, 'show', `${STATUS_BRANCH}:${name}`);
const commitsOn = (origin: string) =>
  Number(git(origin, 'rev-list', '--count', STATUS_BRANCH));

/** One run as GitHub lists it. */
const run = (
  commit: string,
  name: string,
  id: number,
  conclusion: string | null,
  more: Record<string, unknown> = {},
) => ({
  id,
  name,
  head_branch: BRANCH,
  head_sha: commit,
  event: 'push',
  status: conclusion === null ? 'in_progress' : 'completed',
  conclusion,
  html_url: `https://github.com/${REPOSITORY}/actions/runs/${id}`,
  updated_at: `2026-01-02T03:04:${String(id % 60).padStart(2, '0')}Z`,
  head_repository: { full_name: REPOSITORY },
  ...more,
});

/** A stand-in for GitHub's CLI that answers from saved runs and logs, and
 *  remembers what it was asked. */
const ghWith = (runs: unknown[], logs: Record<number, string> = {}) => {
  const asked: string[][] = [];
  const gh = (args: string[]) => {
    asked.push(args);
    if (args[0] === 'api')
      return JSON.stringify({ total_count: runs.length, workflow_runs: runs });
    const log = logs[Number(args[2])];
    if (log === undefined) throw new Error('no log');
    return log;
  };
  return { gh, asked };
};

/** What the stand-in scanner takes for a secret. */
const FLAGGED = 'FLAGGED-BY-THE-STAND-IN';

/** A stand-in for gitleaks: a program that reads its standard input as
 *  gitleaks is asked to, and exits with the asked-for code when the text
 *  holds `flags`, with `otherwise` when it doesn't. Returns its folder,
 *  which can go on the PATH. */
const fakeGitleaks = (flags = FLAGGED, otherwise = 0) => {
  const bin = path.join(folder(), 'bin');
  mkdirSync(bin);
  writeFileSync(
    path.join(bin, 'gitleaks'),
    [
      '#!/bin/sh',
      '[ "$1" = stdin ] || exit 1',
      'found=1',
      'while [ $# -gt 0 ]; do',
      '  [ "$1" = --exit-code ] && found="$2"',
      '  shift',
      'done',
      `if grep -q -e '${flags}'; then exit "$found"; fi`,
      `exit ${otherwise}`,
      '',
    ].join('\n'),
  );
  chmodSync(path.join(bin, 'gitleaks'), 0o755);
  return bin;
};
const scanWith = (bin: string) => scannerOf(path.join(bin, 'gitleaks'));

/** A job's failing log as `gh run view --log-failed` prints it. */
const logLines = (job: string, count: number) =>
  Array.from(
    { length: count },
    (_, i) => `${job}\tUnit tests\tline ${i + 1}`,
  ).join('\n');

describe('which branches and runs count', () => {
  test('only ci/ and ten hex digits is a ci/ branch', () => {
    assert.equal(idOf(BRANCH), ID);
    for (const not of [
      'main',
      'ci/',
      'ci/3fa91c0b2',
      'ci/3FA91C0B2E',
      `ci/${ID}/x`,
      `x/ci/${ID}`,
    ]) {
      assert.equal(idOf(not), null, not);
    }
    assert.equal(idOf(`ci/../${ID}`), null);
  });

  test("another branch's, another commit's and a fork's runs are left out", () => {
    const commit = 'a'.repeat(40);
    const answer = {
      workflow_runs: [
        run(commit, 'Native', 2, 'success'),
        run(commit, 'Checks', 1, 'success'),
        run(commit, 'Checks', 3, 'failure', { head_branch: 'other' }),
        run('b'.repeat(40), 'Checks', 4, 'failure'),
        run(commit, 'Checks', 5, 'failure', {
          head_repository: { full_name: 'someone/app' },
        }),
        run(commit, 'Checks', 6, 'failure', { event: 'pull_request' }),
      ],
    };
    const runs = runsOf(answer, {
      repository: REPOSITORY,
      branch: BRANCH,
      commit,
    });
    assert.deepEqual(
      runs.map((r) => r.id),
      [1, 2],
    );
  });
});

describe('what the status says', () => {
  const commit = 'a'.repeat(40);
  const of = (runs: unknown[]) => statusOf({ branch: BRANCH, commit, runs });

  test('every run green is success', () => {
    assert.deepEqual(of([run(commit, 'Checks', 1, 'success')]), {
      branch: BRANCH,
      commit,
      result: 'success',
      time: '2026-01-02T03:04:01Z',
      workflows: [
        {
          name: 'Checks',
          result: 'success',
          url: `https://github.com/${REPOSITORY}/actions/runs/1`,
        },
      ],
    });
  });

  test('failed, cancelled and timed out are all failure', () => {
    for (const conclusion of ['failure', 'cancelled', 'timed_out', 'skipped']) {
      const status = of([
        run(commit, 'Checks', 1, 'success'),
        run(commit, 'Native', 2, conclusion),
      ]);
      assert.equal(status?.result, 'failure', conclusion);
      assert.equal(status?.workflows[1].result, conclusion);
      assert.equal(status?.time, '2026-01-02T03:04:02Z');
    }
  });

  test('nothing to say with no run, or while one is going or queued', () => {
    assert.equal(of([]), null);
    assert.equal(
      of([run(commit, 'Checks', 1, 'success'), run(commit, 'Native', 2, null)]),
      null,
    );
    assert.equal(
      of([run(commit, 'Checks', 1, null, { status: 'queued' })]),
      null,
    );
  });
});

describe('what the log holds', () => {
  test('the last lines of each job, in order', () => {
    const log = `${logLines('checks', LOG_LINES + 50)}\n${logLines('build', 3)}\n`;
    const lines = lastLines(log).split('\n');
    assert.equal(lines.length, LOG_LINES + 3);
    assert.equal(lines[0], 'checks\tUnit tests\tline 51');
    assert.equal(
      lines[LOG_LINES - 1],
      `checks\tUnit tests\tline ${LOG_LINES + 50}`,
    );
    assert.equal(lines.at(-1), 'build\tUnit tests\tline 3');
  });

  test('each run that did not succeed is named, with or without a log', () => {
    const commit = 'a'.repeat(40);
    const runs = [
      run(commit, 'Checks', 1, 'failure'),
      run(commit, 'Native', 2, 'success'),
      run(commit, 'Build', 3, 'cancelled'),
    ];
    const { gh } = ghWith(runs, { 1: logLines('checks', 2) });
    const log = logOf(runs, (r) => gh(['run', 'view', String(r.id)]));
    assert.equal(
      log,
      [
        `== Checks: failure (https://github.com/${REPOSITORY}/actions/runs/1)`,
        'checks\tUnit tests\tline 1',
        'checks\tUnit tests\tline 2',
        '',
        `== Build: cancelled (https://github.com/${REPOSITORY}/actions/runs/3)`,
        'No log of failing steps for this run.',
        '',
      ].join('\n'),
    );
  });
});

describe('what reaches the status branch', () => {
  const clean = scanWith(fakeGitleaks());
  const told = (
    at: ReturnType<typeof remoteWith>,
    runs: unknown[],
    logs: Record<number, string> = {},
    more: {
      commit?: string;
      beforePush?: () => void;
      scan?: (text: string) => boolean;
    } = {},
  ) => {
    const { gh, asked } = ghWith(runs, logs);
    const said = report({
      repository: REPOSITORY,
      branch: BRANCH,
      commit: more.commit ?? at.tips[BRANCH],
      cwd: at.checkout,
      gh,
      scan: more.scan ?? clean,
      beforePush: more.beforePush,
    });
    return { said, asked };
  };

  test('all green: the json alone', () => {
    const at = remoteWith(BRANCH);
    const commit = at.tips[BRANCH];
    const { said, asked } = told(at, [run(commit, 'Checks', 1, 'success')]);
    assert.equal(said, `${ID}.json written: success.`);
    assert.deepEqual(published(at.origin), [`${ID}.json`]);
    const status = JSON.parse(fileOf(at.origin, `${ID}.json`));
    assert.equal(status.commit, commit);
    assert.equal(status.result, 'success');
    assert.equal(status.log, 'none');
    assert.deepEqual(asked, [
      [
        'api',
        `repos/${REPOSITORY}/actions/runs?head_sha=${commit}&per_page=100`,
      ],
    ]);
    // The checkout itself is as it was.
    assert.equal(git(at.checkout, 'status', '--porcelain'), '');
    assert.equal(git(at.checkout, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  });

  test('one failed: the json and the log of the failed run only', () => {
    const at = remoteWith(BRANCH);
    const commit = at.tips[BRANCH];
    const runs = [
      run(commit, 'Checks', 1, 'failure'),
      run(commit, 'Native', 2, 'success'),
    ];
    const { said, asked } = told(at, runs, {
      1: logLines('checks', LOG_LINES + 5),
    });
    assert.equal(said, `${ID}.json and ${ID}.log written: failure.`);
    assert.deepEqual(published(at.origin), [`${ID}.json`, `${ID}.log`]);
    const status = JSON.parse(fileOf(at.origin, `${ID}.json`));
    assert.equal(status.result, 'failure');
    assert.equal(status.log, 'written');
    assert.deepEqual(
      status.workflows.map((w: { name: string; result: string }) => [
        w.name,
        w.result,
      ]),
      [
        ['Checks', 'failure'],
        ['Native', 'success'],
      ],
    );
    const log = fileOf(at.origin, `${ID}.log`).split('\n');
    // The commit alone on the first line, then the log as it always was.
    assert.equal(log.length, LOG_LINES + 2);
    assert.equal(log[0], commit);
    assert.equal(log[0], status.commit);
    assert.match(log[1], /^== Checks: failure \(/);
    assert.equal(log[2], 'checks\tUnit tests\tline 6');
    assert.deepEqual(asked[1], [
      'run',
      'view',
      '1',
      '--repo',
      REPOSITORY,
      '--log-failed',
    ]);
    assert.equal(asked.length, 2);
  });

  test('one still running: nothing written', () => {
    const at = remoteWith(BRANCH);
    const commit = at.tips[BRANCH];
    const { said } = told(at, [
      run(commit, 'Checks', 1, 'failure'),
      run(commit, 'Native', 2, null),
    ]);
    assert.match(said, /still going: nothing written/);
    assert.equal(published(at.origin), null);
  });

  test('a second workflow is waited for when it ran, and not missed when it did not', () => {
    const at = remoteWith(BRANCH);
    const commit = at.tips[BRANCH];
    told(at, [
      run(commit, 'Checks', 1, 'success'),
      run(commit, 'Native', 2, null),
    ]);
    assert.equal(published(at.origin), null);
    told(at, [
      run(commit, 'Checks', 1, 'success'),
      run(commit, 'Native', 2, 'success'),
    ]);
    const both = JSON.parse(fileOf(at.origin, `${ID}.json`));
    assert.deepEqual(
      both.workflows.map((w: { name: string }) => w.name),
      ['Checks', 'Native'],
    );

    const alone = remoteWith(BRANCH);
    told(alone, [run(alone.tips[BRANCH], 'Checks', 1, 'success')]);
    const one = JSON.parse(fileOf(alone.origin, `${ID}.json`));
    assert.equal(one.result, 'success');
    assert.deepEqual(
      one.workflows.map((w: { name: string }) => w.name),
      ['Checks'],
    );
  });

  test('no run, another branch, or a commit that is no longer the tip: nothing written', () => {
    const at = remoteWith(BRANCH);
    const old = at.tips[BRANCH];
    assert.match(told(at, []).said, /No run for/);

    git(at.seed, 'commit', '--quiet', '--allow-empty', '-m', 'More');
    git(at.seed, 'push', '--quiet', at.origin, BRANCH);
    const late = told(
      at,
      [run(old, 'Checks', 1, 'cancelled')],
      {},
      { commit: old },
    );
    assert.match(late.said, /no longer at/);
    assert.deepEqual(late.asked, []);

    const { gh, asked } = ghWith([]);
    const said = report({
      repository: REPOSITORY,
      branch: 'main',
      commit: old,
      cwd: at.checkout,
      gh,
      scan: clean,
    });
    assert.match(said, /isn't a ci\/ branch/);
    assert.deepEqual(asked, []);
    assert.equal(published(at.origin), null);
  });

  test("a new push's log names the new commit on its first line", () => {
    const at = remoteWith(BRANCH);
    const old = at.tips[BRANCH];
    told(at, [run(old, 'Checks', 1, 'failure')], { 1: logLines('checks', 1) });
    assert.equal(fileOf(at.origin, `${ID}.log`).split('\n')[0], old);

    git(at.seed, 'commit', '--quiet', '--allow-empty', '-m', 'More');
    git(at.seed, 'push', '--quiet', at.origin, BRANCH);
    const next = git(at.seed, 'rev-parse', 'HEAD');
    told(
      at,
      [run(next, 'Checks', 2, 'failure')],
      { 2: logLines('checks', 1) },
      { commit: next },
    );
    // A reader holding the new json and a cached copy of the old log sees
    // that their commits differ.
    assert.notEqual(next, old);
    assert.equal(JSON.parse(fileOf(at.origin, `${ID}.json`)).commit, next);
    assert.deepEqual(fileOf(at.origin, `${ID}.log`).split('\n'), [
      next,
      `== Checks: failure (https://github.com/${REPOSITORY}/actions/runs/2)`,
      'checks\tUnit tests\tline 1',
    ]);
  });

  test('each update replaces the one commit; green takes the old log away', () => {
    const at = remoteWith(BRANCH);
    const commit = at.tips[BRANCH];
    told(at, [run(commit, 'Checks', 1, 'failure')], {
      1: logLines('checks', 1),
    });
    assert.deepEqual(published(at.origin), [`${ID}.json`, `${ID}.log`]);
    // The same run, run again on GitHub, now green.
    told(at, [run(commit, 'Checks', 1, 'success')]);
    assert.deepEqual(published(at.origin), [`${ID}.json`]);
    assert.equal(commitsOn(at.origin), 1);
    assert.equal(
      git(at.origin, 'log', '-1', '--format=%s', STATUS_BRANCH),
      'Results of ci/ branches',
    );
  });

  test("other branches' files stay while the branch lives, and go with it", () => {
    const at = remoteWith(BRANCH, `ci/${OTHER}`);
    const commit = at.tips[BRANCH];
    // What an earlier run left: the other branch's files, a gone branch's,
    // and a file that isn't this script's.
    git(at.seed, 'checkout', '--quiet', '--orphan', STATUS_BRANCH);
    for (const name of [
      `${OTHER}.json`,
      `${OTHER}.log`,
      'ffffffffff.json',
      'ffffffffff.log',
      'NOTE',
    ]) {
      writeFileSync(path.join(at.seed, name), 'kept\n');
    }
    git(at.seed, 'add', '.');
    git(at.seed, 'commit', '--quiet', '-m', 'Earlier');
    git(at.seed, 'push', '--quiet', at.origin, STATUS_BRANCH);

    told(at, [run(commit, 'Checks', 1, 'success')]);
    assert.deepEqual(
      published(at.origin),
      [`${ID}.json`, `${OTHER}.json`, `${OTHER}.log`, 'NOTE'].toSorted(),
    );
    assert.equal(fileOf(at.origin, `${OTHER}.log`), 'kept');
    assert.equal(commitsOn(at.origin), 1);

    git(at.origin, 'update-ref', '-d', `refs/heads/ci/${OTHER}`);
    told(at, [run(commit, 'Checks', 1, 'success')]);
    assert.deepEqual(published(at.origin), [`${ID}.json`, 'NOTE'].toSorted());
  });

  test('another run got there first: tried again on what is there now', () => {
    const at = remoteWith(BRANCH, `ci/${OTHER}`);
    const commit = at.tips[BRANCH];
    let pushes = 0;
    const beforePush = () => {
      pushes += 1;
      if (pushes > 1) return;
      git(at.seed, 'checkout', '--quiet', '--orphan', STATUS_BRANCH);
      writeFileSync(path.join(at.seed, `${OTHER}.json`), 'theirs\n');
      git(at.seed, 'add', '.');
      git(at.seed, 'commit', '--quiet', '-m', 'Theirs');
      git(at.seed, 'push', '--quiet', at.origin, STATUS_BRANCH);
    };
    told(at, [run(commit, 'Checks', 1, 'success')], {}, { beforePush });
    assert.equal(pushes, 2);
    assert.deepEqual(
      published(at.origin),
      [`${ID}.json`, `${OTHER}.json`].toSorted(),
    );
    assert.equal(fileOf(at.origin, `${OTHER}.json`), 'theirs');
    assert.equal(commitsOn(at.origin), 1);
  });
});

describe('the secret scan before the commit', () => {
  const failing = (at: ReturnType<typeof remoteWith>, log: string) => {
    const runs = [run(at.tips[BRANCH], 'Checks', 1, 'failure')];
    return ghWith(runs, { 1: log }).gh;
  };
  const reported = (
    at: ReturnType<typeof remoteWith>,
    log: string,
    scan: (text: string) => boolean,
  ) =>
    report({
      repository: REPOSITORY,
      branch: BRANCH,
      commit: at.tips[BRANCH],
      cwd: at.checkout,
      gh: failing(at, log),
      scan,
    });

  test('the stand-in is asked as gitleaks is, and tells clean from flagged', () => {
    const scan = scanWith(fakeGitleaks());
    assert.equal(scan('nothing to see\n'), false);
    assert.equal(scan(`a line\n${FLAGGED}\n`), true);
  });

  test('a flagged log is left out, and the json says it was withheld', () => {
    const at = remoteWith(BRANCH);
    const said = reported(
      at,
      `checks\tUnit tests\t${FLAGGED}`,
      scanWith(fakeGitleaks()),
    );
    assert.equal(
      said,
      `${ID}.json written: failure. ${ID}.log was withheld: the secret scan flagged it.`,
    );
    assert.deepEqual(published(at.origin), [`${ID}.json`]);
    const status = JSON.parse(fileOf(at.origin, `${ID}.json`));
    assert.equal(status.result, 'failure');
    assert.equal(status.log, 'withheld');
    assert.doesNotMatch(fileOf(at.origin, `${ID}.json`), new RegExp(FLAGGED));
  });

  test('a withheld log takes the log of an earlier failure away', () => {
    const at = remoteWith(BRANCH);
    const scan = scanWith(fakeGitleaks());
    reported(at, 'checks\tUnit tests\tboom', scan);
    assert.deepEqual(published(at.origin), [`${ID}.json`, `${ID}.log`]);
    reported(at, `checks\tUnit tests\t${FLAGGED}`, scan);
    assert.deepEqual(published(at.origin), [`${ID}.json`]);
    assert.equal(commitsOn(at.origin), 1);
  });

  test('a flagged json: nothing is written, and it fails', () => {
    const at = remoteWith(BRANCH);
    // This stand-in flags a word every json holds, and no log does.
    const scan = scanWith(fakeGitleaks('"workflows"'));
    assert.throws(
      () => reported(at, 'checks\tUnit tests\tboom', scan),
      /flagged .*\.json itself: nothing written/,
    );
    assert.equal(published(at.origin), null);
  });

  test('gitleaks missing: nothing is written, and it fails', () => {
    const at = remoteWith(BRANCH);
    const scan = scannerOf(path.join(folder(), 'gitleaks'));
    assert.throws(
      () => reported(at, 'checks\tUnit tests\tboom', scan),
      /gitleaks isn't installed.*nothing written/,
    );
    assert.equal(published(at.origin), null);

    // A green result has no log, and is still not written unscanned.
    const { gh } = ghWith([run(at.tips[BRANCH], 'Checks', 1, 'success')]);
    assert.throws(
      () =>
        report({
          repository: REPOSITORY,
          branch: BRANCH,
          commit: at.tips[BRANCH],
          cwd: at.checkout,
          gh,
          scan,
        }),
      /gitleaks isn't installed/,
    );
    assert.equal(published(at.origin), null);
  });

  test('gitleaks stopping for another reason is neither clean nor flagged', () => {
    const at = remoteWith(BRANCH);
    const scan = scanWith(fakeGitleaks(FLAGGED, 1));
    assert.throws(
      () => reported(at, 'checks\tUnit tests\tboom', scan),
      /could not scan.*nothing written/,
    );
    assert.equal(published(at.origin), null);
  });
});

describe('run as the workflow runs it', () => {
  /** Runs the script with the given folders in front of the PATH. */
  const ran = (cwd: string, commit: string, ...bins: string[]) =>
    spawnSync(process.execPath, [script, BRANCH, commit], {
      cwd,
      env: {
        ...process.env,
        PATH: [...bins, process.env.PATH ?? ''].join(path.delimiter),
        GITHUB_REPOSITORY: REPOSITORY,
      },
      encoding: 'utf8',
    });
  /** A gh that knows two questions: the runs of a commit (one failed
   *  run), and a run's log (the given line). */
  const fakeGh = (commit: string, line: string) => {
    const bin = path.join(folder(), 'bin');
    mkdirSync(bin);
    const answer = path.join(bin, 'runs.json');
    writeFileSync(
      answer,
      JSON.stringify({ workflow_runs: [run(commit, 'Checks', 1, 'failure')] }),
    );
    writeFileSync(
      path.join(bin, 'gh'),
      `#!/bin/sh\nif [ "$1" = api ]; then cat "${answer}"; else printf 'checks\\tUnit tests\\t${line}\\n'; fi\n`,
    );
    chmodSync(path.join(bin, 'gh'), 0o755);
    return bin;
  };

  test('asks gh and gitleaks on the PATH and writes the files', () => {
    const at = remoteWith(BRANCH);
    const commit = at.tips[BRANCH];
    const done = ran(
      at.checkout,
      commit,
      fakeGh(commit, 'boom'),
      fakeGitleaks(),
    );
    assert.equal(done.status, 0, done.stderr);
    assert.equal(
      done.stdout.trim(),
      `${ID}.json and ${ID}.log written: failure.`,
    );
    const log = fileOf(at.origin, `${ID}.log`);
    assert.equal(log.split('\n')[0], commit);
    assert.match(log, /\nchecks\tUnit tests\tboom$/);
  });

  test('a log gitleaks flags is withheld, and the run still succeeds', () => {
    const at = remoteWith(BRANCH);
    const commit = at.tips[BRANCH];
    const done = ran(
      at.checkout,
      commit,
      fakeGh(commit, FLAGGED),
      fakeGitleaks(),
    );
    assert.equal(done.status, 0, done.stderr);
    assert.match(done.stdout, /\.log was withheld/);
    assert.doesNotMatch(done.stdout + done.stderr, new RegExp(FLAGGED));
    assert.deepEqual(published(at.origin), [`${ID}.json`]);
    assert.equal(JSON.parse(fileOf(at.origin, `${ID}.json`)).log, 'withheld');
  });

  test('a json gitleaks flags fails the run and writes nothing', () => {
    const at = remoteWith(BRANCH);
    const commit = at.tips[BRANCH];
    const done = ran(
      at.checkout,
      commit,
      fakeGh(commit, 'boom'),
      fakeGitleaks('"workflows"'),
    );
    assert.equal(done.status, 1);
    assert.match(done.stderr, /json itself: nothing written/);
    assert.equal(published(at.origin), null);
  });

  test('without a branch, a commit or a repository it stops', () => {
    const done = spawnSync(process.execPath, [script, BRANCH], {
      env: { PATH: process.env.PATH ?? '' },
      encoding: 'utf8',
    });
    assert.equal(done.status, 2);
    assert.match(done.stderr, /Usage/);
  });
});
