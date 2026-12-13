// SPDX-License-Identifier: GPL-3.0-or-later
// Stuck Printer: jobs and paused printers read from fixed texts, as lpstat
// prints them; only the person's own jobs are cancelled, by a press in the
// panel, asked twice, each by its id alone. Nothing is run or cancelled:
// the queue is a fake.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { LauncherItem } from '../../../shared/launcher/types';
import type { ViewPatch } from '../../../shared/launcher/views';
import {
  isJobId,
  type PrintJob,
  printerName,
  readJobs,
  readPausedPrinters,
} from '../../../shared/system/printing';
import { CARDS } from '../../../src/launcher/system/cards';
import type { PhraseRun } from '../../../src/launcher/system/phrases';
import { printingFeature } from '../../../src/launcher/system/printing';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { ReadList } from '../../../src/launcher/system/readList';
import { Views } from '../../../src/launcher/views';

const JOBS = `Office_Printer-12       alice            12288   Sat Dec 12 10:00:00 2026
Office_Printer-13       alice             2048   Sat Dec 12 10:01:00 2026
HP-LaserJet_Pro-7       bob             900000   Sat Dec 12 10:02:00 2026
`;

const PRINTERS = `printer HP-LaserJet_Pro is idle.  enabled since Sat Dec 12 09:00:00 2026
printer Office_Printer disabled since Sat Dec 12 10:05:00 2026 -
	Paused
`;

describe('what lpstat prints', () => {
  test('the jobs, each by its id', () => {
    assert.deepEqual(readJobs(JOBS), [
      {
        id: 'Office_Printer-12',
        printer: 'Office_Printer',
        number: 12,
        user: 'alice',
        bytes: 12288,
      },
      {
        id: 'Office_Printer-13',
        printer: 'Office_Printer',
        number: 13,
        user: 'alice',
        bytes: 2048,
      },
      {
        id: 'HP-LaserJet_Pro-7',
        printer: 'HP-LaserJet_Pro',
        number: 7,
        user: 'bob',
        bytes: 900000,
      },
    ]);
    assert.deepEqual(readJobs(''), []);
    assert.deepEqual(readPausedPrinters(PRINTERS), ['Office_Printer']);
    assert.equal(printerName('HP-LaserJet_Pro'), 'HP-LaserJet Pro');
  });

  test('an id is never an option', () => {
    assert.ok(isJobId('Office_Printer-12'));
    for (const id of [
      '-a',
      '-u alice',
      'x',
      'Printer-',
      '-Printer-1',
      'a b-1',
    ]) {
      assert.ok(!isJobId(id), id);
    }
  });
});

function setup() {
  const patches: ViewPatch[] = [];
  const list = new ReadList({
    views: new Views((patch) => patches.push(patch)),
    byHand: 'Only from the launcher',
  });
  let jobs: PrintJob[] = readJobs(JOBS);
  const cancelled: string[] = [];
  let reads = 0;
  const feature = printingFeature({
    read: async () => {
      reads += 1;
      return { jobs, paused: ['Office_Printer'] };
    },
    cancel: async (id) => {
      cancelled.push(id);
      jobs = jobs.filter((job) => job.id !== id);
    },
    user: () => 'alice',
    openSetting: async () => ({ kind: 'done', hide: true }),
    list,
  });
  return { feature, list, patches, cancelled, reads: () => reads };
}

async function opened(one: ReturnType<typeof setup>): Promise<LauncherItem[]> {
  const match = readPhrase(CARDS, 'printer stuck');
  assert.equal(match?.card, 'printer');
  const [row] = one.feature.rows(match);
  assert.equal(one.reads(), 0);
  await one.feature.run({ action: 'run' } as PhraseRun, match, row);
  await one.list.settled();
  const patch = one.patches.at(-1);
  assert.ok(patch?.op === 'set-items');
  return patch.payload.flatMap(({ items }) => items);
}

describe('the list', () => {
  test('own jobs can be cancelled, someone else’s only seen', async () => {
    const one = setup();
    const items = await opened(one);
    assert.deepEqual(
      items.map(({ title, actions }) => [title, actions]),
      [
        ['Cancel All My Jobs', ['delete']],
        ['Job 12 on Office Printer', ['delete']],
        ['Job 13 on Office Printer', ['delete']],
        ['Job 7 on HP-LaserJet Pro', []],
        ['Office Printer Is Paused', ['open']],
      ],
    );
  });

  test('cancelled only by a second press in the panel', async () => {
    const one = setup();
    const items = await opened(one);
    const job = items[1];
    const run = { itemId: job.id, action: 'delete' } as ProcessRun;
    for (const from of ['link', 'hotkey', 'script', 'ai'] as const) {
      await one.list.run(run, from);
      await one.list.run(run, from);
    }
    assert.deepEqual(one.cancelled, []);
    const first = await one.list.run(run, 'panel');
    assert.ok(first.kind === 'done' && first.confirm);
    assert.equal(
      first.toast,
      'Press ↵ again to cancel job 12 on Office Printer',
    );
    assert.deepEqual(await one.list.run(run, 'panel'), {
      kind: 'done',
      hide: false,
      toast: 'The job is cancelled',
    });
    assert.deepEqual(one.cancelled, ['Office_Printer-12']);
  });

  test('Cancel All cancels only the person’s own', async () => {
    const one = setup();
    const items = await opened(one);
    const run = { itemId: items[0].id, action: 'delete' } as ProcessRun;
    await one.list.run(run, 'panel');
    await one.list.run(run, 'panel');
    assert.deepEqual(one.cancelled, ['Office_Printer-12', 'Office_Printer-13']);
    await one.list.settled();
    const left = one.patches.at(-1);
    assert.ok(left?.op === 'set-items');
    assert.deepEqual(
      left.payload.flatMap(({ items }) => items).map(({ title }) => title),
      ['Job 7 on HP-LaserJet Pro', 'Office Printer Is Paused'],
    );
  });
});
