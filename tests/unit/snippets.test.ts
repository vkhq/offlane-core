import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { NO_BROWSER, type TabAnswer } from '../../src/launcher/browserTab';
import { LauncherDatabase } from '../../src/launcher/database';
import { DB_FILE, type KeySealer } from '../../src/launcher/db';
import { ClipHistory } from '../../src/launcher/features/clipboard/history';
import {
  Snippets,
  type SnippetUse,
} from '../../src/launcher/features/snippets';
import { LauncherScreens } from '../../src/launcher/screen';
import type { LauncherSettingsState } from '../../shared/launcher/types';
import type { LauncherScreenRequest } from '../../shared/core/launcherApi';
import { connectionOf } from '../../shared/core/owner';
import { LauncherStore } from '../../src/launcher/store';
import { Views } from '../../src/launcher/views';
import { checkItemId, checkRunRequest } from '../../shared/launcher/commands';
import { quicklinkErrors } from '../../shared/launcher/quicklinks';
import {
  cursorBack,
  MAX_SNIPPET_TEXT,
  readSnippetImport,
  snippetErrors,
  snippetIdOf,
  snippetItemId,
} from '../../shared/launcher/snippets';
import type { RunResult } from '../../shared/launcher/types';
import type {
  DetailView,
  FormView,
  ListView,
} from '../../shared/launcher/views';

const root = mkdtempSync(path.join(tmpdir(), 'launcher-snippets-'));
/** Every store made, written before their folder goes. */
const stores: LauncherStore[] = [];
after(() => {
  for (const store of stores) store.flush();
  rmSync(root, { recursive: true, force: true });
});
let dirs = 0;
const newDir = () => path.join(root, String((dirs += 1)));

const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(text).reverse(),
  decrypt: async (data) => Buffer.from(data).reverse().toString(),
};

/** Every byte of the database's files, the log too. */
const onDisk = (dir: string) =>
  Buffer.concat(
    readdirSync(dir)
      .filter((name) => name.startsWith(DB_FILE))
      .map((name) => readFileSync(path.join(dir, name))),
  );

async function setUp({
  dir = newDir(),
  use = {},
}: { dir?: string; use?: Partial<SnippetUse> } = {}) {
  const database = new LauncherDatabase({ dir, sealer });
  const storeFile = path.join(dir, '..', `launcher-${path.basename(dir)}.json`);
  const store = new LauncherStore(storeFile);
  stores.push(store);
  const views = new Views(() => {});
  const calls: string[] = [];
  const state = {
    ready: true,
    pastes: true,
    clipboard: 'on the clipboard',
    selected: 'what is selected' as string | null,
    importFile: null as string | null,
    aliases: {} as Record<string, string>,
    /** What asking for the browser's tab gives; null as no browser. */
    tab: {
      kind: 'tab',
      tab: {
        url: 'https://example.com/page',
        title: 'A Page',
        domain: 'example.com',
      },
    } as TabAnswer | null,
  };
  const snippets = new Snippets({
    database,
    views,
    learnt: () => ({ ...store.learnt(), aliases: {} }),
    recordUse: (itemId) => {
      calls.push(`learn ${itemId}`);
      store.recordUse(itemId, '', 1);
    },
    forget: (itemId) => {
      calls.push(`forget ${itemId}`);
      store.forget(itemId);
    },
    aliasOwner: (alias) => state.aliases[alias.toLowerCase()] ?? null,
    locale: () => 'en-GB',
    lastAnswer: () => store.calcHistory()[0]?.copy,
    browserTab: async () => {
      calls.push('read tab');
      if (!state.tab) throw new Error(NO_BROWSER);
      return state.tab;
    },
    use: {
      pasteReady: () => state.ready,
      paste: async (content, back) => {
        const formatted =
          'html' in content && content.html ? ' (formatted)' : '';
        calls.push(
          `paste ${'text' in content ? content.text : ''}${formatted} ←${back}`,
        );
        return state.pastes;
      },
      selectedText: async () => {
        calls.push('read selection');
        return state.selected;
      },
      readClipboard: async () => {
        calls.push('read clipboard');
        return state.clipboard;
      },
      writeText: async (text) => void calls.push(`copy ${text}`),
      hidePanel: async () => void calls.push('hide'),
      tell: (title, body) => void calls.push(`tell ${title}: ${body}`),
      chooseImport: async () => state.importFile,
      ...use,
    },
  });
  await snippets.start();

  /** Makes one through its form; the form's answer. */
  const create = async (values: {
    name: string;
    text: string;
    keyword?: string;
    tags?: string;
    format?: 'plain' | 'markdown';
  }) => {
    const form = pushed(await snippets.form());
    return views.submit(form.viewId, {
      name: values.name,
      text: values.text,
      keyword: values.keyword ?? '',
      tags: values.tags ?? '',
      format: values.format ?? 'plain',
    });
  };
  /** The ids of those found for what is typed, best first. */
  const found = (text: string) =>
    snippets.search(text).map(({ item }) => item.title);
  /** Runs an action on a snippet, as the page would ask. */
  const run = (id: string, action: string, args?: Record<string, string>) => {
    const checked = checkRunRequest(
      { itemId: snippetItemId(id), action, query: '', args },
      new Set(),
      { has: (itemId) => snippets.has(itemId) },
    );
    assert.ok(checked && checked.kind === 'snippet', `${action} ${id}`);
    return snippets.run(
      checked as Extract<typeof checked, { kind: 'snippet' }>,
    );
  };
  const idOf = (name: string) => {
    const hit = snippets.search(name).find(({ item }) => item.title === name);
    assert.ok(hit, `no snippet ${name}`);
    return snippetIdOf(hit.item.id) ?? '';
  };
  return {
    dir,
    database,
    store,
    storeFile,
    views,
    snippets,
    calls,
    state,
    create,
    found,
    run,
    idOf,
  };
}

const unusedMenu = () => {
  throw new Error('Not part of this test.');
};

const pushed = (result: RunResult) => {
  assert.equal(result.kind, 'push');
  return result as Extract<RunResult, { kind: 'push' }>;
};

describe('a snippet’s checks', () => {
  test('a name, a text of up to 100,000 characters, and a keyword as an alias', () => {
    assert.deepEqual(snippetErrors({ name: 'Sig', text: 'Best,\nAlex' }), {});
    assert.ok(snippetErrors({ name: '  ', text: 'x' }).name);
    assert.ok(snippetErrors({ name: 'n'.repeat(81), text: 'x' }).name);
    assert.ok(snippetErrors({ name: 'Sig', text: '  ' }).text);
    assert.deepEqual(
      snippetErrors({ name: 'Long', text: 'x'.repeat(MAX_SNIPPET_TEXT) }),
      {},
    );
    assert.ok(
      snippetErrors({ name: 'Long', text: 'x'.repeat(MAX_SNIPPET_TEXT + 1) })
        .text,
    );
    assert.ok(snippetErrors({ name: 'A', text: '{date offset="soon"}' }).text);
    assert.ok(
      snippetErrors({
        name: 'A',
        text: '{argument name="a"}{argument name="b"}{argument name="c"}{argument name="d"}',
      }).text,
    );
    assert.ok(snippetErrors({ name: 'A', text: 'x', keyword: ';sig' }).keyword);
    // "f " searches files.
    assert.ok(snippetErrors({ name: 'A', text: 'x', keyword: 'f' }).keyword);
  });

  test('an import file’s entries are each checked, and the rest said', () => {
    assert.equal(readSnippetImport({ name: 'x' }), null);
    const read = readSnippetImport([
      { name: 'Sig', text: 'Best', keyword: 'sig' },
      { name: 'No keyword', text: 'Hi', keyword: null },
      'just text',
      { name: 'No text' },
      { name: 'Bad keyword', text: 'x', keyword: ';;' },
      { name: 'Numbers', text: 'x', keyword: 7 },
      { name: '\u0007Bell\nName', text: 'kept as is\n' },
    ]);
    assert.ok(read);
    assert.deepEqual(
      read.entries.map(({ at, name, keyword }) => [at, name, keyword]),
      [
        [1, 'Sig', 'sig'],
        [2, 'No keyword', undefined],
        [7, 'Bell Name', undefined],
      ],
    );
    assert.equal(read.entries[2].text, 'kept as is\n');
    assert.deepEqual(
      read.leftOut.map(({ at, name }) => [at, name]),
      [
        [3, undefined],
        [4, 'No text'],
        [5, 'Bad keyword'],
        [6, 'Numbers'],
      ],
    );
    assert.match(read.leftOut[2].reason, /^Keyword: /);
  });

  test('an import file’s tags and format are read, and what can’t be is said', () => {
    const read = readSnippetImport([
      { name: 'A', text: 'x', tags: ['Work', 'work', ' Email '] },
      { name: 'B', text: 'x', tags: 'Home, Notes', format: 'markdown' },
      { name: 'C', text: 'x', tags: [7, 'kept'], format: 'html' },
      {
        name: 'D',
        text: 'x',
        tags: Array.from({ length: 11 }, (_, i) => `t${i}`),
      },
      { name: 'E', text: 'x', tags: ['x'.repeat(31)] },
    ]);
    assert.ok(read);
    assert.deepEqual(
      read.entries.map(({ name, tags, format }) => [name, tags, format]),
      [
        ['A', ['Work', 'Email'], undefined],
        ['B', ['Home', 'Notes'], 'markdown'],
        ['C', ['kept'], undefined],
      ],
    );
    assert.deepEqual(
      read.leftOut.map(({ name, reason }) => [name, reason]),
      [
        ['D', 'Tags: Use up to 10 tags'],
        ['E', 'Tags: Use up to 30 letters in a tag'],
      ],
    );
  });

  test('the cursor goes back by what is seen, not by code units', () => {
    assert.equal(cursorBack('Dear , hi', 5), 4);
    assert.equal(cursorBack('abc', undefined), 0);
    assert.equal(cursorBack('abc', 3), 0);
    // A thumbs up with a skin tone, and a flag: one each.
    assert.equal(cursorBack('x👍🏽🇬🇧!', 1), 3);
    // Too far: left at the end.
    assert.equal(cursorBack(`x${'y'.repeat(501)}`, 1), 0);
    assert.equal(cursorBack(`x${'y'.repeat(500)}`, 1), 500);
  });

  test('a snippet’s row is known only once main has listed it', () => {
    const id = 'a'.repeat(32);
    assert.equal(snippetIdOf(snippetItemId(id)), id);
    assert.equal(snippetIdOf('snippet:../../etc'), null);
    assert.equal(checkItemId(snippetItemId(id), new Set()), null);
    assert.deepEqual(
      checkItemId(snippetItemId(id), new Set(), { has: () => true }),
      { kind: 'snippet', itemId: snippetItemId(id), id },
    );
    assert.equal(
      checkRunRequest(
        { itemId: snippetItemId(id), action: 'pin', query: '' },
        new Set(),
        { has: () => true },
      ),
      null,
    );
  });

  test('a quicklink’s alias that is a snippet’s keyword is refused, saying so', () => {
    const errors = quicklinkErrors(
      { name: 'sig', template: 'https://example.com/{query}', alias: 'sig' },
      [],
      () => 'The snippet “Signature”',
    );
    assert.equal(
      errors.alias,
      'The snippet “Signature” has that as its keyword',
    );
  });
});

describe('snippets', () => {
  test('nothing is made on disk until one is kept, with or without clipboard history', async () => {
    const { dir, create, snippets, found } = await setUp();
    assert.equal(existsSync(path.join(dir, DB_FILE)), false);
    assert.equal(snippets.count(), 0);
    pushed(await snippets.view());
    assert.equal(existsSync(path.join(dir, DB_FILE)), false);
    const saved = await create({ name: 'Signature', text: 'Best,\nAlex' });
    assert.equal(saved.kind, 'done');
    assert.equal(existsSync(path.join(dir, DB_FILE)), true);
    assert.deepEqual(found('sig'), ['Signature']);
    snippets.stop();
  });

  test('names, keywords and texts aren’t plain on disk, nor in launcher.json', async () => {
    const { dir, create, snippets, run, idOf, storeFile, store } =
      await setUp();
    await create({
      name: 'Bank details',
      text: 'Sort code 40-11-62',
      keyword: 'bankdet',
    });
    await run(idOf('Bank details'), 'insert-snippet');
    store.flush();
    snippets.stop();
    const bytes = onDisk(dir);
    for (const secret of ['Bank details', 'Sort code', '40-11-62', 'bankdet']) {
      assert.equal(bytes.includes(Buffer.from(secret)), false, secret);
    }
    const json = readFileSync(storeFile, 'utf8');
    for (const secret of ['Bank', 'Sort', 'bankdet', 'bank']) {
      assert.equal(json.includes(secret), false, secret);
    }
    assert.match(json, /snippet:[0-9a-f]{32}/);
  });

  test('a keyword typed alone puts its snippet first', async () => {
    const { create, found, snippets } = await setUp();
    await create({ name: 'Address', text: '1 High Street' });
    await create({ name: 'Addressing envelopes', text: 'x' });
    await create({ name: 'Home', text: '1 High Street', keyword: 'addr' });
    assert.equal(found('addr')[0], 'Home');
    assert.equal(found('ADDR')[0], 'Home');
    assert.equal(found('address')[0], 'Address');
    snippets.stop();
  });

  test('keywords are unique however capitalised, and share aliases’ names', async () => {
    const { create, snippets, state } = await setUp();
    await create({ name: 'One', text: 'x', keyword: 'sig' });
    const again = await create({ name: 'Two', text: 'y', keyword: ' SIG ' });
    assert.equal(again.kind, 'errors');
    assert.match(
      again.kind === 'errors' ? again.errors.keyword : '',
      /The snippet “One” has that keyword/,
    );
    state.aliases.yt = '“YouTube”';
    const clash = await create({ name: 'Three', text: 'z', keyword: 'YT' });
    assert.equal(
      clash.kind === 'errors' ? clash.errors.keyword : '',
      '“YouTube” has that as its alias',
    );
    assert.equal(snippets.keywordOwner('Sig'), 'One');
    assert.equal(snippets.count(), 1);
    snippets.stop();
  });

  test('a keyword is listed, changed and removed on its own, the text left as it is', async () => {
    const { create, snippets, state, idOf, found, dir } = await setUp();
    await create({ name: 'Signature', text: 'Best wishes', keyword: 'sig' });
    await create({ name: 'Address', text: '1 High Street' });
    await create({ name: 'Other', text: 'x', keyword: 'oth' });
    const id = idOf('Signature');
    assert.deepEqual(
      snippets.keywords().map(({ name, keyword }) => `${name} ${keyword}`),
      ['Signature sig', 'Other oth'],
    );
    assert.equal(await snippets.setKeyword(id, ' regards '), null);
    assert.equal(snippets.keywordOwner('regards'), 'Signature');
    assert.equal(snippets.keywordOwner('sig'), null);
    assert.equal(found('regards')[0], 'Signature');
    // Refused as in its form: another snippet's, an alias, or no keyword.
    assert.equal(
      await snippets.setKeyword(id, 'OTH'),
      'The snippet “Other” has that keyword',
    );
    state.aliases.yt = '“YouTube”';
    assert.equal(
      await snippets.setKeyword(id, 'yt'),
      '“YouTube” has that as its alias',
    );
    assert.equal(
      await snippets.setKeyword(id, ';x'),
      'Start with a letter or a digit',
    );
    assert.equal(snippets.keywordOwner('regards'), 'Signature');
    assert.equal(await snippets.setKeyword(id, ''), null);
    assert.deepEqual(
      snippets.keywords().map(({ name }) => name),
      ['Other'],
    );
    await assert.rejects(
      snippets.setKeyword('f'.repeat(32), 'new'),
      /isn’t there any more/,
    );
    // Kept: read again from the database, with its text as it was.
    assert.equal(await snippets.setKeyword(id, 'kept'), null);
    assert.equal(onDisk(dir).includes('kept'), false);
    snippets.stop();
    await snippets.start();
    assert.deepEqual(
      snippets
        .keywords()
        .map(({ name, keyword }) => `${name} ${keyword}`)
        .sort(),
      ['Other oth', 'Signature kept'],
    );
    snippets.stop();
  });

  test('inserting asks for what is missing first, then hides, reads, and pastes', async () => {
    const { create, run, idOf, calls, views, snippets } = await setUp();
    await create({
      name: 'Reply',
      text: 'Dear {argument name="who"}, re {selection}: {clipboard}{cursor} Thanks',
    });
    const id = idOf('Reply');
    const form = pushed(await run(id, 'insert-snippet'));
    assert.equal((form.view as FormView).fields[0].label, 'Who');
    assert.deepEqual(calls, []);
    const done = await views.submit(form.viewId, { arg0: 'Sam' });
    assert.deepEqual(done, { kind: 'done', hide: true });
    assert.deepEqual(calls, [
      'read clipboard',
      'hide',
      'read selection',
      `learn ${snippetItemId(id)}`,
      'paste Dear Sam, re what is selected: on the clipboard Thanks ←7',
    ]);
    snippets.stop();
  });

  test('without Accessibility it is copied, and said so; one that needs the selection says what it needs', async () => {
    const { create, run, idOf, calls, state, snippets } = await setUp();
    state.ready = false;
    await create({ name: 'Plain', text: 'Hello {clipboard}' });
    const copied = await run(idOf('Plain'), 'insert-snippet');
    assert.equal(copied.kind === 'done' && copied.thenHide, true);
    assert.match(
      copied.kind === 'done' ? (copied.toast ?? '') : '',
      /allow Accessibility/,
    );
    assert.deepEqual(calls.slice(0, 1), ['read clipboard']);
    assert.ok(calls.includes('copy Hello on the clipboard'));
    assert.equal(calls.includes('hide'), false);

    await create({ name: 'Quote', text: '“{selection}”' });
    await assert.rejects(
      async () => run(idOf('Quote'), 'insert-snippet'),
      /needs Accessibility/,
    );
    snippets.stop();
  });

  test('on the native launcher’s screen, the core reads the selection itself, and it is pasted', async () => {
    // The core's native part: Accessibility allowed, TextEdit in front with
    // a word selected.
    const read: number[] = [];
    const native = {
      probeStatus: (permission: string) =>
        permission === 'accessibility' ? 'granted' : 'unknown',
      secureInput: () => false,
      frontmostApp: () => ({ pid: 4242, bundleId: 'app.text', name: 'Text' }),
      selectedText: (pid: number) => {
        read.push(pid);
        return 'the word';
      },
    };
    const requests: LauncherScreenRequest[] = [];
    // The native panel: it says it can't paste and isn't trusted, as it
    // holds no Accessibility of its own, and carries out what it is asked.
    const screens: LauncherScreens = new LauncherScreens({
      emit: (topic, data) => {
        if (topic !== 'launcher:screen') return;
        const request = data as LauncherScreenRequest;
        requests.push(request);
        if (request.request === 'effects') {
          screens.carriedOut('n1', request.id, true);
        }
      },
      joined: () => {},
      hidden: () => {},
      dropViews: () => {},
      menu: unusedMenu,
      settings: () => ({ enabled: true }) as LauncherSettingsState,
      native: () => native,
      log: () => {},
    });
    screens.attachConnection('n1', 'native');
    screens.context('n1', {
      canPaste: false,
      pasteReady: false,
      trusted: false,
    });
    const { face } = screens;
    const { create, run, idOf, calls, snippets } = await setUp({
      use: {
        pasteReady: () => face.pasteReady(),
        selectedText: () => face.selectedText(),
        paste: (content, back) =>
          screens.carryOut([{ kind: 'paste', content, cursorBack: back }]),
        hidePanel: async () => {
          await screens.carryOut([{ kind: 'hide' }]);
        },
      },
    });
    await create({ name: 'Quote', text: '“{selection}”' });
    const done = await run(idOf('Quote'), 'insert-snippet');
    assert.deepEqual(done, { kind: 'done', hide: true });
    assert.deepEqual(read, [4242]);
    // Never asked of the screen, and pasted, not copied.
    assert.equal(
      requests.some((one) => one.request === 'selection'),
      false,
    );
    const effects = requests.flatMap((one) =>
      one.request === 'effects' ? one.effects : [],
    );
    assert.deepEqual(effects, [
      { kind: 'hide' },
      { kind: 'paste', content: { text: '“the word”' }, cursorBack: 0 },
    ]);
    assert.equal(
      calls.some((one) => one.startsWith('copy')),
      false,
    );
    snippets.stop();
  });

  test('run from the native launcher while the desktop app’s screen attached after it, it is pasted there, at once', async (t) => {
    // No request may wait out its time: with the clock stopped, one that
    // went to the desktop app's screen, which isn't showing, never ends.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const read: number[] = [];
    const native = {
      probeStatus: (permission: string) =>
        permission === 'accessibility' ? 'granted' : 'unknown',
      secureInput: () => false,
      frontmostApp: () => ({ pid: 4242, bundleId: 'app.text', name: 'Text' }),
      selectedText: (pid: number) => {
        read.push(pid);
        return 'the word';
      },
    };
    const requests: { connection: string; request: LauncherScreenRequest }[] =
      [];
    // Only the native panel answers: the desktop app's isn't showing.
    const screens: LauncherScreens = new LauncherScreens({
      emit: (topic, data, owner) => {
        if (topic !== 'launcher:screen') return;
        const request = data as LauncherScreenRequest;
        const connection = connectionOf(owner);
        requests.push({ connection, request });
        if (connection === 'n1' && request.request === 'effects') {
          screens.carriedOut('n1', request.id, true);
        }
      },
      joined: () => {},
      hidden: () => {},
      dropViews: () => {},
      menu: unusedMenu,
      settings: () => ({ enabled: true }) as LauncherSettingsState,
      native: () => native,
      log: () => {},
      info: () => {},
    });
    screens.attachConnection('n1', 'native');
    screens.attachConnection('c1', 'classic');
    // The desktop app's screen says it can't paste: not the native run's say.
    screens.context('c1', {
      canPaste: false,
      pasteReady: false,
      trusted: false,
    });
    const { face } = screens;
    const { create, run, idOf, calls, snippets } = await setUp({
      use: {
        pasteReady: () => face.pasteReady(),
        selectedText: () => face.selectedText(),
        paste: (content, back) =>
          screens.carryOut([{ kind: 'paste', content, cursorBack: back }]),
        hidePanel: async () => {
          await screens.carryOut([{ kind: 'hide' }]);
        },
      },
    });
    await create({ name: 'Quote', text: '“{selection}”' });
    const done = await screens.runFor('n1', () =>
      run(idOf('Quote'), 'insert-snippet'),
    );
    assert.deepEqual(done, { kind: 'done', hide: true });
    assert.deepEqual(read, [4242]);
    assert.deepEqual(
      requests.filter(({ connection }) => connection === 'c1'),
      [],
    );
    assert.deepEqual(
      requests.flatMap(({ request }): unknown[] =>
        request.request === 'effects' ? request.effects : [request],
      ),
      [
        { kind: 'hide' },
        { kind: 'paste', content: { text: '“the word”' }, cursorBack: 0 },
      ],
    );
    assert.equal(
      calls.some((one) => one.startsWith('copy')),
      false,
    );
    snippets.stop();
  });

  test('placeholders with modifiers are read and refused as those without', async () => {
    const { create, run, idOf, calls, state, snippets } = await setUp();
    await create({
      name: 'Loud',
      text: '{selection | uppercase}: {clipboard | json-encode}',
    });
    await run(idOf('Loud'), 'insert-snippet');
    assert.deepEqual(calls.slice(0, 3), [
      'read clipboard',
      'hide',
      'read selection',
    ]);
    assert.ok(calls.includes('paste WHAT IS SELECTED: "on the clipboard" ←0'));
    state.ready = false;
    await assert.rejects(
      async () => run(idOf('Loud'), 'insert-snippet'),
      /needs Accessibility/,
    );
    snippets.stop();
  });

  test('{calculator} is the last answer copied, or nothing', async () => {
    const { create, run, idOf, calls, store, snippets } = await setUp();
    await create({ name: 'Sum', text: 'Total: {calculator}.' });
    await run(idOf('Sum'), 'insert-snippet');
    assert.ok(calls.includes('paste Total: . ←0'));
    store.recordCalc({ result: '1,234 km', copy: '1234 km', expression: 'x' });
    await run(idOf('Sum'), 'insert-snippet');
    assert.ok(calls.includes('paste Total: 1234 km. ←0'));
    snippets.stop();
  });

  test('{browser-tab} is the page in front, asked before the panel hides', async () => {
    const { create, run, idOf, calls, snippets } = await setUp();
    await create({
      name: 'Cite',
      text: '[{browser-tab part="title"}]({browser-tab}) on {browser-tab part=domain}',
    });
    await run(idOf('Cite'), 'insert-snippet');
    assert.deepEqual(calls.slice(0, 2), ['read tab', 'hide']);
    assert.ok(
      calls.includes(
        'paste [A Page](https://example.com/page) on example.com ←0',
      ),
    );
    calls.length = 0;
    await create({ name: 'Plain', text: 'No tab here' });
    await run(idOf('Plain'), 'insert-snippet');
    assert.ok(!calls.includes('read tab'));
    snippets.stop();
  });

  test('{browser-tab} with no browser, or one that refuses, inserts nothing', async () => {
    const { create, run, idOf, calls, state, snippets } = await setUp();
    await create({ name: 'Link', text: '{browser-tab}' });
    calls.length = 0;
    state.tab = null;
    await assert.rejects(
      async () => run(idOf('Link'), 'insert-snippet'),
      /^Error: No browser is in front$/,
    );
    assert.deepEqual(calls, ['read tab']);
    calls.length = 0;
    state.tab = { kind: 'refused', browser: 'Brave Browser' };
    assert.deepEqual(await run(idOf('Link'), 'copy-snippet'), {
      kind: 'done',
      hide: false,
      refused: 'Allow Offlane to control Brave Browser',
    });
    assert.deepEqual(calls, ['read tab']);
    snippets.stop();
  });

  test('copied if it can’t be pasted there; ⌘↵ copies', async () => {
    const { create, run, idOf, calls, state, snippets } = await setUp();
    await create({ name: 'Hi', text: 'Hi there' });
    state.pastes = false;
    await run(idOf('Hi'), 'insert-snippet');
    assert.ok(calls.includes('copy Hi there'));
    assert.ok(calls.some((call) => call.startsWith('tell Copied')));
    calls.length = 0;
    const copied = await run(idOf('Hi'), 'copy-snippet');
    assert.deepEqual(calls, [
      `learn ${snippetItemId(idOf('Hi'))}`,
      'copy Hi there',
    ]);
    assert.equal(copied.kind === 'done' && copied.hide, false);
    snippets.stop();
  });

  test('edited and deleted from ⌘K; deleting is asked for twice and forgets its ranking', async () => {
    const { create, run, idOf, views, snippets, calls, found } = await setUp();
    await create({ name: 'Old', text: 'old text', keyword: 'old' });
    const id = idOf('Old');
    const form = pushed(await run(id, 'edit-snippet'));
    const fields = (form.view as FormView).fields;
    assert.deepEqual(
      fields.map((field) => ('value' in field ? field.value : null)),
      ['Old', 'old text', 'old', '', 'plain'],
    );
    await views.submit(form.viewId, {
      name: 'New',
      text: 'new text',
      keyword: '',
      tags: '',
      format: 'plain',
    });
    assert.deepEqual(found('new'), ['New']);
    assert.deepEqual(found('old'), []);
    const first = await run(id, 'delete-snippet');
    assert.equal(first.kind === 'done' && first.confirm, true);
    assert.equal(snippets.count(), 1);
    await run(id, 'delete-snippet');
    assert.equal(snippets.count(), 0);
    assert.ok(calls.includes(`forget ${snippetItemId(id)}`));
    snippets.stop();
  });

  test('Search Snippets shows only the start of a text', async () => {
    const { create, snippets } = await setUp();
    await create({ name: 'Long', text: 'x'.repeat(5000), keyword: 'lng' });
    const list = pushed(await snippets.view()).view as ListView;
    const [row] = list.sections[0].items;
    assert.equal(row.title, 'Long');
    assert.equal(row.alias, 'lng');
    assert.ok((row.detail?.text?.length ?? 0) <= 500);
    snippets.stop();
  });

  test('work when clipboard history is off, and stay when it is cleared', async () => {
    const dir = newDir();
    const { create, snippets, database, found } = await setUp({ dir });
    await create({ name: 'Kept', text: 'kept text' });
    const history = new ClipHistory({ database });
    assert.equal(await history.open(), true);
    history.addText('a copy', 'text', history.mac('text', 'a copy') ?? '');
    // Turned off: the snippets are still there.
    history.close();
    assert.deepEqual(found('kept'), ['Kept']);
    // Cleared: only copies go.
    assert.equal(await history.clear(), 1);
    assert.deepEqual(found('kept'), ['Kept']);
    snippets.stop();
    const again = await setUp({ dir });
    assert.deepEqual(again.found('kept'), ['Kept']);
    again.snippets.stop();
  });

  test('only resetting deletes them', async () => {
    const { create, snippets, database, found, dir } = await setUp();
    await create({ name: 'Gone', text: 'soon' });
    await database.erase();
    assert.deepEqual(found('gone'), []);
    assert.equal(snippets.count(), 0);
    assert.equal(existsSync(path.join(dir, DB_FILE)), false);
    // And can be made again.
    await create({ name: 'Fresh', text: 'start' });
    assert.deepEqual(found('fresh'), ['Fresh']);
    snippets.stop();
  });

  test('at most 2,000', async () => {
    const { snippets, create } = await setUp();
    const many = Array.from({ length: 2001 }, (_, index) => ({
      at: index + 1,
      name: `Snippet ${index}`,
      text: `text ${index}`,
    }));
    const report = pushed(await snippets.add(many, [])).view as DetailView;
    assert.equal(snippets.count(), 2000);
    assert.match(report.markdown, /Added: 2000/);
    assert.match(report.text ?? '', /2001\. Snippet 2000: There can be 2,000/);
    await assert.rejects(
      async () => create({ name: 'One more', text: 'x' }),
      /2,000 snippets at most/,
    );
    snippets.stop();
  });
});

describe('importing snippets', () => {
  test('says how many were added, already there, or left out and why', async () => {
    const { snippets, state, create, found, dir } = await setUp();
    await create({ name: 'Sig', text: 'Best', keyword: 'sig' });
    state.aliases.yt = '“YouTube”';
    const file = path.join(dir, '..', `import-${path.basename(dir)}.json`);
    writeFileSync(
      file,
      JSON.stringify([
        { name: 'Sig', text: 'Best' },
        { name: 'Hello', text: 'Hello {clipboard}', keyword: 'hi' },
        { name: 'Again', text: 'x', keyword: 'SIG' },
        { name: 'Tube', text: 'x', keyword: 'yt' },
        { name: 'Twice', text: 'x', keyword: 'hi' },
        { name: '# Not a heading', text: '' },
        { name: 'Hello', text: 'Hello {clipboard}' },
      ]),
    );
    state.importFile = file;
    const report = pushed(await snippets.importFile()).view as DetailView;
    assert.match(
      report.markdown,
      /Added: 1\n- Already there: 2\n- Left out: 4/,
    );
    assert.equal(
      report.text,
      [
        '3. Again: Another snippet has its keyword',
        '4. Tube: Its keyword is the alias of “YouTube”',
        '5. Twice: Another snippet has its keyword',
        '6. # Not a heading: Give it some text',
      ].join('\n'),
    );
    assert.deepEqual(found('hello'), ['Hello']);
    snippets.stop();
  });

  test('a file that isn’t a list, isn’t JSON, or is too big is refused', async () => {
    const { snippets, state, dir } = await setUp();
    const file = (name: string, content: string | Buffer) => {
      const at = path.join(dir, '..', `${path.basename(dir)}-${name}`);
      writeFileSync(at, content);
      return at;
    };
    state.importFile = file('object.json', '{"name":"x","text":"y"}');
    await assert.rejects(snippets.importFile(), /isn’t a list of snippets/);
    state.importFile = file('broken.json', '[{"name": "secret text');
    await assert.rejects(
      snippets.importFile(),
      /^Error: That file isn’t JSON$/,
    );
    state.importFile = file('big.json', Buffer.alloc(5 * 1024 * 1024 + 1, 32));
    await assert.rejects(snippets.importFile(), /too big/);
    state.importFile = path.dirname(dir);
    await assert.rejects(snippets.importFile());
    // A named pipe: refused at once, not waited on.
    const pipe = path.join(dir, '..', `${path.basename(dir)}-pipe`);
    execFileSync('mkfifo', [pipe]);
    state.importFile = pipe;
    await assert.rejects(snippets.importFile(), /isn’t a file/);
    state.importFile = null;
    assert.deepEqual(await snippets.importFile(), {
      kind: 'done',
      hide: false,
    });
    assert.equal(snippets.count(), 0);
    snippets.stop();
  });

  test('a huge list is read only so far, and says only so much', async () => {
    const { snippets, state, dir } = await setUp();
    const file = path.join(dir, '..', `${path.basename(dir)}-zeros.json`);
    writeFileSync(file, `[${Array(2_000_000).fill(0).join(',')}]`);
    state.importFile = file;
    const report = pushed(await snippets.importFile()).view as DetailView;
    assert.match(report.markdown, /Left out: 10001/);
    const lines = (report.text ?? '').split('\n');
    assert.equal(lines.length, 101);
    assert.equal(lines.at(-1), 'And 9,901 more');
    snippets.stop();
  });

  test('is one transaction: all of it, or none', async () => {
    const { snippets, database, create } = await setUp();
    await create({ name: 'Before', text: 'x' });
    const db = await database.open('test', { create: false });
    assert.ok(db);
    const seal = db.seal.bind(db);
    let sealed = 0;
    db.seal = (content) => {
      sealed += 1;
      if (sealed > 7) throw new Error('disk full');
      return seal(content);
    };
    await assert.rejects(
      snippets.add(
        Array.from({ length: 5 }, (_, index) => ({
          at: index + 1,
          name: `New ${index}`,
          text: 'y',
        })),
        [],
      ),
      /disk full/,
    );
    db.seal = seal;
    assert.equal(snippets.count(), 1);
    const { n } = db.sql.prepare('SELECT count(*) AS n FROM snippet').get() as {
      n: number;
    };
    assert.equal(n, 1);
    database.release('test');
    snippets.stop();
  });
});

describe('tags, formatting and typed expansions', () => {
  test('tags are sealed on disk, shown, and found by', async () => {
    const { dir, create, snippets, found } = await setUp();
    await create({
      name: 'Bank details',
      text: 'Sort code',
      tags: 'Finance, finance, Private',
    });
    assert.deepEqual(found('finance'), ['Bank details']);
    const [row] = (await snippets.all()).map(({ name, tags, format }) => ({
      name,
      tags,
      format,
    }));
    assert.deepEqual(row, {
      name: 'Bank details',
      tags: ['Finance', 'Private'],
      format: undefined,
    });
    snippets.stop();
    const bytes = onDisk(dir);
    for (const secret of ['Finance', 'Private']) {
      assert.equal(bytes.includes(Buffer.from(secret)), false, secret);
    }
  });

  test('tags and format survive the launcher turning off and on', async () => {
    const dir = newDir();
    const first = await setUp({ dir });
    await first.create({
      name: 'Formatted',
      text: '**Hi**',
      tags: 'Work',
      format: 'markdown',
    });
    first.snippets.stop();
    const again = await setUp({ dir });
    const [kept] = await again.snippets.all();
    assert.deepEqual([kept.tags, kept.format], [['Work'], 'markdown']);
    const form = pushed(
      await again.run(again.idOf('Formatted'), 'edit-snippet'),
    );
    assert.deepEqual(
      (form.view as FormView).fields.map((field) =>
        'value' in field ? field.value : null,
      ),
      ['Formatted', '**Hi**', '', 'Work', 'markdown'],
    );
    again.snippets.stop();
  });

  test('a formatted one is pasted with its formatting, its fields never read as marks', async () => {
    const { create, run, idOf, calls, state, snippets } = await setUp();
    state.clipboard = '*star*';
    await create({
      name: 'Note',
      text: '**Note:** {clipboard}{cursor}!',
      format: 'markdown',
    });
    await run(idOf('Note'), 'insert-snippet');
    assert.equal(calls.at(-1), 'paste Note: *star*! (formatted) ←1');
    snippets.stop();
  });

  test('keywords are told as they change, and only then', async () => {
    const { create, snippets, run, idOf } = await setUp();
    let told = 0;
    const stop = snippets.onKeywords(() => {
      told += 1;
    });
    await create({ name: 'No keyword', text: 'x' });
    assert.equal(told, 0);
    await create({ name: 'Sig', text: 'Best wishes', keyword: 'sig' });
    assert.equal(told, 1);
    assert.deepEqual(
      snippets.keywordEntries().map(({ keyword }) => keyword),
      ['sig'],
    );
    await snippets.setKeyword(idOf('Sig'), 'bw');
    assert.equal(told, 2);
    await run(idOf('Sig'), 'delete-snippet');
    await run(idOf('Sig'), 'delete-snippet');
    assert.equal(told, 3);
    assert.deepEqual(snippets.keywordEntries(), []);
    stop();
    await create({ name: 'Other', text: 'x', keyword: 'oth' });
    assert.equal(told, 3);
    snippets.stop();
  });

  test('the launcher off, there are no keywords to watch for', async () => {
    const { create, snippets } = await setUp();
    await create({ name: 'Sig', text: 'Best', keyword: 'sig' });
    let told = 0;
    snippets.onKeywords(() => {
      told += 1;
    });
    snippets.stop();
    assert.deepEqual(snippets.keywordEntries(), []);
    assert.equal(told, 1);
  });

  test('an expansion is filled in and counted as a use', async () => {
    const { create, snippets, idOf, calls } = await setUp();
    await create({
      name: 'Sig',
      text: 'Copied: {clipboard}{cursor}.',
      keyword: 'sig',
    });
    const id = idOf('Sig');
    assert.deepEqual(await snippets.expansion(id), {
      filled: {
        text: 'Copied: on the clipboard.',
        format: 'plain',
        cursorOffset: 24,
      },
    });
    assert.deepEqual(calls, ['read clipboard', `learn ${snippetItemId(id)}`]);
    snippets.stop();
  });

  test('one that uses the selection, or asks for something, is refused for typing', async () => {
    const { create, snippets, idOf, calls } = await setUp();
    await create({ name: 'Quote', text: '“{selection}”', keyword: 'qq' });
    await create({
      name: 'Ask',
      text: 'Dear {argument name="who"}',
      keyword: 'dear',
    });
    await create({
      name: 'Default',
      text: 'Dear {argument name="who" default="all"}',
      keyword: 'dall',
    });
    const quote = await snippets.expansion(idOf('Quote'));
    assert.match('refused' in quote ? quote.refused : '', /selected text/);
    const ask = await snippets.expansion(idOf('Ask'));
    assert.match('refused' in ask ? ask.refused : '', /filled in/);
    assert.deepEqual(await snippets.expansion(idOf('Default')), {
      filled: { text: 'Dear all', format: 'plain' },
    });
    assert.deepEqual(await snippets.expansion('0'.repeat(32)), {
      refused: 'That snippet isn’t there any more',
    });
    // Nothing was read, and only the one that expanded was counted.
    assert.equal(calls.includes('read selection'), false);
    assert.equal(calls.filter((c) => c.startsWith('learn')).length, 1);
    snippets.stop();
  });

  test('a formatted one’s fields are escaped for its marks', async () => {
    const { create, snippets, idOf, state } = await setUp();
    state.clipboard = 'a*b';
    await create({
      name: 'F',
      text: '**{clipboard}**',
      keyword: 'ff',
      format: 'markdown',
    });
    assert.deepEqual(await snippets.expansion(idOf('F')), {
      filled: { text: '**a\\*b**', format: 'markdown' },
    });
    snippets.stop();
  });

  test('{browser-tab} that the browser refuses is refused for typing', async () => {
    const { create, snippets, idOf, state } = await setUp();
    state.tab = { kind: 'refused', browser: 'Safari' };
    await create({ name: 'Link', text: '{browser-tab}', keyword: 'lnk' });
    const answer = await snippets.expansion(idOf('Link'));
    assert.ok('refused' in answer);
    snippets.stop();
  });
});
