// SPDX-License-Identifier: GPL-3.0-or-later
// A process in one of the launcher's lists is the panel's alone: its row
// is named by a random id handed out for one show, never by a hotkey or a
// link, and an app in it is only ever asked to quit. What a press is
// answered with is said as the panel says anything.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { checkItemId, mayHaveHotkey } from '../../../shared/launcher/commands';
import {
  DEEP_LINK_KINDS,
  parseDeepLink,
} from '../../../shared/launcher/deepLink';
import { isProcessItemId } from '../../../shared/launcher/processRows';
import { quitAppWith, saidOf } from '../../../src/launcher/system/ending';
import {
  newProcessRowId,
  ProcessLists,
} from '../../../src/launcher/system/processLists';

describe('a process row is the panel’s alone', () => {
  const uuid = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const id = `process:${uuid}`;

  test('an id not handed out this show names nothing', () => {
    assert.equal(isProcessItemId(id), true);
    assert.equal(checkItemId(id, new Set()), null);
    assert.deepEqual(checkItemId(id, new Set(), { has: (one) => one === id }), {
      kind: 'process',
      itemId: id,
    });
    for (const forged of [
      'process:1',
      'process:../x',
      `process:${uuid}x`,
      'process:',
    ]) {
      assert.equal(
        checkItemId(forged, new Set(), { has: () => true }),
        null,
        forged,
      );
    }
  });

  test('it can have no hotkey and no link', () => {
    assert.equal(mayHaveHotkey(id), false);
    // A link may name one, but no link runs a process row.
    assert.equal(parseDeepLink(`offlane://run/${id}`), id);
    assert.equal(DEEP_LINK_KINDS.includes('process'), false);
  });

  test('what an answer to a press is said as', () => {
    assert.deepEqual(
      saidOf({ kind: 'ask', question: 'Press again to end node' }),
      {
        kind: 'done',
        hide: false,
        confirm: true,
        toast: 'Press again to end node',
      },
    );
    assert.deepEqual(saidOf({ kind: 'refused', why: 'No' }), {
      kind: 'done',
      hide: false,
      toast: 'No',
      slow: true,
    });
  });

  test('an app is asked to quit, never signalled where it can’t be', () => {
    const asked: [number, boolean][] = [];
    const native = {
      runningApps: () => [
        { pid: 10, bundleId: 'a', path: '/A.app', hidden: false, front: false },
      ],
      quitApp: (pid: number, force: boolean) => {
        asked.push([pid, force]);
        return pid === 10;
      },
    };
    const quit = quitAppWith(() => native);
    assert.equal(quit(10, false), 'asked');
    assert.equal(quit(11, false), 'not-an-app');
    assert.equal(quitAppWith(() => null)(10, false), 'refused');
    assert.equal(
      quitAppWith(() => ({ ...native, quitApp: () => false }))(10, true),
      'refused',
    );
    assert.equal(
      quitAppWith(() => ({
        ...native,
        runningApps: () => {
          throw new Error('gone');
        },
      }))(10, false),
      'refused',
    );
    assert.deepEqual(asked, [[10, false]]);
  });
});

describe('the lists', () => {
  test('a new id each time, of the shape a process row has', () => {
    const ids = new Set(Array.from({ length: 50 }, () => newProcessRowId()));
    assert.equal(ids.size, 50);
    for (const id of ids) assert.equal(isProcessItemId(id), true);
  });

  test('a row runs only for an action its list offers, and says where from', async () => {
    const id = newProcessRowId();
    const ran: string[] = [];
    const lists = new ProcessLists([
      {
        has: (one) => one === id,
        actions: () => [
          { id: 'copy-pid', title: 'Copy Process ID', group: 'main' },
        ],
        run: (run, from) => {
          ran.push(`${run.action} ${from}`);
          return { kind: 'done', hide: false };
        },
      },
    ]);
    const run = async (itemId: string, action: 'copy-pid' | 'end-process') =>
      lists.run({ kind: 'process', itemId, action, query: '' }, 'hotkey');
    await run(id, 'copy-pid');
    await assert.rejects(run(id, 'end-process'));
    await assert.rejects(run(newProcessRowId(), 'copy-pid'));
    assert.deepEqual(ran, ['copy-pid hotkey']);
  });
});
