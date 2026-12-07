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
  test('a tool: Open (↵), Background Tab (⌘↵), an alias, a hotkey, a pin, Hide, Reset Ranking', () => {
    const item = checkItemId('tool:trim-video', toolIds);
    assert.ok(item);
    assert.deepEqual(
      describeActions(item).map((action) => {
        // Its words are the panel's, tested there.
        const copy = { ...action };
        delete copy.keywords;
        return copy;
      }),
      [
        {
          id: 'open',
          title: 'Open Tool',
          group: 'main',
          shortcut: '↵',
          toolId: 'trim-video',
        },
        {
          id: 'open-background',
          title: 'Open in Background Tab',
          group: 'main',
          shortcut: '⌘↵',
          toolId: 'trim-video',
        },
        {
          id: 'set-alias',
          title: 'Set Alias…',
          group: 'main',
          shortcut: undefined,
        },
        {
          id: 'set-hotkey',
          title: 'Set Hotkey…',
          group: 'main',
          shortcut: undefined,
        },
        {
          id: 'copy-deep-link',
          title: 'Copy Deep Link',
          group: 'main',
          shortcut: undefined,
        },
        // Main offers Pin or Unpin, as it is (see Pins).
        { id: 'pin', title: 'Pin', group: 'main', shortcut: '⌘⇧P' },
        { id: 'unpin', title: 'Unpin', group: 'main', shortcut: '⌘⇧P' },
        {
          id: 'hide-item',
          title: 'Hide from Launcher',
          group: 'main',
          shortcut: undefined,
        },
        {
          id: 'reset-ranking',
          title: 'Reset Ranking',
          group: 'main',
          shortcut: undefined,
        },
      ],
    );
  });

  test('a command: Run (↵), the same others, and no ⌘↵', () => {
    const item = checkItemId('command:history', toolIds);
    assert.ok(item);
    assert.deepEqual(
      describeActions(item).map(({ id, shortcut }) => [id, shortcut]),
      [
        ['run', '↵'],
        ['set-alias', undefined],
        ['set-hotkey', undefined],
        ['copy-deep-link', undefined],
        ['pin', '⌘⇧P'],
        ['unpin', '⌘⇧P'],
        ['hide-item', undefined],
        ['reset-ranking', undefined],
      ],
    );
    // A command is disabled; a tool or an app is only hidden.
    const titleOf = (of: typeof item) =>
      describeActions(of).find(({ id }) => id === 'hide-item')?.title;
    assert.equal(titleOf(item), 'Disable Command');
    const tool = checkItemId('tool:trim-video', toolIds);
    assert.ok(tool);
    assert.equal(titleOf(tool), 'Hide from Launcher');
  });

  test('checkItemId refuses what checkRunRequest would', () => {
    for (const itemId of ['command:rm-rf', 'tool:format-disk', 7, null]) {
      assert.equal(checkItemId(itemId, toolIds), null, String(itemId));
    }
  });
});

describe('the calculator', () => {
  const calc = { result: '1,000', copy: '1000', expression: '500 × 2' };
  const request = {
    itemId: 'calc:answer',
    action: 'copy-result',
    query: '500*2',
    calc,
  };

  test('its answer, copied, passes with what it is', () => {
    const expected = { kind: 'calc', itemId: 'calc:answer', query: '500*2' };
    for (const action of ['copy-result', 'copy-expression']) {
      assert.deepEqual(check({ ...request, action }), {
        ...expected,
        action,
        calc,
      });
    }
  });

  test('an answer that isn’t one, or another action, is refused', () => {
    for (const bad of [undefined, {}, { ...calc, copy: 'a\nb' }]) {
      assert.equal(check({ ...request, calc: bad }), null);
    }
    assert.equal(check({ ...request, action: 'open' }), null);
    assert.equal(check({ ...request, action: 'reset-ranking' }), null);
  });

  test('one kept passes only if it is, and never with an answer', () => {
    const kept = { ...request, itemId: 'calc:5' };
    assert.equal(check(kept), null);
    assert.deepEqual(checkRunRequest(kept, toolIds, new Set(['calc:5'])), {
      kind: 'calc',
      itemId: 'calc:5',
      action: 'copy-result',
      query: '500*2',
    });
  });

  test('its actions, as listed', () => {
    assert.deepEqual(
      describeActions({ kind: 'calc', itemId: 'calc:answer' }).map(
        ({ title, shortcut }) => [title, shortcut],
      ),
      [
        ['Copy Answer', '↵'],
        ['Copy Calculation', '⌘↵'],
      ],
    );
  });
});

describe('quicklinks', () => {
  const known = new Set(['quicklink:a']);
  const ask = (more: object) =>
    checkRunRequest(
      { itemId: 'quicklink:a', action: 'open', query: 'yt', ...more },
      toolIds,
      known,
    );

  test('one that is kept passes, with what it is filled with', () => {
    assert.deepEqual(ask({ args: { query: 'cats' } }), {
      kind: 'quicklink',
      itemId: 'quicklink:a',
      id: 'a',
      action: 'open',
      query: 'yt',
      args: { query: 'cats' },
    });
    for (const action of ['fill', 'edit', 'delete', 'reset-ranking']) {
      assert.ok(ask({ action }), action);
    }
  });

  test('one that isn’t, another action, or odd arguments are refused', () => {
    assert.equal(ask({ itemId: 'quicklink:b' }), null);
    assert.equal(ask({ action: 'reveal' }), null);
    for (const args of [
      null,
      'x',
      ['x'],
      { a: 1 },
      { a: 'x'.repeat(1001) },
      { a: '', b: '', c: '', d: '' },
    ]) {
      assert.equal(ask({ args }), null);
    }
  });

  test('one in the library can be added, and nothing else', () => {
    const add = { itemId: 'library:youtube', action: 'add', query: '' };
    assert.equal(check(add)?.kind, 'library');
    assert.equal(check({ ...add, itemId: 'library:nope' }), null);
    assert.equal(check({ ...add, action: 'open' }), null);
  });
});
