import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { LauncherDatabase } from '../../src/launcher/database';
import { ClipHistory } from '../../src/launcher/features/clipboard/history';
import { ClipboardView } from '../../src/launcher/features/clipboard/view';

import {
  NOTHING_TO_RESHAPE,
  ReshapeText,
  type ReshapeUse,
} from '../../src/launcher/features/clipboard/reshape';
import { Views } from '../../src/launcher/views';
import {
  RESHAPE_ID,
  reshapeIdOfItem,
  reshapeItemId,
  SECRET_MARKERS,
} from '../../shared/launcher/clipboard';
import {
  APP_COMMANDS,
  checkItemId,
  checkRunRequest,
  ITEM_ACTIONS,
} from '../../shared/launcher/commands';
import type { PasteContent } from '../../shared/launcher/effects';
import type { RunResult } from '../../shared/launcher/types';
import type { ListView } from '../../shared/launcher/views';
import {
  MAX_RESHAPE_TEXT,
  readUsedReshapes,
  reshape,
  type ReshapeId,
  reshapeOrder,
  RESHAPES,
  usedReshape,
} from '../../shared/text/reshape';

/** What a reshape made, or its problem as "!problem". */
const out = (id: ReshapeId, text: string, locale = 'en-GB') => {
  const result = reshape(id, text, locale);
  return 'text' in result ? result.text : `!${result.problem}`;
};

describe('Reshape: each way, on each kind of text', () => {
  const table: [ReshapeId, string, string, string?][] = [
    ['upper', 'hello wörld 👍🏽', 'HELLO WÖRLD 👍🏽'],
    ['upper', 'straße', 'STRASSE'],
    // Turkish has a dotted capital I, and a dotless small one.
    ['upper', 'istanbul ıi', 'İSTANBUL Iİ', 'tr-TR'],
    ['upper', 'istanbul', 'ISTANBUL'],
    ['upper', 'नमस्ते दुनिया', 'नमस्ते दुनिया'],
    ['lower', 'İSTANBUL', 'istanbul', 'tr'],
    ['lower', 'HELLO 👍', 'hello 👍'],
    ['title', 'the QUICK brown-fox’s tail', 'The Quick Brown-Fox’s Tail'],
    ['title', 'istanbul izmir', 'İstanbul İzmir', 'tr'],
    ['title', '👍 hello नमस्ते', '👍 Hello नमस्ते'],
    [
      'sentence',
      'HELLO THERE. how are you? fine!\nnew LINE',
      'Hello there. How are you? Fine!\nNew line',
    ],
    ['trim', '  a  \n\t b\t\n\n', 'a\nb'],
    ['trim', '\r\n  a \r\n b ', 'a\r\nb'],
    ['join-lines', 'one\n  two  \n\nthree\n', 'one two three'],
    ['join-lines', 'a\r\nb', 'a b'],
    ['remove-blank-lines', 'a\n\n  \nb\n', 'a\nb\n'],
    ['remove-blank-lines', 'a\r\n\r\nb', 'a\r\nb'],
    ['sort-lines', 'b\nA\na\nitem 10\nitem 2\n', 'a\nA\nb\nitem 2\nitem 10\n'],
    ['sort-lines', 'नमस्ते\nabc\n👍', '👍\nabc\nनमस्ते'],
    ['unique-lines', 'a\nb\na\nB\nb\n', 'a\nb\nB\n'],
    ['number-lines', 'a\n\nb\n', '1. a\n\n2. b\n'],
    [
      'json-tidy',
      '{"a":[1,{}],"b":{"c":null}}',
      '{\n  "a": [\n    1,\n    {}\n  ],\n  "b": {\n    "c": null\n  }\n}',
    ],
    // Values are never read into numbers, so none changes.
    [
      'json-tidy',
      '[12345678901234567890, 1.50]',
      '[\n  12345678901234567890,\n  1.50\n]',
    ],
    [
      'json-tidy',
      '{"s": "a, b: {c} [d] \\" e", "👍": "नमस्ते"}',
      '{\n  "s": "a, b: {c} [d] \\" e",\n  "👍": "नमस्ते"\n}',
    ],
    ['json-tidy', '{"a":', '!This isn’t JSON.'],
    [
      'json-compact',
      '{\n  "a": [ 1, 2 ],\n  "b": "x y"\n}',
      '{"a":[1,2],"b":"x y"}',
    ],
    ['json-compact', 'not json', '!This isn’t JSON.'],
    ['url-encode', 'a b&c/👍', 'a%20b%26c%2F%F0%9F%91%8D'],
    ['url-decode', 'a%20b+c%F0%9F%91%8D', 'a b c👍'],
    ['url-decode', '%E0%A4', '!This isn’t encoded for a link.'],
    [
      'base64-encode',
      'hello ✓ नमस्ते',
      Buffer.from('hello ✓ नमस्ते').toString('base64'),
    ],
    [
      'base64-decode',
      Buffer.from('hello ✓ नमस्ते 👍🏽').toString('base64'),
      'hello ✓ नमस्ते 👍🏽',
    ],
    // Without its padding, across lines, and in the link-safe alphabet.
    ['base64-decode', 'aGVs\nbG8', 'hello'],
    ['base64-decode', '-_8', '!This isn’t Base64 of text.'],
    ['base64-decode', 'not base64!', '!This isn’t Base64 of text.'],
    [
      'extract-links',
      'See https://example.com/a_(b). And (https://x.org/y?q=1), or http://a.b. Again https://example.com/a_(b)!',
      'https://example.com/a_(b)\nhttps://x.org/y?q=1\nhttp://a.b',
    ],
    [
      'extract-links',
      'no links, javascript:alert(1)',
      '!There are no links in this.',
    ],
    [
      'extract-emails',
      'Mail jo.doe+x@mail.example.co.uk. or अनु@उदाहरण.भारत, jo.doe+x@mail.example.co.uk',
      'jo.doe+x@mail.example.co.uk\nअनु@उदाहरण.भारत',
    ],
    ['extract-emails', 'no @ here', '!There are no email addresses in this.'],
    [
      'count-words',
      'Hello wörld, नमस्ते दुनिया 👍🏽\nok',
      '5 words, 25 characters, 2 lines',
    ],
    ['count-words', 'one', '1 word, 3 characters, 1 line'],
  ];
  for (const [id, text, want, locale] of table) {
    test(`${id}: ${JSON.stringify(text).slice(0, 40)}`, () => {
      assert.equal(out(id, text, locale), want);
    });
  }

  test('every way has a row in the table', () => {
    const tried = new Set(table.map(([id]) => id));
    for (const { id } of RESHAPES) assert.ok(tried.has(id), id);
  });

  test('a megabyte of text, in a few scripts, is reshaped every way', () => {
    const line =
      'Hello wörld नमस्ते 👍🏽 İstanbul 12 https://a.example/x jo@a.example\n';
    const text = line.repeat(Math.floor(MAX_RESHAPE_TEXT / line.length));
    assert.ok(text.length > 990_000 && text.length <= MAX_RESHAPE_TEXT);
    // It isn't JSON or Base64, and says so; every other way works.
    const not = ['json-tidy', 'json-compact', 'base64-decode'];
    for (const { id } of RESHAPES) {
      const result = reshape(id, text, 'en-GB');
      assert.equal('text' in result, !not.includes(id), id);
    }
    assert.equal(out('unique-lines', text), line);
    assert.equal(out('extract-links', text), 'https://a.example/x');
    // Back again, the same.
    const part = text.slice(0, 400_000);
    assert.equal(out('base64-decode', out('base64-encode', part)), part);
  });

  test('a megabyte of JSON is tidied and compacted, numbers as written', () => {
    const one = { name: 'नमस्ते 👍🏽', big: 'BIG', list: [1, {}] };
    // A number too long for JavaScript, which must come back as written.
    const compact = JSON.stringify(
      Array.from({ length: 13_000 }, (_, at) => ({ ...one, at })),
    ).replaceAll('"BIG"', '12345678901234567890');
    assert.ok(compact.length > 800_000 && compact.length <= MAX_RESHAPE_TEXT);
    const tidy = out('json-tidy', compact);
    assert.equal(
      JSON.stringify(JSON.parse(tidy)),
      JSON.stringify(JSON.parse(compact)),
    );
    assert.ok(tidy.includes('"big": 12345678901234567890'));
    assert.equal(out('json-compact', compact), compact);
    // Tidied, it is longer than may be reshaped again; a part of it isn't.
    const part = JSON.stringify([one, one]);
    assert.equal(out('json-compact', out('json-tidy', part)), part);
  });

  test('more than that is refused, and so is a result too long', () => {
    const big = 'a'.repeat(MAX_RESHAPE_TEXT + 1);
    assert.match(out('upper', big), /^!This is too long to reshape/);
    const wide = '👍'.repeat(MAX_RESHAPE_TEXT / 2);
    // Twelve characters for each, encoded for a link: far past the most.
    assert.equal(
      out('url-encode', wide),
      '!This would be too long once reshaped.',
    );
  });

  test('text made to be slow is still quick, every way', () => {
    const hostile = [
      'a'.repeat(300_000),
      '@'.repeat(300_000),
      `${'x'.repeat(63)}@`.repeat(5000),
      `https://${'.,'.repeat(150_000)}`,
      `${'('.repeat(100_000)}https://x${')'.repeat(100_000)}`,
      `a${'\n'.repeat(300_000)}b`,
      '. '.repeat(150_000),
    ];
    for (const text of hostile) {
      for (const { id } of RESHAPES) {
        // The best of three, with room to spare: the whole suite runs at
        // once.
        let best = Infinity;
        for (let tries = 0; tries < 3 && best > 200; tries += 1) {
          const started = performance.now();
          reshape(id, text, 'en-GB');
          best = Math.min(best, performance.now() - started);
        }
        assert.ok(best < 2000, `${id} took ${Math.round(best)} ms`);
      }
    }
    assert.equal(
      out(
        'extract-links',
        `(${'('.repeat(10)}https://x.org/a(b)${')'.repeat(20)}.`,
      ),
      'https://x.org/a(b)',
    );
    assert.equal(
      out('extract-emails', `${'a'.repeat(100)}@x.org`),
      `${'a'.repeat(64)}@x.org`,
    );
  });

  test('a language that isn’t one is taken as none', () => {
    assert.equal(out('upper', 'istanbul', 'not a locale!'), 'ISTANBUL');
  });

  test('the three used last come first, newest first', () => {
    const order = reshapeOrder(['sort-lines', 'upper', 'nonsense']).map(
      ({ id }) => id,
    );
    assert.deepEqual(order.slice(0, 3), ['sort-lines', 'upper', 'lower']);
    assert.equal(order.length, RESHAPES.length);
    let used: ReshapeId[] = [];
    for (const id of ['upper', 'lower', 'title', 'upper', 'trim'] as const) {
      used = usedReshape(used, id);
    }
    assert.deepEqual(used, ['trim', 'upper', 'title']);
    assert.deepEqual(readUsedReshapes('upper'), []);
    assert.deepEqual(
      readUsedReshapes(['upper', 7, 'upper', 'lower', 'title', 'trim']),
      ['upper', 'lower', 'title'],
    );
  });

  test('its rows are named by the reshape, and only one there is', () => {
    assert.equal(reshapeIdOfItem(reshapeItemId('json-tidy')), 'json-tidy');
    assert.equal(reshapeIdOfItem('reshape:rm-rf'), null);
    assert.equal(reshapeIdOfItem('reshape:upper/../x'), null);
    assert.equal(reshapeIdOfItem(7), null);
    assert.equal(checkItemId('reshape:upper', new Set()), null);
    assert.deepEqual(
      checkItemId('reshape:upper', new Set(), { has: () => true }),
      { kind: 'reshape', itemId: 'reshape:upper', id: 'upper' },
    );
    assert.ok(APP_COMMANDS.some(({ id }) => id === RESHAPE_ID));
    assert.ok(ITEM_ACTIONS.clip.includes('reshape-clip'));
  });
});

function make(over: Partial<ReshapeUse> = {}) {
  const did: string[] = [];
  const state = {
    selected: 'hello world' as string | null,
    clipboard: 'copied text',
    markers: new Set<string>(),
    canPaste: true,
    ready: true,
    pastes: true,
    used: [] as string[],
  };
  const use: ReshapeUse = {
    canPaste: () => state.canPaste,
    pasteReady: () => state.ready,
    paste: async (content: PasteContent) => {
      did.push(`paste ${'text' in content ? content.text : 'picture'}`);
      return state.pastes;
    },
    selectedText: async () => state.selected,
    has: async (format) => state.markers.has(format),
    readText: async () => state.clipboard,
    writeText: async (text) => void did.push(`write ${text}`),
    hidePanel: async () => void did.push('hide'),
    tell: (title, body) => void did.push(`tell ${title}: ${body}`),
    ...over,
  };
  const views = new Views(() => {});
  const feature = new ReshapeText({
    views,
    use,
    kept: () => state.used,
    keep: (used) => void (state.used = used),
    locale: () => 'en-GB',
  });
  const view = (result: RunResult) => {
    assert.equal(result.kind, 'push');
    return (result as Extract<RunResult, { kind: 'push' }>).view as ListView;
  };
  const run = (id: ReshapeId, action: string) => {
    const checked = checkRunRequest(
      { itemId: reshapeItemId(id), action, query: '' },
      new Set(),
      { has: (itemId) => feature.has(itemId) },
    );
    assert.ok(checked && checked.kind === 'reshape', `${action} ${id}`);
    return feature.run(checked);
  };
  return { feature, state, did, view, run };
}

describe('Reshape Text, as the launcher shows it', () => {
  test('opens on the selected text, each row with its result at the side', async () => {
    const { feature, view } = make();
    const shown = view(await feature.openSelected());
    assert.equal(shown.title, 'Reshape Text');
    assert.equal(shown.detail, 'side');
    const rows = shown.sections.flatMap(({ items }) => items);
    assert.equal(rows.length, RESHAPES.length);
    const upper = rows.find(({ id }) => id === 'reshape:upper');
    assert.equal(upper?.detail?.text, 'HELLO WORLD');
    assert.deepEqual(upper?.actions, ['paste-reshaped', 'copy-reshaped']);
    // One that can't be done to this text is dimmed, saying why.
    const json = rows.find(({ id }) => id === 'reshape:json-tidy');
    assert.equal(json?.dimmed, 'This isn’t JSON.');
  });

  test('with nothing selected, what was copied; never one marked private', async () => {
    const { feature, state, view } = make();
    state.selected = '  ';
    const shown = view(await feature.openSelected());
    const rows = shown.sections.flatMap(({ items }) => items);
    assert.equal(rows[0].detail?.text, 'COPIED TEXT');
    state.markers.add(SECRET_MARKERS[0]);
    await assert.rejects(feature.openSelected(), {
      message: NOTHING_TO_RESHAPE,
    });
  });

  test('without Accessibility nothing selected is read: the clipboard is', async () => {
    const { feature, state, view } = make();
    state.ready = false;
    let asked = false;
    const { feature: other } = make({
      pasteReady: () => false,
      selectedText: async () => {
        asked = true;
        return 'selected';
      },
    });
    view(await other.openSelected());
    assert.equal(asked, false);
    assert.ok(feature);
  });

  test('refuses no text, and text that is too long', async () => {
    const { feature, state } = make();
    state.selected = null;
    state.clipboard = '';
    await assert.rejects(feature.openSelected(), {
      message: NOTHING_TO_RESHAPE,
    });
    assert.throws(
      () => feature.open('x'.repeat(MAX_RESHAPE_TEXT + 1)),
      /too long/,
    );
    // A clipboard that can't be read is no text.
    const { feature: broken, state: brokenState } = make({
      readText: async () => {
        throw new Error('no');
      },
      has: async () => {
        throw new Error('no');
      },
    });
    brokenState.selected = null;
    await assert.rejects(broken.openSelected(), {
      message: NOTHING_TO_RESHAPE,
    });
  });

  test('↵ pastes the result, and it is used lately from then on', async () => {
    const { feature, did, state, view, run } = make();
    feature.open('b\na');
    assert.deepEqual(await run('sort-lines', 'paste-reshaped'), {
      kind: 'done',
      hide: true,
    });
    assert.deepEqual(did, ['hide', 'paste a\nb']);
    assert.deepEqual(state.used, ['sort-lines']);
    const shown = view(feature.open('b\na'));
    assert.deepEqual(
      shown.sections.map(({ title, items }) => [title, items.length]),
      [
        ['Used Lately', 1],
        ['More', RESHAPES.length - 1],
      ],
    );
    assert.equal(shown.sections[0].items[0].id, 'reshape:sort-lines');
  });

  test('copies instead where it can’t paste, and says so', async () => {
    const { feature, did, state, run } = make();
    feature.open('x');
    state.ready = false;
    const result = await run('upper', 'paste-reshaped');
    assert.equal(result.kind, 'done');
    assert.deepEqual(did, ['write X']);
    state.ready = true;
    state.pastes = false;
    await run('upper', 'paste-reshaped');
    assert.ok(
      did.includes('tell Copied: It couldn’t be pasted there. Press ⌘V.'),
    );
    await run('lower', 'copy-reshaped');
    assert.equal(did.at(-1), 'write x');
  });

  test('a row that can’t be done is refused, with why', async () => {
    const { feature, state, run } = make();
    feature.open('not json');
    await assert.rejects(run('json-tidy', 'paste-reshaped'), /This isn’t JSON/);
    assert.deepEqual(state.used, []);
  });

  test('once the panel hides, the text goes and no row is taken', async () => {
    const { feature } = make();
    feature.open('secret words');
    assert.ok(feature.has('reshape:upper'));
    feature.clear();
    assert.ok(!feature.has('reshape:upper'));
    assert.equal(
      checkRunRequest(
        { itemId: 'reshape:upper', action: 'paste-reshaped', query: '' },
        new Set(),
        { has: (id) => feature.has(id) },
      ),
      null,
    );
    await assert.rejects(
      feature.run({
        kind: 'reshape',
        itemId: 'reshape:upper',
        id: 'upper',
        action: 'paste-reshaped',
        query: '',
      }),
      /Open Reshape Text first/,
    );
  });

  test('a row is only pasted or copied, and without pasting only copied', () => {
    const { feature, state } = make();
    feature.open('x');
    assert.equal(
      checkRunRequest(
        { itemId: 'reshape:upper', action: 'trash', query: '' },
        new Set(),
        { has: () => true },
      ),
      null,
    );
    const item = {
      kind: 'reshape',
      itemId: 'reshape:upper',
      id: 'upper',
    } as const;
    assert.deepEqual(
      feature.actions(item).map(({ id, shortcut }) => [id, shortcut]),
      [
        ['paste-reshaped', '↵'],
        ['copy-reshaped', '⌘↵'],
      ],
    );
    state.canPaste = false;
    assert.deepEqual(
      feature.actions(item).map(({ id }) => id),
      ['copy-reshaped'],
    );
  });
});

describe('Reshape… on a copy in Clipboard History', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'launcher-reshape-'));
  after(() => rmSync(root, { recursive: true, force: true }));

  test('a copied text opens in it, with its results', async () => {
    const history = new ClipHistory({
      database: new LauncherDatabase({
        dir: root,
        sealer: {
          encrypt: async (text) => Buffer.from(text).reverse(),
          decrypt: async (data) => Buffer.from(data).reverse().toString(),
        },
      }),
    });
    await history.open();
    const id =
      history.addText('b\na', 'text', history.mac('text', 'b\na') ?? '') ?? 0;
    const { feature, view } = make();
    const clipboard = new ClipboardView({
      history,
      views: new Views(() => {}),
      enabled: () => true,
      locale: () => 'en-GB',
      reshape: feature,
      use: {
        writeText: async () => {},
        writeImage: async () => {},
        ownCopy: () => {},
        canPaste: () => true,
        pasteReady: () => true,
        paste: async () => true,
        tell: () => {},
        hidePanel: async () => {},
        openLink: async () => {},
        canDownload: () => false,
        downloadVideo: async () => ({ kind: 'done', hide: true }),
        imageTools: () => [],
        openImageIn: async () => ({ kind: 'done', hide: true }),
      },
    });
    clipboard.open();
    const item = { kind: 'clip', itemId: `clip:${id}`, id } as const;
    assert.ok(clipboard.actions(item).some(({ id }) => id === 'reshape-clip'));
    const checked = checkRunRequest(
      { itemId: `clip:${id}`, action: 'reshape-clip', query: '' },
      new Set(),
      { has: (itemId) => clipboard.has(itemId) },
    );
    assert.ok(checked && checked.kind === 'clip');
    const shown = view(await clipboard.run(checked));
    const sorted = shown.sections
      .flatMap(({ items }) => items)
      .find(({ id }) => id === 'reshape:sort-lines');
    assert.equal(sorted?.detail?.text, 'a\nb');
    history.close();
  });
});
