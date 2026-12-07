import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  actionTitle,
  checkItemId,
  checkRunRequest,
} from '../../shared/launcher/commands';
import {
  checkScriptArgs,
  cleanOutput,
  interpreterOf,
  lastLine,
  MAX_ARGUMENT,
  newScriptNames,
  parseRefresh,
  parseScriptMeta,
  scriptFallbackIdOf,
  scriptFallbackItemId,
  scriptIdOf,
  scriptItemId,
  scriptTemplate,
  typedArgument,
} from '../../shared/launcher/scripts';

describe('what a script says of itself', () => {
  test('its title, mode, arguments and icon, from comments near its top', () => {
    const meta = parseScriptMeta(`#!/bin/sh
# @offlane.title Say Hello
# @offlane.mode full
# @offlane.argument1 {"placeholder": "Name"}
# @offlane.argument2 {"placeholder": "Greeting", "optional": true}
# @offlane.icon sparkles
echo "Hello $1"
`);
    assert.deepEqual(meta, {
      title: 'Say Hello',
      mode: 'full',
      arguments: [
        { placeholder: 'Name', optional: false },
        { placeholder: 'Greeting', optional: true },
      ],
      icon: 'sparkles',
    });
    // Other comment styles, and the mode's longer name.
    assert.deepEqual(
      parseScriptMeta(
        '// @offlane.title Node one\n// @offlane.mode fullOutput',
      ),
      { title: 'Node one', mode: 'full', arguments: [] },
    );
    assert.equal(parseScriptMeta('-- @offlane.title Lua')?.mode, 'compact');
  });

  test('a file with no title isn’t a command', () => {
    assert.equal(parseScriptMeta('#!/bin/sh\necho hi\n'), null);
    assert.equal(parseScriptMeta('# @offlane.title   \n'), null);
    assert.equal(parseScriptMeta(''), null);
    // Past the first 4 KB, it isn't read.
    assert.equal(
      parseScriptMeta(`${'#\n'.repeat(2100)}# @offlane.title Late`),
      null,
    );
  });

  test('what it says is untrusted: cut short, made plain, and only our icons', () => {
    const meta = parseScriptMeta(
      [
        `# @offlane.title ${'A'.repeat(200)}`,
        '# @offlane.icon ../../etc/passwd',
        '# @offlane.mode rm -rf',
        `# @offlane.argument1 {"placeholder": "${'p'.repeat(100)}"}`,
        '# @offlane.argument2 not json',
        '# @offlane.argument3 {"placeholder": "after a bad one"}',
      ].join('\n'),
    );
    assert.equal(meta?.title.length, 80);
    assert.equal(meta?.icon, undefined);
    assert.equal(meta?.mode, 'compact');
    assert.equal(meta?.arguments.length, 1);
    assert.equal(meta?.arguments[0].placeholder.length, 40);
    // Control and invisible characters are dropped from what is shown.
    assert.equal(
      parseScriptMeta('# @offlane.title Hi\u0007\u202ethere\u200b\t!')?.title,
      'Hi there !',
    );
    // A title said twice: the first counts.
    assert.equal(
      parseScriptMeta('# @offlane.title One\n# @offlane.title Two')?.title,
      'One',
    );
    // Never throws, whatever it is given.
    for (const odd of [
      '\u0000'.repeat(5000),
      '@offlane.argument1 {',
      '\ud800',
    ]) {
      assert.doesNotThrow(() => parseScriptMeta(odd));
    }
  });

  test('the program its first line names', () => {
    assert.equal(interpreterOf('#!/usr/bin/env python3\n'), '/usr/bin/env');
    assert.equal(interpreterOf('#! /bin/zsh -f\n'), '/bin/zsh');
    assert.equal(interpreterOf('echo hi'), null);
  });
});

describe('a script’s output', () => {
  test('is text: escape codes and control characters taken out', () => {
    assert.equal(cleanOutput('\x1b[31mred\x1b[0m plain'), 'red plain');
    assert.equal(cleanOutput('\x1b]0;window title\x07after'), 'after');
    assert.equal(
      cleanOutput('\x1b]8;;https://x\x1b\\link\x1b]8;;\x1b\\'),
      'link',
    );
    assert.equal(cleanOutput('a\rb\r\nc\x00d\x08e\tf'), 'a\nb\ncde\tf');
    assert.equal(cleanOutput('\x9b2Jcleared'), 'cleared');
    assert.equal(cleanOutput('safe\u202eevil'), 'safeevil');
    // Markdown and HTML are just text: nothing here reads them.
    assert.equal(cleanOutput('```\n<img src=x>'), '```\n<img src=x>');
  });

  test('its last line is what silent and compact say', () => {
    assert.equal(lastLine('one\ntwo\n\n  \n'), 'two');
    assert.equal(lastLine('\x1b[32mDone\x1b[0m\n'), 'Done');
    assert.equal(lastLine(''), '');
    assert.equal(lastLine('x'.repeat(500)).length, 200);
  });
});

describe('naming and running a script from the page', () => {
  test('only by an id main made, one it listed', () => {
    const id = 'f'.repeat(32);
    assert.equal(scriptIdOf(scriptItemId(id)), id);
    for (const forged of [
      'script:/bin/sh',
      'script:hello.sh',
      'script:F'.repeat(2),
    ]) {
      assert.equal(scriptIdOf(forged), null, forged);
      assert.equal(checkItemId(forged, new Set(), { has: () => true }), null);
    }
    assert.equal(checkItemId(scriptItemId(id), new Set()), null);
    assert.deepEqual(
      checkRunRequest(
        { itemId: scriptItemId(id), action: 'run-script', query: '' },
        new Set(),
        { has: () => true },
      ),
      {
        kind: 'script',
        itemId: scriptItemId(id),
        id,
        action: 'run-script',
        query: '',
      },
    );
    assert.equal(
      checkRunRequest(
        { itemId: scriptItemId(id), action: 'trash', query: '' },
        new Set(),
        { has: () => true },
      ),
      null,
    );
  });

  test('its arguments: as many as asked for, of sane length', () => {
    const wanted = [
      { placeholder: 'A', optional: false },
      { placeholder: 'B', optional: true },
    ];
    assert.deepEqual(checkScriptArgs(['x', ''], wanted), ['x', '']);
    assert.equal(checkScriptArgs(['', 'y'], wanted), null);
    assert.equal(checkScriptArgs(['x'], wanted), null);
    assert.equal(checkScriptArgs(['x', 'y', 'z'], wanted), null);
    assert.equal(checkScriptArgs([1, 'y'], wanted), null);
    assert.equal(checkScriptArgs(['x'.repeat(1001), 'y'], wanted), null);
    assert.equal(checkScriptArgs(['a\0b', 'y'], wanted), null);
  });
});

const head = (lines: string) =>
  `#!/bin/sh\n# @offlane.title Uptime\n${lines}\necho up\n`;

describe('an inline script', () => {
  test('says so, and how often it is run again', () => {
    const meta = parseScriptMeta(
      head('# @offlane.mode inline\n# @offlane.refresh 5m'),
    );
    assert.deepEqual(meta, {
      title: 'Uptime',
      mode: 'inline',
      arguments: [],
      refreshMs: 300_000,
    });
  });

  test('with no refresh, or one that can’t be read, it isn’t run again', () => {
    for (const refresh of [
      '',
      '# @offlane.refresh often',
      '# @offlane.refresh 0s',
    ]) {
      const meta = parseScriptMeta(head(`# @offlane.mode inline\n${refresh}`));
      assert.equal(meta?.mode, 'inline');
      assert.equal(meta?.refreshMs, undefined);
    }
  });

  test('how often is held between ten seconds and a day', () => {
    assert.equal(parseRefresh('1s'), 10_000);
    assert.equal(parseRefresh('30s'), 30_000);
    assert.equal(parseRefresh('2 H'), 7_200_000);
    assert.equal(parseRefresh('1d'), 86_400_000);
    assert.equal(parseRefresh('99999d'), 86_400_000);
    for (const bad of [
      '',
      '5',
      'm',
      '-5m',
      '5 minutes',
      '1.5h',
      '5m 5m',
      '0m',
    ]) {
      assert.equal(parseRefresh(bad), null, bad);
    }
  });

  test('one that asks for an argument is compact: nobody is there to fill it in', () => {
    const meta = parseScriptMeta(
      head(
        '# @offlane.mode inline\n# @offlane.refresh 5m\n# @offlane.argument1 {"placeholder": "City"}',
      ),
    );
    assert.equal(meta?.mode, 'compact');
    assert.equal(meta?.refreshMs, undefined);
  });

  test('a refresh means nothing to another mode', () => {
    const meta = parseScriptMeta(head('# @offlane.refresh 5m'));
    assert.equal(meta?.refreshMs, undefined);
  });
});

describe('a script offered for what was typed', () => {
  test('says so, with one argument at most, and not inline', () => {
    const one = '# @offlane.argument1 {"placeholder": "Text"}';
    const two = `${one}\n# @offlane.argument2 {"placeholder": "More"}`;
    assert.equal(
      parseScriptMeta(head('# @offlane.fallback true'))?.fallback,
      true,
    );
    assert.equal(
      parseScriptMeta(head(`# @offlane.fallback TRUE\n${one}`))?.fallback,
      true,
    );
    for (const not of [
      '',
      '# @offlane.fallback yes',
      '# @offlane.fallback false',
      `# @offlane.fallback true\n${two}`,
      '# @offlane.fallback true\n# @offlane.mode inline',
    ]) {
      assert.equal(parseScriptMeta(head(not))?.fallback, undefined, not);
    }
  });

  test('its row has an id of its own, told from the script’s and from a link’s', () => {
    const id = 'ab'.repeat(16);
    assert.equal(scriptFallbackItemId(id), `fallback:script:${id}`);
    assert.equal(scriptFallbackIdOf(`fallback:script:${id}`), id);
    assert.equal(scriptIdOf(`fallback:script:${id}`), null);
    for (const not of [
      `script:${id}`,
      'fallback:google',
      'fallback:script:',
      `fallback:script:${id}0`,
      `fallback:script:${id.toUpperCase()}`,
      `fallback:script:../${id}`,
      7,
      null,
    ]) {
      assert.equal(scriptFallbackIdOf(not), null);
    }
  });

  test('is run only if main listed it this show, and only with Open', () => {
    const itemId = scriptFallbackItemId('ab'.repeat(16));
    const known = { has: (id: string) => id === itemId };
    assert.deepEqual(checkItemId(itemId, new Set(), known), {
      kind: 'fallback',
      itemId,
    });
    assert.equal(checkItemId(itemId, new Set()), null);
    const ask = (action: string) =>
      checkRunRequest({ itemId, action, query: 'x' }, new Set(), known);
    assert.equal(ask('open')?.kind, 'fallback');
    for (const action of ['run-script', 'set-alias', 'set-hotkey', 'trash']) {
      assert.equal(ask(action), null, action);
    }
    assert.equal(actionTitle('open', 'fallback', itemId), 'Run Script');
    assert.equal(actionTitle('open', 'fallback', 'fallback:google'), 'Open');
  });

  test('what was typed is its argument: trimmed, and refused if empty, too long or holding a NUL', () => {
    assert.equal(typedArgument('  two words '), 'two words');
    assert.equal(
      typedArgument('x'.repeat(MAX_ARGUMENT)),
      'x'.repeat(MAX_ARGUMENT),
    );
    for (const bad of [
      '',
      '   ',
      'a\0b',
      'x'.repeat(MAX_ARGUMENT + 1),
      7,
      null,
    ]) {
      assert.equal(typedArgument(bad), null);
    }
  });
});

describe('a new script’s template', () => {
  test('parses as a compact command with an icon and nothing else', () => {
    assert.deepEqual(parseScriptMeta(scriptTemplate()), {
      title: 'My Script',
      mode: 'compact',
      arguments: [],
      icon: 'sparkles',
    });
    assert.equal(interpreterOf(scriptTemplate()), '/bin/sh');
  });

  test('a later one is told from the one before by its title', () => {
    assert.equal(parseScriptMeta(scriptTemplate(2))?.title, 'My Script 2');
    assert.equal(parseScriptMeta(scriptTemplate(50))?.title, 'My Script 50');
  });

  test('each header it shows turned off works once an @ is put before it', () => {
    const on = scriptTemplate().replace(/^# offlane\./gm, '# @offlane.');
    assert.notEqual(on, scriptTemplate());
    assert.deepEqual(parseScriptMeta(on), {
      title: 'My Script',
      mode: 'compact',
      arguments: [{ placeholder: 'Name', optional: true }],
      icon: 'sparkles',
      fallback: true,
    });
    const inline = scriptTemplate()
      .replace('@offlane.mode compact', '@offlane.mode inline')
      .replace('# offlane.refresh', '# @offlane.refresh');
    assert.deepEqual(parseScriptMeta(inline), {
      title: 'My Script',
      mode: 'inline',
      arguments: [],
      icon: 'sparkles',
      refreshMs: 300_000,
    });
  });

  test('its headers are all within what is read of a file', () => {
    const template = scriptTemplate(50);
    assert.ok(Buffer.byteLength(template) < 4096);
    assert.doesNotMatch(template, /\r/);
  });

  test('the names tried for its file are plain, and each different', () => {
    const names = newScriptNames();
    assert.equal(names[0], 'my-script.sh');
    assert.equal(names[1], 'my-script-2.sh');
    assert.equal(new Set(names).size, names.length);
    for (const name of names) assert.match(name, /^[a-z0-9-]+\.sh$/);
  });
});
