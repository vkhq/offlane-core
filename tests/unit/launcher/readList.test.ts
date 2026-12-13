// SPDX-License-Identifier: GPL-3.0-or-later
// A list that reads the Mac once it opens: it says it is reading, its rows
// follow, a read that ends after the panel hides is dropped, and what
// changes the Mac runs only for a second press in the panel.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { ViewPatch } from '../../../shared/launcher/views';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { type ListRead, ReadList } from '../../../src/launcher/system/readList';
import { Views } from '../../../src/launcher/views';

const VIEW = {
  label: 'Thing',
  title: 'Things',
  reading: 'Reading things…',
  failed: 'Things couldn’t be read',
};

function setup() {
  const patches: ViewPatch[] = [];
  const views = new Views((patch) => patches.push(patch));
  let now = 0;
  const list = new ReadList({
    views,
    byHand: 'Only from the launcher',
    now: () => now,
  });
  return {
    list,
    patches,
    views,
    later: (ms: number) => {
      now += ms;
    },
  };
}

const itemsOf = (patch: ViewPatch | undefined) => {
  assert.ok(patch?.op === 'set-items');
  return patch.payload.flatMap(({ items }) => items);
};

describe('a list read once it opens', () => {
  test('a row that can’t be run says why, and may have its own name', async () => {
    const { list, patches } = setup();
    const pushed = list.open(VIEW, async () => ({
      sections: [
        {
          rows: [
            { title: 'One', dimmed: 'It’s there already', offers: [] },
            { title: 'Two', label: 'Setting', offers: [] },
          ],
        },
      ],
      empty: 'None',
    }));
    assert.ok(pushed.kind === 'push' && pushed.view.type === 'list');
    assert.equal(pushed.view.searchPlaceholder, 'Search…');
    await list.settled();
    const [one, two] = itemsOf(patches[0]);
    assert.equal(one.subtitle, 'It’s there already');
    assert.equal(one.dimmed, 'It’s there already');
    assert.deepEqual([one.label, two.label], ['Thing', 'Setting']);
  });

  test('says it is reading, then shows its rows', async () => {
    const { list, patches } = setup();
    const done: string[] = [];
    const pushed = list.open(VIEW, async () => ({
      sections: [
        {
          title: 'Some',
          rows: [
            {
              title: 'One',
              offers: [
                {
                  action: 'open',
                  title: 'Open',
                  run: () => {
                    done.push('one');
                    return { kind: 'done', hide: true };
                  },
                },
              ],
            },
          ],
        },
      ],
      empty: 'None',
    }));
    assert.ok(pushed.kind === 'push' && pushed.view.type === 'list');
    assert.equal(pushed.view.sections[0].items[0].title, 'Reading things…');
    assert.deepEqual(pushed.view.sections[0].items[0].actions, []);
    // A row that only says something is called nothing.
    assert.equal(pushed.view.sections[0].items[0].label, '');
    // What is read is sent only once the page has had time to be there.
    await new Promise((done) => setImmediate(done));
    assert.deepEqual(patches, []);
    await list.settled();
    const [row] = itemsOf(patches[0]);
    assert.equal(row.title, 'One');
    assert.deepEqual([row.enter, row.label], ['Open', 'Thing']);
    assert.ok(list.has(row.id));
    assert.deepEqual(
      list.actions(row.id).map(({ id, shortcut }) => [id, shortcut]),
      [['open', '↵']],
    );
    await list.run({ itemId: row.id, action: 'open' } as ProcessRun, 'link');
    assert.deepEqual(done, ['one']);
  });

  test('says what it found when there is nothing, or that it failed', async () => {
    const { list, patches } = setup();
    list.open(VIEW, async () => ({ sections: [{ rows: [] }], empty: 'None' }));
    await list.settled();
    assert.equal(itemsOf(patches[0])[0].title, 'None');
    list.open(VIEW, () => Promise.reject(new Error('no')));
    await list.settled();
    assert.equal(itemsOf(patches[1])[0].title, 'Things couldn’t be read');
  });

  test('a read that ends after the panel hides is dropped', async () => {
    const { list, patches } = setup();
    let finish: (read: ListRead) => void = () => {};
    list.open(
      VIEW,
      () =>
        new Promise<ListRead>((resolve) => {
          finish = resolve;
        }),
    );
    list.clear();
    finish({
      sections: [{ rows: [{ title: 'Late', offers: [] }] }],
      empty: '',
    });
    await list.settled();
    assert.deepEqual(patches, []);
  });

  test('what changes the Mac is asked twice, and only in the panel', async () => {
    const { list, patches, later } = setup();
    let changed = 0;
    list.open(VIEW, async () => ({
      sections: [
        {
          rows: [
            {
              title: 'Risky',
              offers: [
                {
                  action: 'delete',
                  title: 'Cancel It',
                  asks: 'Press ↵ again to cancel it',
                  danger: true,
                  run: () => {
                    changed += 1;
                    return { kind: 'done', hide: false };
                  },
                },
              ],
            },
          ],
        },
      ],
      empty: '',
    }));
    await list.settled();
    const [row] = itemsOf(patches[0]);
    assert.equal(list.actions(row.id)[0].destructive, true);
    const run = { itemId: row.id, action: 'delete' } as ProcessRun;
    for (const from of ['link', 'hotkey', 'script', 'ai'] as const) {
      assert.deepEqual(await list.run(run, from), {
        kind: 'done',
        hide: false,
        toast: 'Only from the launcher',
        slow: true,
      });
      assert.deepEqual(await list.run(run, from), {
        kind: 'done',
        hide: false,
        toast: 'Only from the launcher',
        slow: true,
      });
    }
    assert.equal(changed, 0);
    const first = await list.run(run, 'panel');
    assert.ok(first.kind === 'done' && first.confirm);
    assert.equal(first.toast, 'Press ↵ again to cancel it');
    later(60_000);
    assert.ok((await list.run(run, 'panel')).kind === 'done');
    assert.equal(changed, 0, 'a second press too late asks again');
    await list.run(run, 'panel');
    assert.equal(changed, 1);
    list.clear();
    assert.ok(!list.has(row.id));
    await assert.rejects(Promise.resolve().then(() => list.run(run, 'panel')));
  });
});
