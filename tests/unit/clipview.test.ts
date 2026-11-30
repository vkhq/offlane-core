import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { KeySealer } from '../../main/launcher/db';
import { ClipHistory } from '../../main/launcher/features/clipboard/history';
import { ClipboardView } from '../../main/launcher/features/clipboard/view';
import { Views } from '../../main/launcher/views';
import {
  type ClipKind,
  clipTitle,
  MAX_PREVIEW,
} from '../../shared/launcher/clipboard';
import { checkItemId, checkRunRequest } from '../../shared/launcher/commands';
import { parseScope } from '../../shared/launcher/query';
import type { RunResult } from '../../shared/launcher/types';
import {
  type ListView,
  type OpenView,
  stackReducer,
  type ViewPatch,
} from '../../shared/launcher/views';

const root = mkdtempSync(path.join(tmpdir(), 'launcher-clipview-'));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;

const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(text).reverse(),
  decrypt: async (data) => Buffer.from(data).reverse().toString(),
};

const t0 = Date.UTC(2026, 10, 30, 12);

async function setUp() {
  let time = t0;
  const now = () => time;
  const history = new ClipHistory({
    dir: path.join(root, String((dirs += 1))),
    sealer,
    now,
  });
  await history.open();
  const add = (text: string, kind: Exclude<ClipKind, 'image'> = 'text') => {
    time += 1000;
    return history.addText(text, kind, history.mac('text', text) ?? '') ?? 0;
  };
  const patches: ViewPatch[] = [];
  const views = new Views((patch) => patches.push(patch));
  const state = { enabled: true };
  const view = new ClipboardView({
    history,
    views,
    enabled: () => state.enabled,
    locale: () => 'en-GB',
    now,
  });
  return { history, add, views, view, patches, state };
}

const pushed = (result: RunResult) => {
  assert.equal(result.kind, 'push');
  return result as Extract<RunResult, { kind: 'push' }>;
};
const titles = (view: ListView) =>
  view.sections.map(({ title, items }) => [title, items.map((i) => i.title)]);
const run = (view: ClipboardView, itemId: string, action: string) => {
  const checked = checkRunRequest({ itemId, action, query: '' }, new Set(), {
    has: (id) => view.has(id),
  });
  assert.ok(checked && checked.kind === 'clip', `${action} ${itemId}`);
  return view.run(checked as Extract<typeof checked, { kind: 'clip' }>);
};

describe('the clipboard history view', () => {
  test('lists copies newest first, by id only, with their detail', async () => {
    const { add, view } = await setUp();
    add('first copy');
    add('https://example.com/a', 'link');
    add('#1e90ff', 'colour');
    const { view: list } = pushed(view.open());
    assert.equal(list.type, 'list');
    const shown = list as ListView;
    assert.equal(shown.detail, 'side');
    assert.equal(shown.search, 'main');
    assert.deepEqual(titles(shown), [
      ['Pinned', []],
      ['Recent', ['#1e90ff', 'https://example.com/a', 'first copy']],
    ]);
    const [colour, link] = shown.sections[1].items;
    assert.equal(colour.id, 'clip:3');
    assert.equal(colour.clip, 'colour');
    assert.equal(colour.detail?.colour, '#1e90ff');
    assert.equal(link.clip, 'link');
    assert.ok(link.detail?.metadata.some(({ label }) => label === 'Copied'));
    assert.ok(view.has('clip:1'));
    assert.equal(view.has('clip:99'), false);
  });

  test('hands the page only the start of a long copy', async () => {
    const { add, view } = await setUp();
    const long = `${'word '.repeat(2000)}the end`;
    add(long);
    const item = (pushed(view.open()).view as ListView).sections[1].items[0];
    assert.ok(item.title.length <= 100);
    assert.ok((item.detail?.text?.length ?? 0) <= MAX_PREVIEW);
    assert.equal(JSON.stringify(item).includes('the end'), false);
  });

  test('a picture comes as its thumbnail, a data: URL', async () => {
    const { history, view } = await setUp();
    await history.addImage(
      {
        png: Buffer.from('full picture'),
        width: 800,
        height: 600,
        thumbnail: Buffer.from('thumb'),
      },
      'picture',
    );
    const item = (pushed(view.open()).view as ListView).sections[1].items[0];
    assert.equal(item.title, 'Image (800 × 600)');
    assert.equal(
      item.detail?.image,
      `data:image/png;base64,${Buffer.from('thumb').toString('base64')}`,
    );
    assert.equal(JSON.stringify(item).includes('full picture'), false);
  });

  test('searches in main, narrowed by kind', async () => {
    const { add, view, views } = await setUp();
    add('meeting notes');
    add('https://meet.example.com', 'link');
    add('something else');
    const { viewId } = pushed(view.open());
    const found = await views.search(viewId, 'meet');
    assert.deepEqual(
      found.map(({ items }) => items.map(({ title }) => title)),
      [[], ['https://meet.example.com', 'meeting notes']],
    );
    const links = await views.search(viewId, '', 'link');
    assert.deepEqual(
      links[1].items.map(({ title }) => title),
      ['https://meet.example.com'],
    );
    await assert.rejects(views.search(viewId, '', 'passwords'));
  });

  test('pins and unpins: a pinned copy has a section of its own', async () => {
    const { add, view, patches } = await setUp();
    add('one');
    add('two');
    pushed(view.open());
    const actions = view.actions({ kind: 'clip', itemId: 'clip:1', id: 1 });
    assert.deepEqual(
      actions.map(({ id, shortcut }) => [id, shortcut]),
      [
        ['pin', '↵'],
        ['delete-clip', '⌃X'],
        ['delete-all-clips', undefined],
      ],
    );
    const pinned = await run(view, 'clip:1', 'pin');
    assert.equal(pinned.kind === 'done' && pinned.toast, 'Pinned');
    const patch = patches.at(-1);
    assert.ok(patch?.op === 'set-items');
    assert.deepEqual(
      patch.payload.map(({ title, items }) => [title, items.map((i) => i.id)]),
      [
        ['Pinned', ['clip:1']],
        ['Recent', ['clip:2']],
      ],
    );
    assert.equal(
      view.actions({ kind: 'clip', itemId: 'clip:1', id: 1 })[0].id,
      'unpin',
    );
    await run(view, 'clip:1', 'unpin');
  });

  test('deletes one, and all only with a second ↵', async () => {
    const { add, history, view } = await setUp();
    add('one');
    add('two');
    add('three');
    pushed(view.open());
    await run(view, 'clip:2', 'delete-clip');
    assert.equal(history.count(), 2);
    const asked = await run(view, 'clip:1', 'delete-all-clips');
    assert.equal(asked.kind === 'done' && asked.confirm, true);
    assert.equal(history.count(), 2);
    const done = await run(view, 'clip:1', 'delete-all-clips');
    assert.equal(done.kind === 'done' && done.toast, 'Deleted 2 copies');
    assert.equal(history.count(), 0);
  });

  test('only rows handed out this show can be acted on', async () => {
    const { add, view } = await setUp();
    add('one');
    assert.equal(
      checkItemId('clip:1', new Set(), { has: (id) => view.has(id) }),
      null,
    );
    pushed(view.open());
    assert.ok(checkItemId('clip:1', new Set(), { has: (id) => view.has(id) }));
    view.clear();
    assert.equal(view.has('clip:1'), false);
  });

  test('`c ` finds copies, pinned first, and nothing while it is off', async () => {
    const { add, view, state } = await setUp();
    add('apple pie');
    add('apple tart');
    pushed(view.open());
    await run(view, 'clip:1', 'pin');
    assert.deepEqual(
      view.search('apple').map(({ title }) => title),
      ['apple pie', 'apple tart'],
    );
    state.enabled = false;
    assert.deepEqual(view.search('apple'), []);
    assert.throws(() => view.open(), /off/);
    assert.equal(view.has('clip:1'), false);
  });
});

describe('the c scope', () => {
  test('is one only while clipboard history is on', () => {
    assert.deepEqual(parseScope('c notes'), { scope: null, text: 'c notes' });
    assert.deepEqual(parseScope('c notes', { clipboard: true }), {
      scope: 'clipboard',
      text: 'notes',
    });
    assert.deepEqual(parseScope('f notes', { clipboard: true }), {
      scope: 'files',
      text: 'notes',
    });
  });
});

describe('a list’s filter', () => {
  test('is kept per view, and selects the first row again', () => {
    const list: ListView = { type: 'list', title: 'L', sections: [] };
    const stack = [
      { type: 'push', viewId: 'a', view: list },
      { type: 'select', itemId: 'x' },
      { type: 'filter', filter: 'image' },
    ] as const;
    const [open] = stack.reduce(stackReducer, [] as readonly OpenView[]);
    assert.equal(open.filter, 'image');
    assert.equal(open.selectedId, null);
  });
});

describe('clipTitle', () => {
  test('is the first line with text, spaces run together', () => {
    assert.equal(clipTitle('\n\n  Hello   there \nmore'), 'Hello there');
    assert.equal(clipTitle('x'.repeat(300)).length, 100);
  });
});
