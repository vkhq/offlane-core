// SPDX-License-Identifier: GPL-3.0-or-later
// Work in steps, run straight through or a step a turn: run through, the
// answer is the same as it always was; run in turns, it stops at the first
// stop after a later request takes its place, closes its steps, and leaves
// nothing waiting. Ranking in steps gives what ranking at once gives.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  RANK_STEP,
  rankScored,
  rankScoredSteps,
} from '../../../shared/launcher/rank';
import {
  FILE_RANK_STEP,
  type FileCandidate,
  foldName,
  rankFiles,
  rankFilesSteps,
} from '../../../shared/launcher/fileRank';
import type { LauncherItem } from '../../../shared/launcher/types';
import {
  nextTurn,
  runInTurns,
  runThrough,
  type Steps,
  timedSteps,
} from '../../../src/launcher/turns';
import type { SearchTrace } from '../../../src/launcher/trace';

/** Three steps, saying which have run and whether they were closed. */
function counted(log: string[]): Steps<string> {
  return (function* () {
    try {
      log.push('one');
      yield;
      log.push('two');
      yield;
      log.push('three');
      return 'done';
    } finally {
      log.push('closed');
    }
  })();
}

/** The turns the process has yet to give. (The test runner keeps timers
 *  of its own, so timers are not counted.) */
const waitingOn = () =>
  process.getActiveResourcesInfo().filter((kind) => kind === 'Immediate');

describe('work in steps', () => {
  test('run straight through, every step runs and the answer comes at once', () => {
    const log: string[] = [];
    assert.equal(runThrough(counted(log)), 'done');
    assert.deepEqual(log, ['one', 'two', 'three', 'closed']);
  });

  test('run in turns, every step runs and the answer is the same', async () => {
    const log: string[] = [];
    assert.equal(await runInTurns(counted(log), () => false), 'done');
    assert.deepEqual(log, ['one', 'two', 'three', 'closed']);
  });

  test('a request that comes while it runs is read between its steps', async () => {
    const log: string[] = [];
    let stale = false;
    // Another request, started while the first is under way, as the next
    // key's would be: it takes the first one's place.
    setImmediate(() => {
      log.push('next key');
      stale = true;
    });
    const answer = await runInTurns(counted(log), () => stale);
    assert.equal(answer, null);
    // The next key is read before the first step, so none of them runs.
    assert.deepEqual(log, ['next key']);
  });

  test('superseded part way, it stops at its next stop and does nothing more', async () => {
    const log: string[] = [];
    let steps = 0;
    const answer = await runInTurns(counted(log), () => {
      steps += 1;
      return steps > 2;
    });
    assert.equal(answer, null);
    assert.deepEqual(log, ['one', 'two', 'closed']);
    // Nothing of it is left waiting.
    await nextTurn();
    assert.deepEqual(waitingOn(), []);
    assert.deepEqual(log, ['one', 'two', 'closed']);
  });

  test('a step that fails fails the run, and its steps are closed', async () => {
    const log: string[] = [];
    const failing = (function* (): Steps<string> {
      try {
        yield;
        throw new Error('broken');
      } finally {
        log.push('closed');
      }
    })();
    await assert.rejects(
      runInTurns(failing, () => false),
      /broken/,
    );
    assert.deepEqual(log, ['closed']);
  });

  test('a part in steps is timed as one, each step added', () => {
    const timed: string[] = [];
    const trace: SearchTrace = {
      time: (name, part) => {
        timed.push(name);
        return part();
      },
      sent: () => {},
    };
    const log: string[] = [];
    assert.equal(runThrough(timedSteps(trace, 'apps', counted(log))), 'done');
    assert.deepEqual(timed, ['apps', 'apps', 'apps']);
  });
});

describe('ranking in steps', () => {
  const items: LauncherItem[] = Array.from({ length: 1000 }, (_, i) => ({
    id: `app:bench${i}`,
    source: 'app',
    title: `${'abcdefghij'[i % 10]}x Studio ${i}`,
    actions: [],
  }));
  const context = {
    frecency: { 'app:bench7': [3, 1] as [number, number] },
    affinity: { a: { 'app:bench20': [2, 1] as [number, number] } },
    aliases: { 'app:bench42': 'ax' },
    now: 2,
  };

  test('gives what ranking at once gives, whatever is typed', () => {
    for (const query of ['a', 'ax', 'ax studio 4', 'studio', 'zz', '']) {
      const steps = rankScoredSteps(query, items, context, 30);
      assert.deepEqual(
        runThrough(steps),
        rankScored(query, items, context, 30),
        query,
      );
    }
  });

  test('stops once each RANK_STEP rows', () => {
    const steps = rankScoredSteps('a', items, context, 30);
    let stops = 0;
    while (!steps.next().done) stops += 1;
    assert.equal(stops, Math.ceil(items.length / RANK_STEP) - 1);
  });
});

describe('ranking files in steps', () => {
  const files: FileCandidate[] = Array.from({ length: 1500 }, (_, i) => {
    const name = `${['report', 'plan', 'notes'][i % 3]} ${i % 40}.txt`;
    return {
      path: `/Users/me/${i % 7}/${name}`,
      name,
      key: foldName(name),
      dir: `/Users/me/${i % 7}`,
      folder: false,
      mtime: (i * 7919) % 1000,
    };
  });

  test('gives what ranking at once gives, and stops once each FILE_RANK_STEP', () => {
    for (const query of ['report', 'plan 3', 'notes 1', 'zz']) {
      const options = {
        base: '/Users/me',
        opened: (p: string) => p.length % 3,
      };
      const steps = rankFilesSteps(query, files, options);
      let stops = 0;
      let step = steps.next();
      while (!step.done) {
        stops += 1;
        step = steps.next();
      }
      assert.deepEqual(step.value, rankFiles(query, files, options), query);
      assert.equal(stops, Math.ceil(files.length / FILE_RANK_STEP) - 1);
    }
  });
});
