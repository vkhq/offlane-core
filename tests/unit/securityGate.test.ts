// SPDX-License-Identifier: GPL-3.0-or-later
// The security gate: how it reads each scanner's SARIF, which findings stop
// a branch and which are only listed, what it makes of waivers, how it
// works out what a branch changed, and how it fails as a program. The SARIF
// here is cut down to the fields that are read, in each scanner's own
// shape; the repositories are throwaway ones in a temporary folder.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, describe, test } from 'node:test';

import {
  cell,
  changedFiles,
  findingsOf,
  judge,
  relativeFile,
  summary,
  waives,
  waiversOf,
} from '../../scripts/ci/security-gate.mjs';

const root = path.resolve(__dirname, '..', '..');
const script = path.join(root, 'scripts', 'ci', 'security-gate.mjs');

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

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
const folder = () => {
  const dir = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'security-gate-test-')),
  );
  dirs.push(dir);
  return dir;
};

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/** Writes `text` to `file` under `dir`, making its folders. */
const put = (dir: string, file: string, text: string) => {
  mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  writeFileSync(path.join(dir, file), text);
};

type Result = {
  rule: string;
  file: string;
  line?: number;
  text?: string;
  /** Silenced by a comment in the code, as SARIF marks it. */
  silenced?: boolean;
};

/** Semgrep's SARIF: rules on the driver, each with its level. */
const semgrep = (
  rules: Record<string, 'error' | 'warning' | 'note'>,
  results: Result[],
) => {
  const ids = Object.keys(rules);
  return JSON.stringify({
    runs: [
      {
        tool: {
          driver: {
            name: 'Semgrep OSS',
            rules: ids.map((id) => ({
              id,
              defaultConfiguration: { level: rules[id] },
            })),
          },
        },
        results: results.map((each) => ({
          ruleId: each.rule,
          message: { text: each.text ?? 'found' },
          ...(each.silenced ? { suppressions: [{ kind: 'inSource' }] } : {}),
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: each.file, uriBaseId: '%SRCROOT%' },
                region: { startLine: each.line ?? 1 },
              },
            },
          ],
        })),
      },
    ],
  });
};

/** CodeQL's SARIF: the queries' rules under their pack, pointed at by
 *  toolComponent and index, with a security-severity on security queries. */
const codeql = (rules: Record<string, string | null>, results: Result[]) => {
  const ids = Object.keys(rules);
  return JSON.stringify({
    runs: [
      {
        tool: {
          driver: { name: 'CodeQL', rules: [] },
          extensions: [
            {
              name: 'codeql/javascript-queries',
              rules: ids.map((id) => ({
                id,
                properties:
                  rules[id] === null ? {} : { 'security-severity': rules[id] },
              })),
            },
          ],
        },
        results: results.map((each) => ({
          ruleId: each.rule,
          rule: {
            id: each.rule,
            index: ids.indexOf(each.rule),
            toolComponent: { index: 0 },
          },
          message: { text: each.text ?? 'found' },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: each.file, uriBaseId: '%SRCROOT%' },
                region: { startLine: each.line ?? 1 },
              },
            },
          ],
        })),
      },
    ],
  });
};

/** OSV-Scanner's SARIF: one rule per advisory, one result per advisory on
 *  a package version, and the lockfile named by a file: URL to the
 *  checkout. An advisory is given its severity, or its severity and the
 *  package it is on (`example@1.0.0` when none is given). */
const osv = (
  checkout: string,
  advisories: Record<string, string | [string, string]>,
) =>
  JSON.stringify({
    runs: [
      {
        tool: {
          driver: {
            name: 'osv-scanner',
            rules: Object.entries(advisories).map(([id, given]) => ({
              id,
              properties: {
                'security-severity': Array.isArray(given) ? given[0] : given,
              },
            })),
          },
        },
        results: Object.entries(advisories).map(([id, given], index) => ({
          ruleId: id,
          ruleIndex: index,
          level: 'warning',
          message: {
            text: `Package '${Array.isArray(given) ? given[1] : 'example@1.0.0'}' is vulnerable to '${id}' (also known as 'GHSA-${index}').`,
          },
          locations: [
            {
              physicalLocation: {
                artifactLocation: {
                  uri: pathToFileURL(path.join(checkout, 'package-lock.json'))
                    .href,
                },
              },
            },
          ],
        })),
      },
    ],
  });

/** The findings of a SARIF text, failing the test if it wasn't read. */
const read = (tool: string, text: string, checkout = '/work/app') => {
  const result = findingsOf(tool, text, checkout);
  if ('error' in result) assert.fail(result.error);
  return result.findings;
};

describe('findingsOf', () => {
  test("takes Semgrep's ERROR as high, from the rule's level", () => {
    const found = read(
      'semgrep',
      semgrep(
        { 'github.semgrep.dynamic-code': 'error', 'js.audit.log': 'warning' },
        [
          { rule: 'github.semgrep.dynamic-code', file: 'src/a.ts', line: 3 },
          { rule: 'js.audit.log', file: 'src/b.ts' },
        ],
      ),
    );
    assert.deepEqual(
      found.map(({ rule, file, line, high }) => ({ rule, file, line, high })),
      [
        {
          rule: 'github.semgrep.dynamic-code',
          file: 'src/a.ts',
          line: 3,
          high: true,
        },
        { rule: 'js.audit.log', file: 'src/b.ts', line: 1, high: false },
      ],
    );
  });

  test("takes CodeQL's security-severity of 7.0 or more as high", () => {
    const found = read(
      'codeql',
      codeql(
        {
          'js/xss': '7.8',
          'js/edge': '7.0',
          'js/low': '6.9',
          'js/unused': null,
        },
        [
          { rule: 'js/xss', file: 'src/a.ts' },
          { rule: 'js/edge', file: 'src/a.ts' },
          { rule: 'js/low', file: 'src/a.ts' },
          { rule: 'js/unused', file: 'src/a.ts' },
        ],
      ),
    );
    assert.deepEqual(
      found.map(({ rule, severity, high }) => ({ rule, severity, high })),
      [
        { rule: 'js/xss', severity: 7.8, high: true },
        { rule: 'js/edge', severity: 7, high: true },
        { rule: 'js/low', severity: 6.9, high: false },
        { rule: 'js/unused', severity: null, high: false },
      ],
    );
  });

  test("finds CodeQL's rule on the driver too, and by id when unpointed", () => {
    const text = JSON.stringify({
      runs: [
        {
          tool: {
            driver: {
              name: 'CodeQL',
              rules: [
                { id: 'js/a', properties: { 'security-severity': '9.1' } },
              ],
            },
          },
          results: [
            { ruleId: 'js/a', ruleIndex: 0, locations: [] },
            { ruleId: 'js/a', locations: [] },
          ],
        },
      ],
    });
    assert.deepEqual(
      read('codeql', text).map((each) => each.high),
      [true, true],
    );
  });

  test('takes OSV-Scanner at 7.0 or more as high, in the checkout lockfile', () => {
    const found = read(
      'osv',
      osv('/work/app', { 'GHSA-high': '8.1', 'GHSA-low': '5.3' }),
    );
    assert.deepEqual(
      found.map(({ rule, file, high }) => ({ rule, file, high })),
      [
        { rule: 'GHSA-high', file: 'package-lock.json', high: true },
        { rule: 'GHSA-low', file: 'package-lock.json', high: false },
      ],
    );
  });

  test('reads a run without results as clean', () => {
    assert.deepEqual(
      read(
        'semgrep',
        JSON.stringify({ runs: [{ tool: { driver: { name: 'Semgrep' } } }] }),
      ),
      [],
    );
  });

  test("won't read what isn't the scanner's SARIF", () => {
    assert.deepEqual(findingsOf('osv', 'not json', '/'), {
      error: 'is not JSON',
    });
    assert.deepEqual(findingsOf('osv', '{}', '/'), { error: 'has no runs' });
    assert.deepEqual(findingsOf('osv', '{"runs":[]}', '/'), {
      error: 'has no runs',
    });
    assert.match(
      (findingsOf('codeql', semgrep({}, []), '/') as { error: string }).error,
      /is not codeql's \(made by Semgrep OSS\)/,
    );
    assert.deepEqual(
      findingsOf(
        'semgrep',
        JSON.stringify({
          runs: [{ tool: { driver: { name: 'Semgrep' } }, results: {} }],
        }),
        '/',
      ),
      { error: 'has results that are not a list' },
    );
  });

  test("won't read a result, or a list of rules, that isn't SARIF's shape", () => {
    const shapes = [
      { tool: { driver: { name: 'CodeQL' } }, results: [null] },
      { tool: { driver: { name: 'CodeQL', rules: {} } }, results: [{}] },
      { tool: { driver: { name: 'CodeQL' }, extensions: {} }, results: [{}] },
    ];
    for (const run of shapes) {
      assert.deepEqual(
        findingsOf('codeql', JSON.stringify({ runs: [run] }), '/'),
        { error: 'has a result that the gate cannot read' },
      );
    }
  });
});

describe('relativeFile', () => {
  test('keeps a relative path, tidied', () => {
    assert.equal(relativeFile('./src/a.ts', '/work/app'), 'src/a.ts');
    assert.equal(relativeFile('src/a.ts', '/work/app'), 'src/a.ts');
  });

  test('makes a file URL or an absolute path in the checkout relative', () => {
    assert.equal(
      relativeFile('file:///work/app/package-lock.json', '/work/app'),
      'package-lock.json',
    );
    assert.equal(relativeFile('/work/app/src/b.ts', '/work/app'), 'src/b.ts');
  });

  test('keeps a file outside the checkout whole, and nothing as empty', () => {
    assert.equal(
      relativeFile('/elsewhere/a.ts', '/work/app'),
      '/elsewhere/a.ts',
    );
    assert.equal(relativeFile(undefined, '/work/app'), '');
  });

  test('keeps a file whose name starts with two dots in the checkout', () => {
    assert.equal(
      relativeFile('/work/app/..hidden.ts', '/work/app'),
      '..hidden.ts',
    );
  });
});

describe('waiversOf', () => {
  test('keeps waivers with a rule, a file and a reason', () => {
    const waiver = { rule: 'js/xss', file: 'src/a.ts', reason: 'Escaped.' };
    assert.deepEqual(waiversOf(JSON.stringify([waiver])), {
      valid: [waiver],
      invalid: [],
    });
    assert.deepEqual(waiversOf('[]'), { valid: [], invalid: [] });
  });

  test('sets aside a waiver without a reason, or without a rule or file', () => {
    const { valid, invalid } = waiversOf(
      JSON.stringify([
        { rule: 'js/xss', file: 'src/a.ts' },
        { rule: 'js/xss', file: 'src/a.ts', reason: '  ' },
        { file: 'src/a.ts', reason: 'Why.' },
        'js/xss',
      ]),
    );
    assert.deepEqual(valid, []);
    assert.deepEqual(
      invalid.map((each) => each.why),
      [
        'gives no reason, so it waives nothing',
        'gives no reason, so it waives nothing',
        'needs a rule and a file',
        'needs a rule and a file',
      ],
    );
  });

  test("throws on a file that isn't a JSON list", () => {
    assert.throws(() => waiversOf('{}'), /is not a list/);
    assert.throws(() => waiversOf('['));
  });
});

/** A finding, high or not, for judge. */
const finding = (tool: string, rule: string, file: string, high: boolean) => ({
  tool,
  rule,
  file,
  line: 1,
  severity: null,
  level: high ? 'error' : 'warning',
  high,
  message: '',
  silenced: false,
  package: null,
});

describe('judge', () => {
  const exists = () => true;

  test('stops only a high finding in a file the branch changed', () => {
    const changed = finding('semgrep', 'a.rule', 'src/changed.ts', true);
    const untouched = finding('semgrep', 'a.rule', 'src/old.ts', true);
    const low = finding('semgrep', 'b.rule', 'src/changed.ts', false);
    const verdict = judge({
      findings: [changed, untouched, low],
      changed: new Set(['src/changed.ts']),
      waivers: [],
      exists,
    });
    assert.deepEqual(verdict.blocking, [changed]);
    assert.deepEqual(verdict.other, [untouched, low]);
  });

  test('stops a high advisory only when a manifest changed', () => {
    const advisory = finding('osv', 'GHSA-1', 'package-lock.json', true);
    for (const [files, stops] of [
      [['src/a.ts'], false],
      [['package.json'], true],
      [['package-lock.json'], true],
    ] as const) {
      const verdict = judge({
        findings: [advisory],
        changed: new Set(files),
        waivers: [],
        exists,
      });
      assert.equal(verdict.blocking.length, stops ? 1 : 0, files.join());
    }
  });

  test('stops nothing when it only reports', () => {
    const verdict = judge({
      findings: [finding('codeql', 'js/xss', 'src/a.ts', true)],
      changed: null,
      waivers: [],
      exists,
    });
    assert.equal(verdict.blocking.length, 0);
    assert.equal(verdict.other.length, 1);
  });

  test('lets a waiver take a finding out, by full id or its last part', () => {
    const ours = finding(
      'semgrep',
      'github.semgrep.dynamic-code',
      'a.ts',
      true,
    );
    const theirs = finding('codeql', 'js/xss', 'b.ts', true);
    const verdict = judge({
      findings: [ours, theirs],
      changed: new Set(['a.ts', 'b.ts']),
      waivers: [
        { rule: 'dynamic-code', file: 'a.ts', reason: 'Fixed text.' },
        { rule: 'js/xss', file: 'b.ts', reason: 'Escaped.' },
      ],
      exists,
    });
    assert.deepEqual(verdict.blocking, []);
    assert.deepEqual(verdict.waived, [ours, theirs]);
  });

  test("doesn't let a waiver cover another file or a rule merely ending alike", () => {
    const one = finding('semgrep', 'github.semgrep.dynamic-code', 'a.ts', true);
    assert.equal(
      waives({ rule: 'dynamic-code', file: 'b.ts', reason: 'x' }, one),
      false,
    );
    assert.equal(
      waives({ rule: 'code', file: 'a.ts', reason: 'x' }, one),
      false,
    );
  });

  test('names a waiver that matches nothing, and one whose file is gone', () => {
    const stale = { rule: 'js/xss', file: 'here.ts', reason: 'Old.' };
    const gone = { rule: 'js/xss', file: 'gone.ts', reason: 'Old.' };
    const verdict = judge({
      findings: [],
      changed: new Set(),
      waivers: [stale, gone],
      exists: (file: string) => file === 'here.ts',
    });
    assert.deepEqual(verdict.unused, [stale]);
    assert.deepEqual(verdict.gone, [gone]);
  });
});

describe('summary', () => {
  test('makes untrusted text one harmless table cell', () => {
    assert.equal(
      cell('a | b\n::error::x <img src=y> `z`'),
      'a &#124; b ::error::x &#60;img src=y&#62; &#96;z&#96;',
    );
    assert.equal(cell('x'.repeat(300)).length, 200);
  });

  test('says when it only reports, and leaves out the part that stops', () => {
    const text = summary({
      verdict: judge({
        findings: [finding('codeql', 'js/xss', 'a.ts', true)],
        changed: null,
        waivers: [],
        exists: () => true,
      }),
      missing: [],
      invalid: [],
      waiverError: null,
      compared: null,
      reportOnly: true,
    });
    assert.match(text, /Report only/);
    assert.doesNotMatch(text, /High, in files this branch changed/);
    assert.match(text, /\| codeql \| js\/xss \| a\.ts:1 \|/);
  });
});

/** A repository whose `main` has two commits, and a branch `work` forked
 *  from the first that changes `work.ts`; main's second commit changes
 *  `later.ts`. Checked out on `work`, with `main` as `origin/main`. */
const repository = () => {
  const dir = folder();
  const origin = path.join(dir, 'origin.git');
  const seed = path.join(dir, 'seed');
  const checkout = path.join(dir, 'checkout');
  git(dir, 'init', '--quiet', '--bare', '-b', 'main', origin);
  git(dir, 'init', '--quiet', '-b', 'main', seed);
  put(seed, 'old.ts', 'export {};\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '--quiet', '-m', 'First');
  git(seed, 'checkout', '--quiet', '-b', 'work');
  put(seed, 'work.ts', 'export {};\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '--quiet', '-m', 'Work');
  git(seed, 'checkout', '--quiet', 'main');
  put(seed, 'later.ts', 'export {};\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '--quiet', '-m', 'Later');
  git(seed, 'push', '--quiet', origin, 'main', 'work');
  git(dir, 'clone', '--quiet', '--branch', 'work', origin, checkout);
  return { dir, origin, seed, checkout };
};

describe('changedFiles', () => {
  test('compares a branch with its merge base, not with main now', () => {
    const { checkout } = repository();
    const found = changedFiles({ base: 'origin/main', cwd: checkout });
    assert.deepEqual([...found.files], ['work.ts']);
    assert.equal(found.how, 'merge base');
    assert.equal(
      found.against,
      git(checkout, 'merge-base', 'origin/main', 'HEAD'),
    );
  });

  test('compares a branch without main in its history with main itself', () => {
    const { checkout } = repository();
    git(checkout, 'checkout', '--quiet', '--orphan', 'alone');
    git(checkout, 'rm', '--quiet', '-r', '--cached', '.');
    rmSync(path.join(checkout, 'work.ts'));
    put(checkout, 'own.ts', 'export {};\n');
    git(checkout, 'add', 'own.ts');
    git(checkout, 'commit', '--quiet', '-m', 'Alone');
    const found = changedFiles({ base: 'origin/main', cwd: checkout });
    assert.equal(found.how, 'no common history');
    assert.deepEqual([...found.files].toSorted(), [
      'later.ts',
      'old.ts',
      'own.ts',
    ]);
  });

  test("refuses to guess in a shallow clone that doesn't reach the merge base", () => {
    const { dir, origin } = repository();
    const shallow = path.join(dir, 'shallow');
    git(
      dir,
      'clone',
      '--quiet',
      '--depth=1',
      '--no-single-branch',
      pathToFileURL(origin).href,
      shallow,
    );
    git(shallow, 'checkout', '--quiet', 'work');
    assert.throws(
      () => changedFiles({ base: 'origin/main', cwd: shallow }),
      /shallow clone: fetch the whole history/,
    );
  });

  test('throws when main is not there', () => {
    const { checkout } = repository();
    assert.throws(() =>
      changedFiles({ base: 'origin/nothing', cwd: checkout }),
    );
  });
});

describe('the gate as a program', () => {
  /** A checkout on `work` with each scanner's SARIF and the waivers. The
   *  Semgrep file has a high finding in `work.ts` (changed) when `planted`,
   *  and one in `old.ts` (not changed) always. */
  const setUp = (planted: boolean, waivers: unknown[] = []) => {
    const { checkout } = repository();
    const results: Result[] = [
      { rule: 'github.semgrep.dynamic-code', file: 'old.ts', line: 1 },
    ];
    if (planted) {
      results.push({
        rule: 'github.semgrep.dynamic-code',
        file: 'work.ts',
        line: 1,
        text: 'eval runs text as code.\n::warning::not a command',
      });
    }
    const sarif = path.join(path.dirname(checkout), 'sarif');
    put(
      sarif,
      'semgrep.sarif',
      semgrep({ 'github.semgrep.dynamic-code': 'error' }, results),
    );
    put(sarif, 'codeql.sarif', codeql({ 'js/xss': '7.8' }, []));
    put(sarif, 'osv.sarif', osv(checkout, { 'GHSA-high': '9.1' }));
    // Main's lockfile has the same advisory: it stands, and isn't the
    // branch's doing.
    put(sarif, 'osv-base.sarif', osv('/tmp/base', { 'GHSA-high': '9.1' }));
    put(checkout, 'waivers.json', JSON.stringify(waivers));
    return { checkout, sarif };
  };

  const gate = (
    cwd: string,
    sarif: string,
    more: string[] = [],
    files: Partial<
      Record<'codeql' | 'semgrep' | 'osv' | 'osvBase', string | null>
    > = {},
  ) =>
    spawnSync(
      process.execPath,
      [
        script,
        '--codeql',
        files.codeql ?? path.join(sarif, 'codeql.sarif'),
        '--semgrep',
        files.semgrep ?? path.join(sarif, 'semgrep.sarif'),
        '--osv',
        files.osv ?? path.join(sarif, 'osv.sarif'),
        ...(files.osvBase === null
          ? []
          : [
              '--osv-base',
              files.osvBase ?? path.join(sarif, 'osv-base.sarif'),
            ]),
        '--waivers',
        'waivers.json',
        ...more,
      ],
      { cwd, encoding: 'utf8' },
    );

  test('passes a branch whose high findings are all in files it left alone', () => {
    const { checkout, sarif } = setUp(false);
    const run = gate(checkout, sarif);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /High, in files this branch changed: 0/);
    assert.match(
      run.stdout,
      /\| semgrep \| github\.semgrep\.dynamic-code \| old\.ts:1 \|/,
    );
    assert.match(run.stdout, /\| osv \| GHSA-high \| package-lock\.json \|/);
  });

  test('fails a branch that brings a high finding into a file it changed', () => {
    const { checkout, sarif } = setUp(true);
    const run = gate(checkout, sarif);
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /High, in files this branch changed: 1/);
    assert.match(
      run.stdout,
      /^::error file=work\.ts,line=1,title=semgrep%3A github\.semgrep\.dynamic-code::eval runs text as code\.%0A::warning::not a command$/m,
    );
    // The finding's own text never starts a line of its own.
    assert.doesNotMatch(run.stdout, /^::warning::/m);
  });

  test('passes the same branch when a waiver with a reason covers it', () => {
    const { checkout, sarif } = setUp(true, [
      { rule: 'dynamic-code', file: 'work.ts', reason: 'A fixed string.' },
    ]);
    const run = gate(checkout, sarif);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /### Waived: 1/);
  });

  test('fails it still when the waiver gives no reason, and says so', () => {
    const { checkout, sarif } = setUp(true, [
      { rule: 'dynamic-code', file: 'work.ts' },
    ]);
    const run = gate(checkout, sarif);
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /gives no reason, so it waives nothing/);
  });

  test('names a waiver that matches nothing in a file that is there', () => {
    const { checkout, sarif } = setUp(false, [
      { rule: 'js/xss', file: 'work.ts', reason: 'Was escaped.' },
    ]);
    const run = gate(checkout, sarif);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(
      run.stdout,
      /Waivers to look at[\s\S]*work\.ts.*matches nothing/,
    );
  });

  /** Commits a change to the lockfile on the branch, and gives the
   *  branch's and main's OSV files the advisories given. */
  const lockfileChange = (
    branch: Record<string, string | [string, string]>,
    main: Record<string, string | [string, string]>,
  ) => {
    const { checkout, sarif } = setUp(false);
    put(checkout, 'package-lock.json', '{}\n');
    git(checkout, 'add', 'package-lock.json');
    git(checkout, 'commit', '--quiet', '-m', 'Lockfile');
    put(sarif, 'osv.sarif', osv(checkout, branch));
    put(sarif, 'osv-base.sarif', osv('/tmp/base', main));
    return gate(checkout, sarif);
  };

  test('passes an update of one package while older advisories stand', () => {
    const run = lockfileChange(
      {
        'GHSA-old': ['9.1', 'tinypool@2.1.0'],
        'GHSA-older': ['7.5', '@scope/driver@0.7.5'],
      },
      {
        'GHSA-old': ['9.1', 'tinypool@2.1.0'],
        'GHSA-older': ['7.5', '@scope/driver@0.7.5'],
        // The package the branch updated, away from its advisory.
        'GHSA-gone': ['8.0', 'updated@1.0.0'],
      },
    );
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /High, in files this branch changed: 0/);
    assert.match(
      run.stdout,
      /\| osv \| GHSA-old \| package-lock\.json \| 9\.1 \(high\), already on main \|/,
    );
    assert.match(
      run.stdout,
      /\| osv \| GHSA-older \| package-lock\.json \| 7\.5 \(high\), already on main \|/,
    );
  });

  test('fails a package newly added with a high advisory', () => {
    const run = lockfileChange(
      {
        'GHSA-old': ['9.1', 'tinypool@2.1.0'],
        'GHSA-new': ['8.1', 'added@1.0.0'],
      },
      { 'GHSA-old': ['9.1', 'tinypool@2.1.0'] },
    );
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /High, in files this branch changed: 1/);
    assert.match(
      run.stdout,
      /::error file=package-lock\.json,title=osv%3A GHSA-new::Package 'added@1\.0\.0'/,
    );
    assert.doesNotMatch(run.stdout, /title=osv%3A GHSA-old::/);
  });

  test('fails a version moved to one with a new high advisory', () => {
    const run = lockfileChange(
      { 'GHSA-new': ['7.5', 'moved@2.0.0'] },
      { 'GHSA-low': ['5.3', 'moved@1.0.0'] },
    );
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /title=osv%3A GHSA-new::Package 'moved@2\.0\.0'/);
  });

  test("fails an advisory main has, but on another of the package's versions", () => {
    const run = lockfileChange(
      { 'GHSA-same': ['7.5', 'moved@2.0.0'] },
      { 'GHSA-same': ['7.5', 'moved@1.0.0'] },
    );
    assert.equal(run.status, 1, run.stdout + run.stderr);
  });

  test("holds against the branch an advisory whose package can't be read", () => {
    const { checkout, sarif } = setUp(false);
    put(checkout, 'package-lock.json', '{}\n');
    git(checkout, 'add', 'package-lock.json');
    git(checkout, 'commit', '--quiet', '-m', 'Lockfile');
    const unreadable = osv(checkout, { 'GHSA-high': '9.1' }).replaceAll(
      "Package 'example@1.0.0' is vulnerable",
      'Something is vulnerable',
    );
    put(sarif, 'osv.sarif', unreadable);
    const run = gate(checkout, sarif);
    assert.equal(run.status, 1, run.stdout + run.stderr);
  });

  test("fails without main's OSV file, or with one that can't be read", () => {
    const { checkout, sarif } = setUp(false);
    const unnamed = gate(checkout, sarif, [], { osvBase: null });
    assert.equal(unnamed.status, 2, unnamed.stdout + unnamed.stderr);
    assert.match(unnamed.stdout, /osv on main's lockfile: no file was named/);
    const missing = gate(checkout, sarif, [], {
      osvBase: path.join(sarif, 'nothing.sarif'),
    });
    assert.equal(missing.status, 2);
    assert.match(missing.stdout, /osv on main's lockfile: .*can't be read/);
    const swapped = gate(checkout, sarif, [], {
      osvBase: path.join(sarif, 'codeql.sarif'),
    });
    assert.equal(swapped.status, 2);
    assert.match(swapped.stdout, /osv on main's lockfile: .* is not osv's/);
  });

  test("needs no OSV file of main's when it only reports", () => {
    const { checkout, sarif } = setUp(false);
    const run = gate(checkout, sarif, ['--report-only'], { osvBase: null });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.doesNotMatch(run.stdout, /main's lockfile/);
  });

  test('says which findings a comment silenced, and counts them all the same', () => {
    const { checkout, sarif } = setUp(false);
    put(
      sarif,
      'semgrep.sarif',
      semgrep({ 'github.semgrep.dynamic-code': 'error' }, [
        {
          rule: 'github.semgrep.dynamic-code',
          file: 'work.ts',
          line: 2,
          silenced: true,
        },
      ]),
    );
    const run = gate(checkout, sarif);
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(
      run.stdout,
      /### Silenced by a comment in the code: 1\n\nThe gate counts these all the same/,
    );
    assert.match(
      run.stdout,
      /\| work\.ts:2 \| error \(high\), silenced by a comment \|/,
    );
    assert.match(run.stdout, /High, in files this branch changed: 1/);
  });

  test('prints the commit it measures from with --print-base', () => {
    const { checkout } = setUp(false);
    const run = spawnSync(process.execPath, [script, '--print-base'], {
      cwd: checkout,
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(
      run.stdout.trim(),
      git(checkout, 'merge-base', 'origin/main', 'HEAD'),
    );
    const failed = spawnSync(
      process.execPath,
      [script, '--print-base', '--base', 'origin/nothing'],
      { cwd: checkout, encoding: 'utf8' },
    );
    assert.equal(failed.status, 2);
    assert.equal(failed.stdout, '');
  });

  test('fails when a scanner left no file, or one that is not its own', () => {
    const { checkout, sarif } = setUp(false);
    const missing = gate(checkout, sarif, [], {
      codeql: path.join(sarif, 'nothing.sarif'),
    });
    assert.equal(missing.status, 2, missing.stdout + missing.stderr);
    assert.match(
      missing.stdout,
      /No results to trust[\s\S]*codeql: .*nothing\.sarif can't be read \(ENOENT\)/,
    );
    const swapped = gate(checkout, sarif, [], {
      osv: path.join(sarif, 'semgrep.sarif'),
    });
    assert.equal(swapped.status, 2);
    assert.match(swapped.stdout, /osv: .* is not osv's/);
    writeFileSync(path.join(sarif, 'broken.sarif'), '{"runs": [');
    const broken = gate(checkout, sarif, [], {
      semgrep: path.join(sarif, 'broken.sarif'),
    });
    assert.equal(broken.status, 2);
    assert.match(broken.stdout, /semgrep: .* is not JSON/);
  });

  test('names a file with a result it cannot read, and keeps main green', () => {
    const { checkout, sarif } = setUp(false);
    put(
      sarif,
      'odd.sarif',
      JSON.stringify({
        runs: [{ tool: { driver: { name: 'CodeQL' } }, results: [null] }],
      }),
    );
    const files = { codeql: path.join(sarif, 'odd.sarif') };
    const branch = gate(checkout, sarif, [], files);
    assert.equal(branch.status, 2, branch.stdout + branch.stderr);
    assert.match(
      branch.stdout,
      /codeql: .*odd\.sarif has a result that the gate cannot read/,
    );
    const main = gate(checkout, sarif, ['--report-only'], files);
    assert.equal(main.status, 0, main.stdout + main.stderr);
  });

  test('fails when the waivers are unreadable', () => {
    const { checkout, sarif } = setUp(false);
    writeFileSync(path.join(checkout, 'waivers.json'), '{');
    const run = gate(checkout, sarif);
    assert.equal(run.status, 2);
    assert.match(run.stdout, /::error title=Security waivers::waivers\.json: /);
  });

  test('fails when it cannot tell what the branch changed', () => {
    const { checkout, sarif } = setUp(false);
    const run = gate(checkout, sarif, ['--base', 'origin/nothing']);
    assert.equal(run.status, 2);
    assert.match(run.stdout, /What this branch changed: /);
    assert.match(
      run.stdout,
      /What this branch changed is unknown, so every high finding in the code is held against it\./,
    );
    // Even the high finding in a file the branch left alone.
    assert.match(
      run.stdout,
      /High, in files this branch changed: 1[\s\S]*old\.ts:1/,
    );
  });

  test('only reports with --report-only: findings and a missing file pass', () => {
    const { checkout, sarif } = setUp(true);
    const run = gate(checkout, sarif, ['--report-only'], {
      osv: path.join(sarif, 'nothing.sarif'),
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /Report only/);
    assert.match(run.stdout, /^::error title=Security scan::osv: /m);
    assert.match(
      run.stdout,
      /\| semgrep \| github\.semgrep\.dynamic-code \| work\.ts:1 \|/,
    );
  });

  test('adds its summary to the file it is given', () => {
    const { checkout, sarif } = setUp(true);
    const file = path.join(checkout, 'summary.md');
    writeFileSync(file, 'Before.\n');
    const run = gate(checkout, sarif, ['--summary', file]);
    assert.equal(run.status, 1);
    const written = readFileSync(file, 'utf8');
    assert.match(written, /^Before\.\n## Security scan\n/);
    assert.doesNotMatch(run.stdout, /## Security scan/);
  });

  test('refuses an option it does not know', () => {
    const run = spawnSync(process.execPath, [script, '--nothing'], {
      encoding: 'utf8',
    });
    assert.equal(run.status, 2);
  });
});
