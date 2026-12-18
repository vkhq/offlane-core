// SPDX-License-Identifier: GPL-3.0-or-later
// What this Mac still needs once a folder another Mac used is opened here:
// decided from plain facts, each thing with its button, and nothing done
// until it is pressed.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  MAX_OF_A_KIND,
  MAX_STILL_NEEDED_PAGE,
  namesWords,
  plainName,
  readStillNeededCursor,
  scriptsOffNames,
  STILL_NEEDED_KINDS,
  type StillNeededFacts,
  stillNeeded,
  stillNeededPage,
  type ToolkitFact,
} from '../../../shared/folder/stillNeeded';
import { needSettingsUrl } from '../../../shared/tweaks/permissions';

const toolkit = (over: Partial<ToolkitFact> = {}): ToolkitFact => ({
  id: 'media',
  name: 'Media',
  installed: false,
  installing: false,
  size: 52_000_000,
  ...over,
});

/** One of every kind. */
const everything: StillNeededFacts = {
  toolkits: [toolkit(), toolkit({ id: 'pdf', name: 'PDF', size: 9_000_000 })],
  toolkitsUsed: new Set(['media', 'pdf']),
  tweaks: [
    {
      title: 'Hold to Quit',
      on: true,
      missing: ['input-monitoring', 'accessibility'],
    },
  ],
  scripts: [{ itemId: 'script:home:/Tidy.sh', title: 'Tidy Desktop' }],
  rules: [
    {
      id: 'a'.repeat(32),
      title: 'Shrink Photos',
      on: false,
      wasOn: false,
      stopped: false,
      foldersHere: true,
    },
  ],
  hotkeys: [
    {
      itemId: 'app:com.example.notes',
      title: 'Notes',
      hotkey: 'Control+Alt+N',
      given: false,
    },
  ],
  apps: [{ bundleId: 'com.example.draw', name: 'Draw', by: 'item' }],
  folders: [{ owner: 'recipe', id: 'r1', title: 'Archive Scans' }],
};

describe('what this Mac still needs', () => {
  test('lists one of each kind, in order, each with its button', () => {
    const items = stillNeeded(everything);
    assert.deepEqual(
      [...new Set(items.map((item) => item.kind))],
      [...STILL_NEEDED_KINDS],
    );
    assert.deepEqual(
      items.map((item) => [item.kind, item.title, item.label]),
      [
        ['toolkit', 'Media Toolkit', 'Download'],
        ['toolkit', 'PDF Toolkit', 'Download'],
        ['permission', 'Accessibility', 'Open System Settings'],
        ['permission', 'Input Monitoring', 'Open System Settings'],
        ['script', 'Tidy Desktop', 'Review'],
        ['rule', 'Shrink Photos', 'Review'],
        ['hotkey', 'Notes', 'Change Hotkey'],
        ['app', 'Draw', 'Find App'],
        ['folder', 'Archive Scans', 'Choose Folder'],
      ],
    );
    assert.deepEqual(items[0]!.press, { do: 'download', toolkit: 'media' });
    assert.equal(items[0]!.size, 52_000_000);
    assert.deepEqual(items[2]!.press, {
      do: 'open-settings',
      need: 'accessibility',
      url: needSettingsUrl('accessibility'),
    });
    assert.deepEqual(items[4]!.press, {
      do: 'review-script',
      itemId: 'script:home:/Tidy.sh',
    });
    assert.deepEqual(items[5]!.press, {
      do: 'review-rule',
      ruleId: 'a'.repeat(32),
    });
    assert.deepEqual(items[6]!.press, {
      do: 'change-hotkey',
      itemId: 'app:com.example.notes',
    });
    assert.match(items[6]!.detail, /⌃⌥N/);
    assert.deepEqual(items[7]!.press, {
      do: 'find-app',
      bundleId: 'com.example.draw',
    });
    assert.deepEqual(items[8]!.press, {
      do: 'choose-folder',
      owner: 'recipe',
      id: 'r1',
    });
    // Keys are never listed twice, and say what each thing is.
    assert.equal(new Set(items.map((item) => item.key)).size, items.length);
    // Words a person reads: one plain sentence, never a path.
    for (const item of items) {
      assert.match(item.detail, /[.]$/, item.key);
      assert.doesNotMatch(item.detail, /\/(Users|Volumes)\//, item.key);
    }
  });

  test('nothing is listed where nothing is missing', () => {
    assert.deepEqual(stillNeeded({}), []);
    assert.deepEqual(
      stillNeeded({
        toolkits: [toolkit({ installed: true })],
        toolkitsUsed: new Set(['media']),
        tweaks: [{ title: 'Split Scroll', on: true, missing: [] }],
        scripts: [],
        rules: [
          {
            id: 'b'.repeat(32),
            title: 'Rule',
            on: true,
            wasOn: true,
            stopped: false,
            foldersHere: true,
          },
        ],
        hotkeys: [{ itemId: 'x', title: 'X', hotkey: 'Alt+X', given: true }],
        apps: [],
        folders: [],
      }),
      [],
    );
  });

  test('a toolkit only where it is used, offered here, and not installed', () => {
    const used = new Set(['media'] as const);
    const of = (facts: ToolkitFact[], toolkitsUsed = used) =>
      stillNeeded({ toolkits: facts, toolkitsUsed }).map((item) => item.key);
    assert.deepEqual(of([toolkit()]), ['toolkit:media']);
    assert.deepEqual(of([toolkit({ installed: true })]), []);
    // Offered nothing here: there is nothing to download.
    assert.deepEqual(of([toolkit({ size: null })]), []);
    // Not used by anything here.
    assert.deepEqual(of([toolkit({ id: 'ai', name: 'AI' })]), []);
    assert.deepEqual(of([toolkit()], new Set()), []);
    // Without knowing what is used, none is said.
    assert.deepEqual(stillNeeded({ toolkits: [toolkit()] }), []);
    // Being downloaded: listed, with no button to press again.
    const [busy] = stillNeeded({
      toolkits: [toolkit({ installing: true })],
      toolkitsUsed: used,
    });
    assert.equal(busy?.busy, true);
    assert.equal(busy?.detail, 'Downloading now.');
  });

  test('a permission once, for every tweak that is on and waits for it', () => {
    const items = stillNeeded({
      tweaks: [
        { title: 'Hold to Quit', on: true, missing: ['accessibility'] },
        { title: 'Split Scroll', on: true, missing: ['accessibility'] },
        { title: 'Combo Key', on: true, missing: ['accessibility'] },
        { title: 'Key Filter', on: true, missing: ['accessibility'] },
        // Off, or unable to be on here whatever is allowed: not waiting.
        { title: 'Off One', on: false, missing: ['camera'] },
        {
          title: 'Too New',
          on: true,
          missing: ['bluetooth'],
          error: 'This Mac’s macOS is too old.',
        },
        // Something this Offlane doesn't know is passed by.
        { title: 'Odd', on: true, missing: ['telepathy' as never] },
      ],
    });
    assert.deepEqual(
      items.map((item) => [item.key, item.detail]),
      [
        [
          'permission:accessibility',
          'Hold to Quit, Split Scroll and 2 more wait for it.',
        ],
      ],
    );
    assert.equal(
      stillNeeded({
        tweaks: [{ title: 'Hold to Quit', on: true, missing: ['camera'] }],
      })[0]?.detail,
      'Hold to Quit waits for it.',
    );
  });

  test('a rule only where it arrived off and its folders are here', () => {
    const rule = {
      id: 'c'.repeat(32),
      title: 'Rule',
      on: false,
      wasOn: false,
      stopped: false,
      foldersHere: true,
    };
    const keys = (over: Partial<typeof rule>) =>
      stillNeeded({ rules: [{ ...rule, ...over }] }).map((item) => item.key);
    assert.deepEqual(keys({}), [`rule:${rule.id}`]);
    assert.deepEqual(keys({ on: true }), []);
    // Turned off here by the person, or stopped by itself: their own row
    // says so.
    assert.deepEqual(keys({ wasOn: true }), []);
    assert.deepEqual(keys({ stopped: true }), []);
    // Its folder isn't here: that is listed with the folders instead.
    assert.deepEqual(keys({ foldersHere: false }), []);
  });

  test('a hotkey another app holds, and a double tap macOS won’t let it hear', () => {
    const items = stillNeeded({
      hotkeys: [
        { itemId: 'a', title: 'A', hotkey: 'Command+Shift+K', given: false },
        { itemId: 'b', title: 'B', hotkey: 'Alt+Alt', given: false },
        { itemId: 'c', title: 'C', hotkey: 'Alt+C', given: true },
      ],
    });
    assert.deepEqual(
      items.map((item) => item.key),
      ['hotkey:a', 'hotkey:b'],
    );
    assert.equal(
      items[0]!.detail,
      'Another app is using ⇧⌘K, or macOS refused it.',
    );
    assert.match(items[1]!.detail, /Input Monitoring/);
  });

  test('an app named by several things is listed once', () => {
    const items = stillNeeded({
      apps: [
        { bundleId: 'com.example.a', name: 'com.example.a', by: 'item' },
        { bundleId: 'com.example.a', name: 'Alpha', by: 'quicklink' },
        { bundleId: 'com.example.b', name: 'Beta', by: 'quicklink' },
      ],
    });
    assert.deepEqual(
      items.map((item) => [item.key, item.title]),
      [
        ['app:com.example.a', 'Alpha'],
        ['app:com.example.b', 'Beta'],
      ],
    );
    assert.match(items[0]!.detail, /pinned/);
    assert.match(items[1]!.detail, /quicklink/);
  });

  test('names from elsewhere are shown as one plain line', () => {
    assert.equal(plainName('  Two\nLines\u0007 here ', 'x'), 'Two Lines here');
    assert.equal(plainName('\u202e\u0000', 'Untitled'), 'Untitled');
    assert.equal(plainName(42, 'Untitled'), 'Untitled');
    assert.equal(plainName('x'.repeat(500), '').length, 200);
    const [script] = stillNeeded({
      scripts: [{ itemId: 's', title: 'Evil\u202eName\r\n' }],
    });
    assert.equal(script?.title, 'Evil Name');
    assert.equal(namesWords([]), '');
    assert.equal(namesWords(['A', 'A']), 'A');
    assert.equal(namesWords(['A', 'B']), 'A and B');
    assert.equal(namesWords(['A', 'B', 'C']), 'A, B and C');
  });

  test('the same facts give the same list, whatever order they came in', () => {
    const scripts = ['Gamma', 'alpha', 'Beta'].map((title, i) => ({
      itemId: `script:${i}`,
      title,
    }));
    const one = stillNeeded({ scripts });
    const two = stillNeeded({ scripts: [...scripts].reverse() });
    assert.deepEqual(one, two);
    assert.deepEqual(
      one.map((item) => item.title),
      ['alpha', 'Beta', 'Gamma'],
    );
    // A key given twice is listed once.
    assert.equal(
      stillNeeded({ scripts: [scripts[0]!, scripts[0]!] }).length,
      1,
    );
  });

  test('10,000 of a kind are cut to the most listed, and paged', () => {
    const scripts = Array.from({ length: 10_000 }, (_, i) => ({
      itemId: `script:${String(i).padStart(5, '0')}`,
      title: `Script ${String(i).padStart(5, '0')}`,
    }));
    const items = stillNeeded({
      scripts,
      folders: [{ owner: 'quicklink', id: 'q', title: 'Docs' }],
    });
    assert.equal(items.length, MAX_OF_A_KIND + 1);
    assert.equal(items.at(-1)?.kind, 'folder');

    const pages = [];
    let cursor: string | undefined;
    do {
      const start = readStillNeededCursor(cursor);
      assert.notEqual(start, null);
      const page = stillNeededPage(items, start!, MAX_STILL_NEEDED_PAGE);
      assert.equal(page.total, items.length);
      assert.ok(page.items.length <= MAX_STILL_NEEDED_PAGE);
      assert.ok(JSON.stringify(page).length < 1024 * 1024);
      pages.push(...page.items);
      cursor = page.next;
    } while (cursor !== undefined);
    assert.deepEqual(pages, items);
  });

  test('a page is cut to what is allowed, and a cursor is read as untrusted', () => {
    const items = stillNeeded(everything);
    assert.equal(stillNeededPage(items, 0).items.length, items.length);
    assert.equal(stillNeededPage(items, 0).next, undefined);
    assert.deepEqual(stillNeededPage(items, 0, 2).next, '2');
    assert.equal(stillNeededPage(items, 0, 0).items.length, 1);
    assert.equal(stillNeededPage(items, 0, 10_000).items.length, items.length);
    // Past the end: an empty page, with nothing after it.
    assert.deepEqual(stillNeededPage(items, 1_000), {
      items: [],
      total: items.length,
    });
    // No scripts left off: the field is left out.
    assert.equal('scriptsOff' in stillNeededPage(items, 0, 2, []), false);
    assert.equal(readStillNeededCursor(undefined), 0);
    assert.equal(readStillNeededCursor('12'), 12);
    for (const bad of ['', '-1', '1.5', 'x', '1234567', 3, null, {}]) {
      assert.equal(readStillNeededCursor(bad), null, String(bad));
    }
  });
});

describe('the scripts left off, on each page', () => {
  test('each once, as one line, sorted, and the same on every page', () => {
    const items = stillNeeded(everything);
    const names = [
      'zeta.sh',
      'alpha.sh',
      'alpha.sh',
      'line\nbreak.sh',
      '\u202ehidden.sh',
      '',
      '   ',
      42,
      null,
    ];
    const first = stillNeededPage(items, 0, 1, names);
    const last = stillNeededPage(items, items.length - 1, 1, names);
    const want = ['alpha.sh', 'hidden.sh', 'line break.sh', 'zeta.sh'];
    assert.deepEqual(first.scriptsOff, want);
    assert.deepEqual(last.scriptsOff, want);
    assert.deepEqual(scriptsOffNames(['', 7]), null);
  });

  test('cut to the most of a kind, a long name cut short', () => {
    const many = Array.from(
      { length: 2_000 },
      (_, i) => `s${String(i).padStart(4, '0')}.sh`,
    );
    const names = scriptsOffNames(many)!;
    assert.equal(names.length, MAX_OF_A_KIND);
    assert.equal(names[0], 's0000.sh');
    const long = scriptsOffNames(['x'.repeat(1_000)])!;
    assert.ok(long[0]!.length <= 200);
  });
});
