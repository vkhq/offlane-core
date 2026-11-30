import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  APP_COMMANDS,
  checkItemId,
  checkRunRequest,
  describeActions,
} from '../../shared/launcher/commands';

const toolIds = new Set(['trim-video', 'video-to-gif']);
const check = (request: unknown) => checkRunRequest(request, toolIds);

describe('checkRunRequest', () => {
  test('a known tool, opened, passes', () => {
    assert.deepEqual(
      check({ itemId: 'tool:trim-video', action: 'open', query: 'trim' }),
      {
        kind: 'tool',
        itemId: 'tool:trim-video',
        toolId: 'trim-video',
        action: 'open',
        query: 'trim',
      },
    );
  });

  test('every app command, run, passes', () => {
    for (const { id } of APP_COMMANDS) {
      assert.deepEqual(check({ itemId: id, action: 'run', query: '' }), {
        kind: 'command',
        itemId: id,
        id,
        action: 'run',
        query: '',
      });
    }
  });

  test('a forged command id is refused', () => {
    assert.equal(
      check({ itemId: 'command:rm-rf', action: 'run', query: '' }),
      null,
    );
  });

  test('a tool main doesn’t know is refused', () => {
    assert.equal(
      check({ itemId: 'tool:format-disk', action: 'open', query: '' }),
      null,
    );
  });

  test('ids that only look like tools are refused', () => {
    for (const itemId of [
      'tool:../../etc',
      'tool:Trim-Video',
      'tool:',
      ' tool:trim-video',
      'tool:trim-video ',
      'app:trim-video',
    ]) {
      assert.equal(check({ itemId, action: 'open', query: '' }), null, itemId);
    }
  });

  test('an action the item doesn’t have is refused', () => {
    assert.equal(
      check({ itemId: 'tool:trim-video', action: 'run', query: '' }),
      null,
    );
    assert.equal(
      check({ itemId: 'command:history', action: 'open', query: '' }),
      null,
    );
    assert.equal(
      check({ itemId: 'command:history', action: 'delete', query: '' }),
      null,
    );
  });

  test('malformed requests are refused', () => {
    for (const request of [
      null,
      undefined,
      'tool:trim-video',
      42,
      {},
      { itemId: 'command:history', action: 'run' },
      { itemId: 'command:history', action: 'run', query: 7 },
      { itemId: 7, action: 'run', query: '' },
      { itemId: 'command:history', action: 'run', query: 'x'.repeat(1001) },
    ]) {
      assert.equal(check(request), null, JSON.stringify(request));
    }
  });
});

describe('the other actions', () => {
  test('a tool opens in a background tab, or has its ranking reset', () => {
    for (const action of ['open-background', 'reset-ranking']) {
      assert.equal(
        check({ itemId: 'tool:trim-video', action, query: '' })?.action,
        action,
      );
    }
  });

  test('a command can have its ranking reset, but not open in a tab', () => {
    assert.ok(
      check({ itemId: 'command:history', action: 'reset-ranking', query: '' }),
    );
    assert.equal(
      check({
        itemId: 'command:history',
        action: 'open-background',
        query: '',
      }),
      null,
    );
  });
});

describe('describeActions', () => {
  test('a tool has three: Open (↵), Background Tab (⌘↵), Reset Ranking', () => {
    const item = checkItemId('tool:trim-video', toolIds);
    assert.ok(item);
    assert.deepEqual(describeActions(item), [
      { id: 'open', title: 'Open Tool', shortcut: '↵', toolId: 'trim-video' },
      {
        id: 'open-background',
        title: 'Open in Background Tab',
        shortcut: '⌘↵',
        toolId: 'trim-video',
      },
      { id: 'reset-ranking', title: 'Reset Ranking', shortcut: undefined },
    ]);
  });

  test('a command has two: Run (↵) and Reset Ranking, with no ⌘↵', () => {
    const item = checkItemId('command:history', toolIds);
    assert.ok(item);
    assert.deepEqual(
      describeActions(item).map(({ id, shortcut }) => [id, shortcut]),
      [
        ['run', '↵'],
        ['reset-ranking', undefined],
      ],
    );
  });

  test('checkItemId refuses what checkRunRequest would', () => {
    for (const itemId of ['command:rm-rf', 'tool:format-disk', 7, null]) {
      assert.equal(checkItemId(itemId, toolIds), null, String(itemId));
    }
  });
});
