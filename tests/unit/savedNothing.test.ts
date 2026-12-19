// SPDX-License-Identifier: GPL-3.0-or-later
// Which finished tool runs saved nothing, as History is told: one that
// worked and made no file, never one that saved a file or one that
// changed its files in place.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { type ToolHandler, ToolQueue } from '../../src/tools/queue';

// The temporary folder is reached through a link on macOS.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'saved-nothing-')));
after(() => rmSync(root, { recursive: true, force: true }));

/** Saves a file of its input's name. */
const saves: ToolHandler = {
  options: {},
  run: async ({ input, outputPath }) => {
    writeFileSync(outputPath(' small', 'txt'), path.basename(input));
  },
};

/** Works and saves nothing, as a file already as small as it gets. */
const keeps: ToolHandler = {
  options: {},
  run: async ({ outputPath, note }) => {
    // A name asked for but never written isn't saved.
    outputPath(' small', 'txt');
    note('Already as small as it gets.');
  },
};

/** Changes its files where they are, as Batch Rename does. */
const renames: ToolHandler = {
  options: {},
  inPlace: true,
  run: async () => {},
};

/** Fails. */
const breaks: ToolHandler = {
  options: {},
  run: async () => {
    throw new Error('Broken.');
  },
};

test('only a run that worked and made no file saved nothing', async () => {
  const queue = new ToolQueue({
    handlers: new Map([
      ['saves', saves],
      ['keeps', keeps],
      ['renames', renames],
      ['breaks', breaks],
    ]),
    getFfmpeg: () => null,
    getOutputDir: () => root,
  });
  const input = path.join(root, 'a.txt');
  writeFileSync(input, 'a');
  const ended = async (toolId: string) => {
    const [job] = queue.run(toolId, { files: [input], links: [], values: {} });
    await new Promise<void>((resolve) => {
      const check = () => {
        const now = queue.list().find(({ id }) => id === job.id);
        if (now?.status !== 'queued' && now?.status !== 'running') {
          queue.off('job-updated', check);
          resolve();
        }
      };
      queue.on('job-updated', check);
      check();
    });
    return job.id;
  };
  const kept = await ended('keeps');
  assert.equal(queue.savedNothing(kept), true);
  assert.equal(queue.savedNothing(await ended('saves')), false);
  assert.equal(queue.savedNothing(await ended('renames')), false);
  assert.equal(queue.savedNothing(await ended('breaks')), false);
  assert.equal(queue.savedNothing('unknown'), false);
});
