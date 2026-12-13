// SPDX-License-Identifier: GPL-3.0-or-later
// Search Recordings in the launcher: off says so, rows are handed out only
// while the list is open, Show More pages, ↵ opens the recording at its
// moment, and Leave Out of Search takes a recording's words away.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { checkRunRequest } from '../../../shared/launcher/commands';
import type { ViewPatch, ViewSection } from '../../../shared/launcher/views';
import {
  SAID_MORE_ID,
  SAID_PAGE,
  SAID_WORDS,
  type SaidMoment,
} from '../../../shared/recordings/said';
import { SearchRecordings } from '../../../src/launcher/features/searchRecordings';
import { Views } from '../../../src/launcher/views';
import type { FoundSaid } from '../../../src/recordings/saidIndex';

const found = (count: number, key = 'k'): FoundSaid[] =>
  Array.from({ length: count }, (_, order) => ({
    key,
    title: 'Weekly',
    source: 'library',
    at: order * 2,
    text: `budget line ${order}`,
    modified: 1,
    order,
  }));

function world(options: { on?: boolean; hits?: number } = {}) {
  const patches: ViewPatch[] = [];
  const views = new Views((patch) => patches.push(patch));
  let hits = found(options.hits ?? 3);
  const leftOut: string[] = [];
  const opened: SaidMoment[] = [];
  let looks = 0;
  let gone = false;
  const feature = new SearchRecordings({
    index: {
      get: () => ({ on: options.on ?? true, transcribe: false }),
      find: async (query) => (query ? hits : []),
      hasAny: async () => hits.length > 0,
      changed: async () => {
        looks += 1;
      },
      leaveOut: async (key) => {
        leftOut.push(key);
        hits = hits.filter((hit) => hit.key !== key);
        return true;
      },
    },
    momentOf: async (key, at) =>
      gone ? null : { recording: key, at: at ?? 0 },
    open: (moment) => {
      opened.push(moment);
      return { kind: 'done', hide: true };
    },
    views,
  });
  return {
    feature,
    views,
    patches,
    leftOut,
    opened,
    looks: () => looks,
    goneNow: () => {
      gone = true;
    },
  };
}

const rowsOf = (sections: ViewSection[]) =>
  sections.flatMap(({ items }) => items);

async function openAndSearch(w: ReturnType<typeof world>, query: string) {
  const pushed = await w.feature.open();
  assert.equal(pushed.kind, 'push');
  const viewId = (pushed as { viewId: string }).viewId;
  const rows = rowsOf(await w.views.search(viewId, query));
  return { viewId, rows };
}

const run = (itemId: string, action: string) => {
  const checked = checkRunRequest({ itemId, action, query: '' }, new Set(), {
    has: () => true,
  });
  assert.ok(checked && checked.kind === 'said', `${itemId} ${action}`);
  return checked;
};

describe('Search Recordings', () => {
  test('turned off, it says so and opens nothing', async () => {
    const w = world({ on: false });
    assert.deepEqual(await w.feature.open(), {
      kind: 'done',
      hide: false,
      toast: SAID_WORDS.off,
    });
    assert.equal(w.looks(), 0);
  });

  test('opening looks at the recordings again, and lists what is typed', async () => {
    const w = world();
    const { rows } = await openAndSearch(w, 'budget');
    assert.equal(w.looks(), 1);
    assert.equal(rows.length, 3);
    assert.equal(rows[0].title, 'budget line 0');
    assert.equal(rows[0].subtitle, 'Weekly · 0:00');
    assert.ok(rows.every(({ id }) => w.feature.has(id)));
    // Nothing typed lists nothing.
    const empty = await w.feature.open();
    assert.deepEqual(
      await w.views.search((empty as { viewId: string }).viewId, ''),
      [],
    );
  });

  test('↵ opens the recording at that moment', async () => {
    const w = world();
    const { rows } = await openAndSearch(w, 'budget');
    const result = await w.feature.run(run(rows[2].id, 'open-moment'));
    assert.deepEqual(result, { kind: 'done', hide: true });
    assert.deepEqual(w.opened, [{ recording: 'k', at: 4 }]);
  });

  test('a recording gone since says so, and is looked at again', async () => {
    const w = world();
    const { rows } = await openAndSearch(w, 'budget');
    w.goneNow();
    const result = await w.feature.run(run(rows[0].id, 'open-moment'));
    assert.deepEqual(result, {
      kind: 'done',
      hide: false,
      toast: SAID_WORDS.gone,
    });
    assert.deepEqual(w.opened, []);
    assert.equal(w.looks(), 2);
  });

  test('Show More lists the next page', async () => {
    const w = world({ hits: 130 });
    const { rows, viewId } = await openAndSearch(w, 'budget');
    assert.equal(rows.length, SAID_PAGE + 1);
    assert.equal(rows.at(-1)?.id, SAID_MORE_ID);
    assert.ok(w.feature.has(SAID_MORE_ID));
    await w.feature.run(run(SAID_MORE_ID, 'show-more'));
    const patch = w.patches.at(-1);
    assert.ok(patch && patch.op === 'set-items' && patch.viewId === viewId);
    assert.equal(rowsOf(patch.payload).length, 2 * SAID_PAGE + 1);
    // The more row only shows more.
    await assert.rejects(w.feature.run(run(SAID_MORE_ID, 'open-moment')));
  });

  test('Leave Out of Search takes the recording’s rows away', async () => {
    const w = world();
    const { rows } = await openAndSearch(w, 'budget');
    const result = await w.feature.run(run(rows[1].id, 'leave-out'));
    assert.deepEqual(result, {
      kind: 'done',
      hide: false,
      toast: SAID_WORDS.leftOut,
    });
    assert.deepEqual(w.leftOut, ['k']);
    const patch = w.patches.at(-1);
    assert.ok(patch && patch.op === 'set-items');
    assert.deepEqual(patch.payload, []);
  });

  test('only rows handed out while the list is open are taken', async () => {
    const w = world();
    const { rows } = await openAndSearch(w, 'budget');
    await assert.rejects(w.feature.run(run('said:999', 'open-moment')));
    w.feature.clear();
    assert.equal(w.feature.has(rows[0].id), false);
    assert.equal(w.feature.has(SAID_MORE_ID), false);
    await assert.rejects(w.feature.run(run(rows[0].id, 'open-moment')));
    assert.deepEqual(w.opened, []);
    // An action a row doesn't have is refused before it reaches here.
    assert.equal(
      checkRunRequest(
        { itemId: rows[0].id, action: 'trash', query: '' },
        new Set(),
        { has: () => true },
      ),
      null,
    );
  });

  test('a row’s ⌘K lists its own actions', async () => {
    const w = world();
    const { rows } = await openAndSearch(w, 'budget');
    const actions = w.feature.actions({ kind: 'said', itemId: rows[0].id });
    assert.deepEqual(
      actions.map(({ id, title, group }) => [id, title, group]),
      [
        ['open-moment', 'Play from Here', 'main'],
        ['leave-out', 'Leave Out of Search', 'danger'],
      ],
    );
  });
});
