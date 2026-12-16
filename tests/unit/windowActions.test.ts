// SPDX-License-Identifier: GPL-3.0-or-later
// The rows the main window offers for what earlier runs made (What's
// Next?): what the run that made them offers next comes first.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { FileKind } from '../../shared/fileKinds';
import { toolsForKinds } from '../../shared/launcher/fileTools';
import type { NextStep } from '../../shared/launcher/launch';
import type { OutputRef } from '../../shared/tools';
import {
  actionsFor,
  nextFor,
  type WindowActionsDeps,
} from '../../src/launcher/windowActions';
import { loadTools } from './toolLaunches';

const tools = loadTools();
const launches = new Map(
  tools.flatMap(({ id, launch }) => (launch ? [[id, launch] as const] : [])),
);
const ready = tools
  .filter(({ hasHandler }) => hasHandler)
  .map(({ id, name, accepts, oneFile }) => ({
    id,
    name,
    accepts: accepts as FileKind[],
    ...(oneFile && { oneFile }),
  }));

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'window-')));
after(() => rmSync(root, { recursive: true, force: true }));

/** A PDF a run made, and one the person dropped. */
const made = path.join(root, 'Scan-searchable.pdf');
const other = path.join(root, 'Lease-searchable.pdf');
const dropped = path.join(root, 'Lease.pdf');
for (const file of [made, other, dropped]) writeFileSync(file, '%PDF-1.7\n');

/** Job ids of runs, and what each made. */
const SEARCHABLE = '00000000-0000-4000-8000-000000000001';
const SECOND = '00000000-0000-4000-8000-000000000002';
const PLAIN = '00000000-0000-4000-8000-000000000003';
const madeBy: Record<string, string> = {
  [SEARCHABLE]: made,
  [SECOND]: other,
  [PLAIN]: made,
};

const output = (jobId: string): { output: OutputRef } => ({
  output: { source: 'tool', jobId, index: 0 },
});

/** What each run offers next: as the launcher works it out, from the
 *  tool and values the queue kept. */
const ran: Record<string, { toolId: string; format: string }> = {
  [SEARCHABLE]: { toolId: 'extract-text', format: 'Searchable PDF' },
  [SECOND]: { toolId: 'extract-text', format: 'Searchable PDF' },
  [PLAIN]: { toolId: 'compress-pdf', format: '' },
};
const nextOf = (ref: OutputRef): readonly NextStep[] => {
  const one = ran[ref.jobId];
  return launches.get(one.toolId)?.next?.({ format: one.format }) ?? [];
};

function deps(more: Partial<WindowActionsDeps> = {}): WindowActionsDeps {
  return {
    rows: {
      toolsFor: (kinds, names) => toolsForKinds(kinds, ready, [], {}, 0, names),
      launchOf: (id) => launches.get(id),
    },
    filePath: () => null,
    outputPath: (ref) => {
      const file = madeBy[(ref as OutputRef).jobId];
      if (!file) throw new Error('Gone');
      return file;
    },
    valuesOf: () => undefined,
    kindsOf: async (paths) => paths.map((): FileKind => 'pdf'),
    nextOf,
    ...more,
  };
}

/** The titles of the rows shown before anything is typed. */
const shown = async (given: unknown, more?: Partial<WindowActionsDeps>) =>
  (await actionsFor(given, deps(more))).rows
    .filter(({ typed }) => !typed)
    .map(({ title }) => title);

describe('what a run made', () => {
  test('a searchable copy is offered Convert PDF to Word first', async () => {
    const titles = await shown([output(SEARCHABLE)]);
    assert.equal(titles[0], 'Convert PDF to Word');
    assert.equal(
      titles.filter((one) => one === 'Convert PDF to Word').length,
      1,
    );
  });

  test('so are several, when every one offers it', async () => {
    const titles = await shown([output(SEARCHABLE), output(SECOND)]);
    assert.equal(titles[0], 'Convert PDF to Word');
  });

  test('nothing is put first for a file dropped, or with one of them', async () => {
    const plain = await shown([{ path: dropped }]);
    assert.notEqual(plain[0], 'Convert PDF to Word');
    const both = [output(SEARCHABLE), { path: dropped }];
    assert.deepEqual(
      await shown(both),
      await shown(both, { nextOf: undefined }),
    );
  });

  test('nor for a run that offers nothing next', async () => {
    assert.deepEqual(
      await shown([output(PLAIN)]),
      await shown([output(PLAIN)], { nextOf: undefined }),
    );
  });

  test('what can’t be told offers nothing, and the rows are answered', async () => {
    const titles = await shown([output(SEARCHABLE)], {
      nextOf: () => {
        throw new Error('No record');
      },
    });
    assert.ok(titles.length > 0);
    assert.notEqual(titles[0], 'Convert PDF to Word');
  });

  test('a run no longer known is refused, as before', async () => {
    await assert.rejects(
      actionsFor([output('00000000-0000-4000-8000-00000000000f')], deps()),
      /Gone/,
    );
  });
});

describe('what is offered next', () => {
  test('only what every file’s run offers', () => {
    const word = { toolId: 'convert-pdf', choice: 'word' };
    const excel = { toolId: 'convert-pdf', choice: 'excel' };
    const offers: Record<string, NextStep[]> = {
      [SEARCHABLE]: [word, excel],
      [SECOND]: [excel],
      [PLAIN]: [],
    };
    const of = (ref: OutputRef) => offers[ref.jobId];
    assert.deepEqual(nextFor([output(SEARCHABLE)], of), [word, excel]);
    assert.deepEqual(nextFor([output(SEARCHABLE), output(SECOND)], of), [
      excel,
    ]);
    assert.deepEqual(nextFor([output(SEARCHABLE), output(PLAIN)], of), []);
    assert.deepEqual(nextFor([output(SEARCHABLE), { token: 'abc' }], of), []);
    assert.deepEqual(nextFor([], of), []);
    assert.deepEqual(nextFor([output(SEARCHABLE)], undefined), []);
  });

  test('Extract Text offers Convert PDF to Word for a searchable copy only', () => {
    const next = launches.get('extract-text')?.next;
    assert.ok(next);
    assert.deepEqual(next({ format: 'Searchable PDF' }), [
      { toolId: 'convert-pdf', choice: 'word' },
    ]);
    assert.deepEqual(next({ format: 'Plain Text' }), []);
    assert.deepEqual(next({ format: 'Markdown' }), []);
    // What it names is there to run.
    for (const step of next({ format: 'Searchable PDF' })) {
      const choices = launches.get(step.toolId)?.choices ?? [];
      assert.ok(
        choices.some(({ id }) => id === step.choice),
        `${step.toolId}:${step.choice}`,
      );
    }
  });
});
