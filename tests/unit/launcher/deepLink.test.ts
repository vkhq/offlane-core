// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  APP_COMMANDS,
  checkRunRequest,
  describeActions,
  mayDeepLink,
} from '../../../shared/launcher/commands';
import { deepLinkFor, parseDeepLink } from '../../../shared/launcher/deepLink';
import { settingItems } from '../../../shared/launcher/settingsPanes';

describe('a link that runs an item', () => {
  test('is its id after offlane://run/, written as it is', () => {
    assert.equal(
      deepLinkFor('command:system-sleep'),
      'offlane://run/command:system-sleep',
    );
    assert.equal(
      deepLinkFor('tool:video-to-gif'),
      'offlane://run/tool:video-to-gif',
    );
    assert.equal(
      deepLinkFor('app:com.apple.Safari'),
      'offlane://run/app:com.apple.Safari',
    );
  });

  test('reads back as the same id, for every command, pane and kind', () => {
    const ids = [
      ...APP_COMMANDS.map(({ id }) => id),
      ...settingItems.map(({ id }) => id),
      'tool:compress-video',
      'app:com.apple.Safari',
      'app:com.example.My-App_2',
      'quicklink:3f9a1c',
      `script:${'ab'.repeat(16)}`,
    ];
    for (const id of ids) {
      const link = deepLinkFor(id);
      assert.equal(parseDeepLink(link), id, id);
      assert.ok(!/[\s?#]/.test(link), link);
    }
  });

  test('whatever an id holds, the link has one part and reads back whole', () => {
    for (const id of ['quicklink:a b', 'quicklink:a?b#c', 'quicklink:é%41']) {
      assert.equal(parseDeepLink(deepLinkFor(id)), id);
    }
    assert.equal(parseDeepLink('OFFLANE://RUN/tool:a'), 'tool:a');
  });

  test('anything else is no link', () => {
    for (const link of [
      undefined,
      null,
      7,
      {},
      '',
      'offlane://run/',
      'offlane://run',
      'offlane://open/tool:a',
      'offlane:run/tool:a',
      'https://run/tool:a',
      'file:///run/tool:a',
      ' offlane://run/tool:a',
      'offlane://run/tool:a/more',
      'offlane://run/tool:a?x=1',
      'offlane://run/tool:a#x',
      'offlane://run/tool:a b',
      'offlane://run/tool:a\n',
      // A path, written so it isn't seen at first.
      'offlane://run/app:%2FApplications%2FSafari.app',
      'offlane://run/file:..%5C..%5Cx',
      'offlane://run/tool:a%00',
      'offlane://run/tool:%E0%A4%A',
      `offlane://run/tool:${'a'.repeat(1100)}`,
    ]) {
      assert.equal(parseDeepLink(link), null, String(link));
    }
  });
});

describe('Copy Deep Link', () => {
  const toolIds = new Set(['compress-video']);
  const known = { has: () => true };
  const offered = (itemId: string) =>
    checkRunRequest(
      { itemId, action: 'copy-deep-link', query: '' },
      toolIds,
      known,
    ) !== null;

  test('is offered for what runs by its id alone on any day', () => {
    for (const id of [
      'tool:compress-video',
      'command:history',
      'command:system-sleep',
      'app:com.apple.Safari',
      settingItems[0].id,
      'quicklink:3f9a1c',
      `script:${'ab'.repeat(16)}`,
    ]) {
      assert.equal(offered(id), true, id);
    }
  });

  test('is refused for what is only there now', () => {
    for (const id of [
      'file:/Users/me/a.mov',
      'output:/Users/me/a.mp4',
      'clip:4',
      'calc:answer',
      'timer:t1',
      'held:h1:trim-video',
      'run:r1',
      'hint:finder',
      'snippet:abc',
    ]) {
      assert.equal(offered(id), false, id);
    }
  });

  test('is refused for a command asked for twice, or one never listed', () => {
    const twice = APP_COMMANDS.filter((command) => 'confirm' in command);
    const unlisted = APP_COMMANDS.filter((command) => 'unlisted' in command);
    assert.ok(twice.length > 0 && unlisted.length > 0);
    for (const { id } of [...twice, ...unlisted]) {
      assert.equal(mayDeepLink(id), false, id);
      assert.equal(offered(id), false, id);
      assert.ok(
        !describeActions({ kind: 'command', itemId: id, id }).some(
          (action) => action.id === 'copy-deep-link',
        ),
        id,
      );
    }
  });
});
