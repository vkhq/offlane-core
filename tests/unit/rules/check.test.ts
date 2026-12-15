// SPDX-License-Identifier: GPL-3.0-or-later
// What a folder rule decides apart from the disk: a rule read as untrusted,
// the folders one may watch, the files it takes, rules that would feed each
// other, and when one stops itself.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  folderProblem,
  isUnfinished,
  judge,
  kindsLookedFor,
  namePattern,
  nextDay,
  type PlacedRule,
  readRule,
  recipeMakes,
  rulesProblem,
  stopReason,
} from '../../../shared/rules/check';
import type { FolderRule } from '../../../shared/rules/types';
import { FILE_KINDS, type FileKind } from '../../../shared/fileKinds';
import { realTools } from '../recipes/tools';

const home = '/Users/me';
const recipeId = 'b'.repeat(32);

const rule = (more: Partial<FolderRule> = {}): FolderRule => ({
  v: 1,
  id: 'a'.repeat(32),
  on: true,
  folder: `${home}/Downloads`,
  match: {},
  recipeId,
  original: 'keep',
  ...more,
});

describe('a rule as sent', () => {
  test('is taken as it is, with nothing added', () => {
    const read = readRule({
      ...rule(),
      match: { kinds: ['video', 'video'], name: ' *.mov ', minBytes: 5 },
    });
    assert.ok(read.ok);
    assert.deepEqual(read.rule.match, {
      kinds: ['video'],
      name: '*.mov',
      minBytes: 5,
    });
    const fresh = readRule({ ...rule(), id: undefined });
    assert.ok(fresh.ok);
    assert.equal(fresh.rule.id, '');
  });

  test('anything of the wrong shape is refused, never fixed up', () => {
    for (const raw of [
      null,
      'rule',
      [],
      { ...rule(), extra: 1 },
      { ...rule(), v: 0 },
      { ...rule(), id: '../x' },
      { ...rule(), on: 'yes' },
      { ...rule(), folder: 'Downloads' },
      { ...rule(), folder: '/Users/me/../../etc' },
      { ...rule(), folder: '/Users/me/Downloads/' },
      { ...rule(), folder: '/Users/me//Downloads' },
      { ...rule(), folder: '/Users/me/Down‮loads' },
      { ...rule(), recipeId: 'x' },
      { ...rule(), match: { kinds: ['program'] } },
      { ...rule(), match: { kinds: [] } },
      { ...rule(), match: { size: 1 } },
      { ...rule(), match: { minBytes: -1 } },
      { ...rule(), match: { minBytes: 1.5 } },
      { ...rule(), match: { minBytes: 10, maxBytes: 5 } },
      { ...rule(), match: { olderThanDays: 100_000 } },
      { ...rule(), match: { name: 'x'.repeat(201) } },
      { ...rule(), original: 'delete' },
      { ...rule(), original: { moveTo: 'Out' } },
      { ...rule(), original: { moveTo: '/Users/me/Out', also: 1 } },
      { ...rule(), original: { moveTo: '/Users/me/Downloads' } },
    ]) {
      assert.equal(readRule(raw).ok, false, JSON.stringify(raw));
    }
  });

  test('one from a newer version says so', () => {
    const read = readRule({ ...rule(), v: 2 });
    assert.ok(!read.ok);
    assert.match(read.problem, /newer version/);
  });
});

describe('the folders a rule may watch', () => {
  test('inside the home folder, or on a disk', () => {
    for (const folder of [
      `${home}/Downloads`,
      `${home}/Desktop/Inbox`,
      '/Volumes/Card',
      '/Volumes/Card/DCIM',
    ]) {
      assert.equal(folderProblem(folder, home), null, folder);
    }
  });

  test('never the home folder, its Library, anything hidden or the system', () => {
    for (const folder of [
      home,
      `${home}/Library/Caches`,
      `${home}/.Trash`,
      `${home}/Work/.git`,
      '/Volumes',
      '/Volumes/Card/.Trashes',
      '/',
      '/etc',
      '/Applications',
      '/Users/someone/Downloads',
      'Downloads',
    ]) {
      assert.notEqual(folderProblem(folder, home), null, folder);
    }
  });
});

describe('the files a rule takes', () => {
  const now = 1_800_000_000_000;
  const file = (name: string, size = 1_000, ageDays = 0) => ({
    name,
    size,
    mtimeMs: now - ageDays * 86_400_000,
  });
  const video = ['video'] as const;

  test('one still being downloaded, hidden, or a lock file, never', () => {
    for (const name of [
      'clip.mov.crdownload',
      'clip.mov.download',
      'clip.part',
      'Unconfirmed 1234.crdownload',
      '.DS_Store',
      '~$report.docx',
    ]) {
      assert.equal(isUnfinished(name), true, name);
      assert.equal(judge({}, ['video', 'file'], file(name), now).take, false);
    }
    assert.equal(isUnfinished('clip.mov'), false);
  });

  test('by kind, the recipe’s kinds, name, size and age', () => {
    assert.deepEqual(judge({}, video, file('a.mov'), now), { take: true });
    assert.equal(judge({}, video, file('a.pdf'), now).take, false);
    assert.equal(
      judge({ kinds: ['pdf'] }, ['video', 'pdf'], file('a.mov'), now).take,
      false,
    );
    assert.equal(
      judge({ name: 'clip' }, video, file('My Clip.MOV'), now).take,
      true,
    );
    assert.equal(
      judge({ name: 'clip' }, video, file('other.mov'), now).take,
      false,
    );
    assert.equal(
      judge({ minBytes: 2_000 }, video, file('a.mov'), now).take,
      false,
    );
    assert.equal(
      judge({ maxBytes: 500 }, video, file('a.mov'), now).take,
      false,
    );
    const young = judge({ olderThanDays: 3 }, video, file('a.mov', 1, 1), now);
    assert.ok(!young.take && young.later);
    assert.equal(
      judge({ olderThanDays: 3 }, video, file('a.mov', 1, 4), now).take,
      true,
    );
  });

  test('a name pattern with * and ?, in any case, matches all of a name', () => {
    const test = namePattern('IMG_????.*');
    assert.equal(test('img_1234.heic'), true);
    assert.equal(test('img_12345.heic'), false);
    assert.equal(test('x img_1234.heic'), false);
    assert.equal(namePattern('a.b*')('aXb.mov'), false);
    assert.equal(namePattern('(1)')('clip (1).mov'), true);
  });
});

describe('documents, in rules made before they were a kind', () => {
  const now = 1_800_000_000_000;
  const file = (name: string) => ({ name, size: 1_000, mtimeMs: now });
  /** The five kinds a rule can choose today. */
  const FIVE = ['video', 'audio', 'image', 'pdf', 'file'] as const;

  test('another kind of file, alone or with all five, takes documents', () => {
    for (const kinds of [['file'], [...FIVE]] as FileKind[][]) {
      const read = readRule(rule({ match: { kinds: [...kinds] } }));
      assert.ok(read.ok);
      // Kept as it was sent: nothing is written into a saved rule.
      assert.deepEqual(read.rule.match.kinds, kinds);
      for (const name of ['notes.txt', 'report.docx']) {
        assert.deepEqual(
          judge(read.rule.match, FILE_KINDS, file(name), now),
          { take: true },
          `${kinds.join(', ')}: ${name}`,
        );
      }
    }
  });

  test('a rule for other kinds alone still leaves documents', () => {
    for (const kinds of [['video'], ['pdf'], ['image', 'audio']] as const) {
      assert.equal(
        judge({ kinds: [...kinds] }, FILE_KINDS, file('notes.txt'), now).take,
        false,
        kinds.join(', '),
      );
    }
    assert.equal(kindsLookedFor({}), undefined);
    assert.deepEqual(kindsLookedFor({ kinds: ['file'] }), ['file', 'document']);
    assert.deepEqual(kindsLookedFor({ kinds: ['pdf'] }), ['pdf']);
  });

  test('its recipe must still take documents', () => {
    assert.equal(
      judge({ kinds: ['file'] }, ['video', 'file'], file('notes.txt'), now)
        .take,
      false,
    );
  });

  test('one that would take the documents it makes is refused', () => {
    const placed = (kinds: PlacedRule['accepts']): PlacedRule => ({
      rule: rule({ match: { kinds: ['file'] } }),
      accepts: kinds,
      makes: ['document'],
      lands: `${home}/Downloads`,
    });
    assert.match(rulesProblem(placed(['document']), []) ?? '', /taken again/);
    assert.equal(rulesProblem(placed(['video']), []), null);
  });
});

describe('rules that would take what they make', () => {
  const placed = (
    more: Partial<FolderRule>,
    lands: string,
    makes: PlacedRule['makes'] = ['video'],
  ): PlacedRule => ({
    rule: rule(more),
    accepts: ['video'],
    makes,
    lands,
  });
  const downloads = `${home}/Downloads`;
  const out = `${home}/Out`;

  test('results saved in its own folder, of a kind it takes, are refused', () => {
    assert.match(rulesProblem(placed({}, downloads), []) ?? '', /taken again/);
    // A kind it doesn't take is fine there.
    assert.equal(rulesProblem(placed({}, downloads, ['image']), []), null);
    assert.equal(rulesProblem(placed({}, out), []), null);
  });

  test('a rule feeding another is refused, either way round', () => {
    const feeder = placed({}, out);
    const fed = placed({ id: 'c'.repeat(32), folder: out }, `${home}/Done`);
    assert.match(rulesProblem(feeder, [fed]) ?? '', /another rule watches/);
    assert.match(rulesProblem(fed, [feeder]) ?? '', /Another rule saves/);
    // Unless it is off: only rules that are on are passed in.
    assert.equal(rulesProblem(feeder, []), null);
  });

  test('moving files into a watched folder, or two rules pulling at one folder', () => {
    const mover = placed({ original: { moveTo: out } }, `${home}/Done`);
    const there = placed({ id: 'c'.repeat(32), folder: out }, `${home}/Done`);
    assert.match(rulesProblem(mover, [there]) ?? '', /move files/);
    assert.match(rulesProblem(there, [mover]) ?? '', /moves files to this/);
    const binning = placed({ original: 'trash' }, out);
    const beside = placed({ id: 'c'.repeat(32) }, `${home}/Done`);
    assert.match(rulesProblem(binning, [beside]) ?? '', /moves or bins/);
    const keeping = placed({}, `${home}/Done`);
    assert.equal(rulesProblem(keeping, [beside]), null);
  });

  test('what a recipe makes, from its steps', () => {
    const steps = (...ids: string[]) => ({
      steps: ids.map((toolId) => ({ toolId, values: {} })),
    });
    assert.deepEqual(recipeMakes(steps('compress-video'), realTools), [
      'video',
    ]);
    assert.deepEqual(recipeMakes(steps('video-to-gif'), realTools), ['image']);
    // Text is saved as a document, or as subtitles, a file of no kind.
    assert.deepEqual(
      recipeMakes(steps('extract-audio', 'transcribe'), realTools),
      ['document', 'file'],
    );
  });
});

describe('a rule stopping itself', () => {
  const now = 1_800_000_000_000;

  test('after five failures in a row', () => {
    assert.equal(stopReason({ failures: 4, recent: [] }, now), null);
    assert.match(
      stopReason({ failures: 5, recent: [] }, now) ?? '',
      /5 failures/,
    );
  });

  test('after 200 files in an hour, counting only the last hour', () => {
    const recent = Array.from({ length: 200 }, (_, at) => now - at * 1_000);
    assert.match(stopReason({ failures: 0, recent }, now) ?? '', /200 files/);
    const older = recent.map((at) => at - 3_600_000);
    assert.equal(stopReason({ failures: 0, recent: older }, now), null);
  });

  test('a rule out of free uses waits for the next day', () => {
    const next = nextDay(now);
    assert.ok(next > now && next - now <= 86_400_000);
    assert.equal(new Date(next).getHours(), 0);
  });
});
