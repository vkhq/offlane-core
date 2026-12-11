// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type FileCandidate,
  foldName,
  ftsQuery,
  longWords,
  newestFiles,
  queryWords,
  rankFiles,
  TIER,
  tierOf,
} from '../../shared/launcher/fileRank';

const home = '/Users/me';

function file(filePath: string, mtime: number | null = null): FileCandidate {
  const name = filePath.slice(filePath.lastIndexOf('/') + 1);
  return {
    path: filePath,
    name,
    key: foldName(name),
    dir: filePath.slice(0, filePath.lastIndexOf('/')),
    folder: false,
    mtime,
  };
}

const names = (files: FileCandidate[]) => files.map((one) => one.name);

describe('names as the index keeps them', () => {
  test('lower case, accents off, composed', () => {
    assert.equal(foldName('Résumé.PDF'), 'resume.pdf');
    // As macOS may hand a name over: decomposed.
    assert.equal(foldName('Café Songs'), 'cafe songs');
  });

  test('what is typed, as words and as an FTS5 query nothing can break', () => {
    assert.deepEqual(queryWords('  Tax   2024 '), ['tax', '2024']);
    assert.deepEqual(longWords(['q3', 'report', 'né']), ['report']);
    assert.equal(ftsQuery(['tax', '2024']), '"tax" AND "2024"');
    assert.equal(
      ftsQuery(queryWords('a"bc OR NEAR(x*')),
      '"a""bc" AND "or" AND "near(x*"',
    );
    assert.equal(ftsQuery([]), null);
  });
});

describe('how a match ranks', () => {
  test('exact, then starts with, then a word starts with, then anywhere, then folders', () => {
    const tier = (typed: string, name: string, dir = '') =>
      tierOf(foldName(typed), queryWords(typed), foldName(name), foldName(dir));
    assert.equal(tier('report', 'Report.pdf'), TIER.exact);
    assert.equal(tier('report.pdf', 'report.pdf'), TIER.exact);
    assert.equal(tier('report', 'Reports 2024.xlsx'), TIER.starts);
    assert.equal(tier('report', 'Q3 Report.key'), TIER.wordStarts);
    assert.equal(tier('port', 'Q3 Report.key'), TIER.anywhere);
    assert.equal(
      tier('offlane plan', 'plan.md', '/offlane/docs'),
      TIER.folders,
    );
    assert.equal(tier('offlane plan', 'notes.md', '/offlane/docs'), TIER.none);
    assert.equal(tier('plan', 'notes.md', '/plan'), TIER.none);
  });

  test('in tier order; then opened most; then changed last', () => {
    const ranked = rankFiles(
      'report',
      [
        file(`${home}/a/Old Report.txt`, 5),
        file(`${home}/a/support.txt`, 9),
        file(`${home}/a/report.txt`, 1),
        file(`${home}/b/Reports.xlsx`, 2),
        file(`${home}/c/Report.pdf`, 3),
        file(`${home}/d/my-report.md`, 8),
        file(`${home}/e/Reports.key`, 7),
      ],
      { base: home, opened: (path) => (path.endsWith('Reports.xlsx') ? 3 : 0) },
    );
    assert.deepEqual(names(ranked), [
      'Report.pdf',
      'report.txt',
      'Reports.xlsx',
      'Reports.key',
      'my-report.md',
      'Old Report.txt',
    ]);
  });

  test('a short word narrows, and the home folder’s own name matches nothing', () => {
    const files = [
      file('/Users/plan/Q3/report.pdf'),
      file('/Users/plan/Q4/report.pdf'),
      file('/Users/plan/Q4/notes.txt'),
    ];
    assert.deepEqual(
      rankFiles('q3 report', files, { base: '/Users/plan' }).map((f) => f.path),
      ['/Users/plan/Q3/report.pdf'],
    );
    assert.deepEqual(
      rankFiles('plan notes', files, { base: '/Users/plan' }),
      [],
    );
  });

  test('each path once, and at most the limit', () => {
    const one = file(`${home}/report.txt`);
    assert.equal(rankFiles('report', [one, one, one]).length, 1);
    const many = Array.from({ length: 80 }, (_, at) =>
      file(`${home}/report ${at}.txt`, at),
    );
    const top = rankFiles('report', many, { limit: 50 });
    assert.equal(top.length, 50);
    assert.equal(top[0].name, 'report 79.txt');
  });
});

describe('the newest files', () => {
  test('newest first, those with no date last, each once', () => {
    const files = [
      file('/a/old.txt', 1),
      file('/a/none.txt', null),
      file('/a/new.txt', 9),
      file('/a/new.txt', 9),
    ];
    assert.deepEqual(names(newestFiles(files, 10)), [
      'new.txt',
      'old.txt',
      'none.txt',
    ]);
    assert.deepEqual(names(newestFiles(files, 1)), ['new.txt']);
  });
});
