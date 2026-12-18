// SPDX-License-Identifier: GPL-3.0-or-later
// A launcher sends a new search for each key. On a core put together as its
// own process does and served on a real socket, with enough apps that one
// search takes a while: a search that a later one takes the place of stops
// at once and answers that it was superseded, the later one is answered as
// soon as if it had come alone, and with the same rows, and nothing of the
// dropped one is left running. The whole suite runs at once on a shared
// machine, so each timing is the best of several tries, with room.

import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, describe, test } from 'node:test';

import {
  appClient,
  type BenchCore,
  startBenchCore,
} from '../scripts/core-bench';
import {
  type NativeSearchAnswer,
  SUPERSEDED_ID,
} from '../shared/core/launcherApi';
import type { SearchResponse } from '../shared/launcher/types';
import type { CoreClient } from '../src/client/client';

/** Enough apps that ranking them is work the next key would wait for. */
const APPS = 4000;
const TRIES = 5;

/** The rows of an answer, by id, in order, with what is selected. */
const rowsOf = (answer: NativeSearchAnswer) => ({
  sections: answer.sections.map(({ heading, items }) => ({
    heading,
    ids: items.map(({ id }) => id),
  })),
  notes: answer.notes,
  selected: answer.selected,
});

describe('a search that a later one takes the place of', () => {
  let bench: BenchCore;
  let client: CoreClient;
  let seq = 1;

  const ask = (text: string) =>
    client.call<NativeSearchAnswer>('launcher.native.search', {
      text,
      seq: seq++,
    });

  /** How long `text` takes to be answered when it comes alone. */
  const alone = async (text: string) => {
    const start = performance.now();
    const answer = await ask(text);
    return { ms: performance.now() - start, answer };
  };

  before(async () => {
    bench = await startBenchCore({ apps: APPS, pdfPages: 1 });
    client = await appClient(bench.socket, bench.dev);
    // As a person would, before the keys that are timed.
    for (const text of ['s', 'st', 'stu', 'b', 'bx']) await ask(text);
  });

  after(async () => {
    client?.close();
    await bench?.close();
  });

  test('stops at once; the next is answered as soon as if it came alone, with the same rows', async () => {
    let best = Infinity;
    let bestAlone = Infinity;
    let lone: NativeSearchAnswer | null = null;
    for (let i = 0; i < TRIES; i++) {
      const one = await alone('bx stud');
      bestAlone = Math.min(bestAlone, one.ms);
      lone = one.answer;
    }
    assert.ok(lone && !lone.superseded);
    for (let i = 0; i < TRIES; i++) {
      // The slow search is under way, part way through ranking the apps,
      // when the next key's comes.
      // The next key is timed from when it was due: a core that never
      // gave way would keep this process from sending it on time, as it
      // keeps a launcher's request unread.
      const wait = Math.max(1, bestAlone / 3);
      const start = performance.now() + wait;
      const first = ask('studio');
      await sleep(wait);
      const next = ask('bx stud');
      const answered = next.then(() => performance.now() - start);
      const [dropped, kept, ms] = await Promise.all([first, next, answered]);
      best = Math.min(best, ms);
      // The first is dropped, with nothing in it; the next is whole, and
      // the same as when it came alone.
      assert.equal(dropped.superseded, true);
      assert.equal(dropped.done, true);
      // Lower than any seq a face sends, so a face that doesn't know
      // `superseded` drops it as older all the same.
      assert.equal(dropped.seq, SUPERSEDED_ID);
      assert.deepEqual(dropped.sections, []);
      assert.equal(kept.superseded, undefined);
      assert.deepEqual(rowsOf(kept), rowsOf(lone));
    }
    // Had the first been searched to its end, the next would have waited
    // for the rest of it: about two thirds again as long as alone.
    assert.ok(
      best < bestAlone * 1.3 + 2,
      `${best.toFixed(1)} ms, against ${bestAlone.toFixed(1)} ms alone`,
    );
  });

  test('keys a few ms apart: only the last is answered, and it is whole', async () => {
    const word = 'bx studio';
    const asked: Promise<NativeSearchAnswer>[] = [];
    for (let k = 1; k <= word.length; k++) {
      asked.push(ask(word.slice(0, k)));
      if (k < word.length) await sleep(2);
    }
    const answers = await Promise.all(asked);
    const last = answers.at(-1);
    assert.ok(last && !last.superseded);
    assert.deepEqual(rowsOf(last), rowsOf(await ask(word)));
    assert.ok(answers.slice(0, -1).some((answer) => answer.superseded));
  });

  test('nothing of a dropped search is left running', async () => {
    const first = ask('studio');
    await sleep(1);
    const next = ask('stu');
    assert.equal((await first).superseded, true);
    await next;
    // A turn for the answer just written, and then none.
    await sleep(5);
    assert.deepEqual(
      process.getActiveResourcesInfo().filter((kind) => kind === 'Immediate'),
      [],
    );
  });

  test('the page’s search is superseded as the face’s is', async () => {
    const first = client.call<SearchResponse>('launcher.search', {
      requestId: 101,
      query: 'studio',
    });
    await sleep(1);
    const next = await client.call<SearchResponse>('launcher.search', {
      requestId: 102,
      query: 'bx',
    });
    const dropped = await first;
    assert.deepEqual(dropped, {
      requestId: SUPERSEDED_ID,
      items: [],
      superseded: true,
    });
    assert.equal(next.superseded, undefined);
    assert.ok(next.items.length > 0);
  });

  test('cancelling stops the search under way, with a seq no face sent', async () => {
    const first = ask('studio');
    await sleep(1);
    await client.call('launcher.cancel');
    const dropped = await first;
    assert.equal(dropped.superseded, true);
    // The face's newest seq was this search's own: an answer carrying it
    // would be drawn, empty, by a face that doesn't know `superseded`.
    assert.ok(dropped.seq < 0);
  });

  test('one connection’s search never takes the place of another’s', async () => {
    const other = await appClient(bench.socket, bench.dev);
    try {
      const mine = ask('studio');
      await sleep(1);
      const theirs = other.call<NativeSearchAnswer>('launcher.native.search', {
        text: 'bx',
        seq: 1,
      });
      const [kept, also] = await Promise.all([mine, theirs]);
      assert.equal(kept.superseded, undefined);
      assert.ok(kept.sections.length > 0);
      assert.equal(also.superseded, undefined);
    } finally {
      other.close();
    }
  });

  test('one connection’s cancel never ends another’s search', async () => {
    const other = await appClient(bench.socket, bench.dev);
    try {
      const mine = ask('studio');
      await sleep(1);
      await other.call('launcher.cancel');
      const kept = await mine;
      assert.equal(kept.superseded, undefined);
      assert.ok(kept.sections.length > 0);
    } finally {
      other.close();
    }
  });
});
