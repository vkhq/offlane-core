// SPDX-License-Identifier: GPL-3.0-or-later
// Pad's pages in main search: found by title and by text, named by their
// random id alone, and what ↵, ⌘↵ and deleting one do.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { LauncherDatabase } from '../../src/launcher/database';
import type { KeySealer } from '../../src/launcher/db';
import { Pad } from '../../src/pad/pages';
import { PadRows, padPath } from '../../src/pad/rows';
import { checkRunRequest } from '../../shared/launcher/commands';
import { PAD_TEXT_SCORE, padItemId } from '../../shared/launcher/pad';
import type { RunResult } from '../../shared/launcher/types';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'pad-rows-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;

const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(text).reverse(),
  decrypt: async (data) => Buffer.from(data).reverse().toString(),
};

function setUp() {
  const dir = path.join(root, String((dirs += 1)));
  const pad = new Pad({ database: new LauncherDatabase({ dir, sealer }), dir });
  const done = {
    opened: [] as string[],
    copied: [] as string[],
    used: [] as string[],
  };
  const rows = new PadRows({
    pad,
    learnt: () => ({ frecency: {}, affinity: {} }),
    recordUse: (itemId) => done.used.push(itemId),
    openPage: (route): RunResult => {
      done.opened.push(route);
      return { kind: 'done', hide: true };
    },
    copy: async (text) => {
      done.copied.push(text);
    },
  });
  /** A run of one of the rows, checked as the page's request is. */
  const run = (itemId: string, action: string) => {
    const checked = checkRunRequest({ itemId, action, query: '' }, new Set(), {
      has: (id) => rows.has(id),
    });
    assert.ok(checked && checked.kind === 'pad', `${action} refused`);
    return rows.run(checked);
  };
  return { pad, rows, done, run };
}

describe('Pad in main search', () => {
  test('finds pages by title, then by text, named by their id alone', async () => {
    const { pad, rows } = setUp();
    const recipes = await pad.create({ text: '# Bread recipes\nflour, water' });
    const plans = await pad.create({ text: '# Weekend\nbake bread on Sunday' });
    await pad.create({ text: '# Other\nnothing' });
    const found = rows.search('bread');
    assert.deepEqual(
      found.map(({ item }) => item.id),
      [padItemId(recipes.id), padItemId(plans.id)],
    );
    assert.equal(found[1].score, PAD_TEXT_SCORE);
    const [first] = found;
    assert.equal(first.item.source, 'pad');
    assert.equal(first.item.title, 'Bread recipes');
    assert.equal(first.item.subtitle, 'flour, water');
    assert.deepEqual(first.item.actions, [
      'open-pad-page',
      'copy-pad-page',
      'delete-pad-page',
      'reset-ranking',
    ]);
    // Nothing of what a page holds is in its id.
    assert.doesNotMatch(first.item.id, /bread/i);
  });

  test('offers nothing for nothing typed, nor before the pages are read', async () => {
    const { pad, rows } = setUp();
    assert.deepEqual(rows.search('bread'), []);
    await pad.create({ text: 'bread' });
    assert.deepEqual(rows.search('  '), []);
    pad.stop();
    assert.deepEqual(rows.search('bread'), []);
  });

  test('a row is acted on only once it was handed out this show', async () => {
    const { pad, rows } = setUp();
    const made = await pad.create({ text: 'Bread' });
    const itemId = padItemId(made.id);
    const ask = () =>
      checkRunRequest(
        { itemId, action: 'open-pad-page', query: '' },
        new Set(),
        { has: (id) => rows.has(id) },
      );
    assert.equal(ask(), null);
    rows.search('bread');
    assert.ok(ask());
    rows.clear();
    assert.equal(ask(), null);
  });

  test('↵ opens the page in Pad, and ⌘↵ copies its text', async () => {
    const { pad, rows, done, run } = setUp();
    const made = await pad.create({ text: '# Bread\nflour' });
    rows.search('bread');
    const itemId = padItemId(made.id);
    assert.deepEqual(await run(itemId, 'open-pad-page'), {
      kind: 'done',
      hide: true,
    });
    assert.deepEqual(done.opened, [padPath(made.id)]);
    const copied = await run(itemId, 'copy-pad-page');
    assert.equal(
      copied.kind === 'done' && copied.toast,
      'Copied: press ⌘V to paste',
    );
    assert.deepEqual(done.copied, ['# Bread\nflour']);
    assert.deepEqual(done.used, [itemId, itemId]);
  });

  test('deleting asks twice, then puts the page in the bin', async () => {
    const { pad, rows, run } = setUp();
    const made = await pad.create({ text: 'Bread' });
    rows.search('bread');
    const itemId = padItemId(made.id);
    const first = await run(itemId, 'delete-pad-page');
    assert.equal(first.kind === 'done' && first.confirm, true);
    assert.equal((await pad.list({ limit: 5 })).pages.length, 1);
    const second = await run(itemId, 'delete-pad-page');
    assert.match(second.kind === 'done' ? String(second.toast) : '', /bin/);
    assert.equal((await pad.list({ bin: true, limit: 5 })).pages.length, 1);
    assert.equal(rows.has(itemId), false);
    assert.deepEqual(rows.search('bread'), []);
  });

  test('a page deleted since it was listed isn’t opened', async () => {
    const { pad, rows, done, run } = setUp();
    const made = await pad.create({ text: 'Bread' });
    rows.search('bread');
    await pad.remove(made.id);
    await pad.purge(made.id);
    await assert.rejects(
      run(padItemId(made.id), 'open-pad-page'),
      /isn’t there/,
    );
    assert.deepEqual(done.opened, []);
  });
});
