import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { checkItemId, checkRunRequest } from '../../shared/launcher/commands';
import {
  checkScriptArgs,
  cleanOutput,
  interpreterOf,
  lastLine,
  parseScriptMeta,
  scriptIdOf,
  scriptItemId,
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
