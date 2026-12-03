import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { LauncherDatabase } from '../../main/launcher/service/database';
import type { KeySealer } from '../../main/launcher/service/db';
import {
  removeOldImageFiles,
  writeImageFile,
} from '../../main/launcher/service/features/clipboard/exports';
import { ClipHistory } from '../../main/launcher/service/features/clipboard/history';
import { ClipboardView } from '../../main/launcher/service/features/clipboard/view';
import { Views } from '../../main/launcher/service/views';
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
    database: new LauncherDatabase({
      dir: path.join(root, String((dirs += 1))),
      sealer,
    }),
    now,
  });
  await history.open();
  const add = (text: string, kind: Exclude<ClipKind, 'image'> = 'text') => {
    time += 1000;
    return history.addText(text, kind, history.mac('text', text) ?? '') ?? 0;
  };
  const patches: ViewPatch[] = [];
  const views = new Views((patch) => patches.push(patch));
  const state = {
    enabled: true,
    download: true,
    canPaste: false,
    ready: true,
    pastes: true,
  };
  const calls: string[] = [];
  /** A hash, as the calls name it: "known" for what is kept. */
  const named = (hash: string, kind: 'text' | 'image') =>
    hash === history.mac(kind, kind === 'text' ? 'one' : 'full picture')
      ? 'known'
      : hash;
  const view = new ClipboardView({
    history,
    views,
    enabled: () => state.enabled,
    locale: () => 'en-GB',
    now,
    use: {
      writeText: async (text) => void calls.push(`write text ${text}`),
      writeImage: async (png) => void calls.push(`write image ${png}`),
      ownCopy: (hash, kind) =>
        void calls.push(`own ${kind} ${named(hash, kind)}`),
      hidePanel: async () => void calls.push('hide'),
      canPaste: () => state.canPaste,
      pasteReady: () => state.ready,
      paste: async (content) => {
        calls.push(
          `paste ${'text' in content ? content.text : content.png.toString()}`,
        );
        return state.pastes;
      },
      tell: (title) => void calls.push(`tell ${title}`),
      openLink: async (link) => void calls.push(`open ${link}`),
      canDownload: () => state.download,
      downloadVideo: async (link) => {
        calls.push(`download ${link}`);
        return { kind: 'done', hide: true };
      },
      imageTools: () => [
        { id: 'compress-images', name: 'Compress Images' },
        { id: 'convert-images', name: 'Convert Images' },
      ],
      openImageIn: async (toolId, png) => {
        calls.push(`${toolId} ${png}`);
        return { kind: 'done', hide: true };
      },
    },
  });
  const later = () => void (time += 1000);
  return { history, add, later, views, view, patches, state, calls };
}

const pushed = (result: RunResult) => {
  assert.equal(result.kind, 'push');
  return result as Extract<RunResult, { kind: 'push' }>;
};
const titles = (view: ListView) =>
  view.sections.map(({ title, items }) => [title, items.map((i) => i.title)]);
const toolIds = new Set(['compress-images', 'convert-images', 'trim-video']);
const run = (
  view: ClipboardView,
  itemId: string,
  action: string,
  toolId?: string,
) => {
  const checked = checkRunRequest(
    { itemId, action, query: '', toolId },
    toolIds,
    { has: (id) => view.has(id) },
  );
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
        ['copy-clip', '↵'],
        ['pin', '⌘⇧P'],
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
      view.actions({ kind: 'clip', itemId: 'clip:1', id: 1 })[1].id,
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

describe('what can be done with a copy', () => {
  test('↵ copies it back, tells the watcher first, and moves it up', async () => {
    const { add, later, history, view, calls } = await setUp();
    add('one');
    add('two');
    pushed(view.open());
    later();
    const result = await run(view, 'clip:1', 'copy-clip');
    assert.deepEqual(result, {
      kind: 'done',
      hide: false,
      toast: 'Copied: press ⌘V to paste',
      thenHide: true,
    });
    assert.deepEqual(calls, ['own text known', 'write text one']);
    assert.ok(
      (history.get(1)?.lastUsed ?? 0) > (history.get(2)?.lastUsed ?? 0),
    );
    assert.equal(history.count(), 2);
  });

  test('a picture is copied back whole, and opens in a picture tool', async () => {
    const { history, view, calls } = await setUp();
    await history.addImage(
      {
        png: Buffer.from('full picture'),
        width: 8,
        height: 6,
        thumbnail: Buffer.from('thumb'),
      },
      history.mac('image', 'full picture') ?? '',
    );
    pushed(view.open());
    // The tools after what is done to the copy itself, before Delete.
    const listed = view
      .actions({ kind: 'clip', itemId: 'clip:1', id: 1 })
      .map(({ title, toolId, group }) => [title, toolId, group]);
    const tools = listed.findIndex(([, , group]) => group === 'tools');
    assert.deepEqual(listed.slice(tools, tools + 2), [
      ['Open in Compress Images', 'compress-images', 'tools'],
      ['Open in Convert Images', 'convert-images', 'tools'],
    ]);
    assert.ok(listed.slice(0, tools).every(([, , group]) => group === 'main'));
    assert.ok(
      listed.slice(tools + 2).every(([, , group]) => group === 'danger'),
    );
    await run(view, 'clip:1', 'copy-clip');
    await run(view, 'clip:1', 'open-in-tool', 'convert-images');
    assert.deepEqual(calls, [
      'own image known',
      'write image full picture',
      'convert-images full picture',
    ]);
    // Only the picture tools, and only for a picture.
    assert.equal(
      checkRunRequest(
        {
          itemId: 'clip:1',
          action: 'open-in-tool',
          query: '',
          toolId: 'trim-video',
        },
        toolIds,
        { has: (id) => view.has(id) },
      ),
      null,
    );
  });

  test('↵ pastes where that can be done, and ⌘↵ copies', async () => {
    const { add, later, view, state, calls } = await setUp();
    state.canPaste = true;
    add('one');
    pushed(view.open());
    later();
    const actions = view.actions({ kind: 'clip', itemId: 'clip:1', id: 1 });
    assert.deepEqual(
      actions.slice(0, 2).map(({ id, shortcut }) => [id, shortcut]),
      [
        ['paste-clip', '↵'],
        ['copy-clip', '⌘↵'],
      ],
    );
    assert.deepEqual(await run(view, 'clip:1', 'paste-clip'), {
      kind: 'done',
      hide: true,
    });
    assert.deepEqual(calls, ['paste one']);
  });

  test('not allowed to paste, it is copied, saying how to allow it', async () => {
    const { add, view, state, calls } = await setUp();
    state.canPaste = true;
    state.ready = false;
    add('one');
    pushed(view.open());
    const result = await run(view, 'clip:1', 'paste-clip');
    assert.ok(result.kind === 'done' && result.thenHide);
    assert.match(result.toast ?? '', /Accessibility/);
    assert.deepEqual(calls, ['own text known', 'write text one']);
  });

  test('a paste that fails is copied, and said so', async () => {
    const { add, view, state, calls } = await setUp();
    state.canPaste = true;
    state.pastes = false;
    add('one');
    pushed(view.open());
    await run(view, 'clip:1', 'paste-clip');
    assert.deepEqual(calls, [
      'paste one',
      'own text known',
      'write text one',
      'hide',
      'tell Copied',
    ]);
  });

  test('says which app it was copied in', async () => {
    const { history, view } = await setUp();
    history.addText('a', 'text', history.mac('text', 'a') ?? '', 'Safari');
    // Copied back, by Offlane: still where it came from.
    history.touch(history.mac('text', 'a') ?? '');
    const list = pushed(view.open()).view as ListView;
    const detail = list.sections[1].items[0].detail;
    assert.ok(
      detail?.metadata.some(
        ({ label, value }) => label === 'Application' && value === 'Safari',
      ),
    );
  });

  test('a picture tool is refused for text', async () => {
    const { add, view } = await setUp();
    add('one');
    pushed(view.open());
    await assert.rejects(
      run(view, 'clip:1', 'open-in-tool', 'compress-images'),
      /doesn’t take/,
    );
  });

  test('a link opens in the browser, or in Download Video while it is on', async () => {
    const { add, view, calls, state } = await setUp();
    add('https://example.com/watch?v=1', 'link');
    add('plain text');
    const list = pushed(view.open()).view as ListView;
    const [text, link] = list.sections[1].items;
    assert.deepEqual(link.actions.slice(0, 3), [
      'copy-clip',
      'open-link',
      'download-video',
    ]);
    assert.equal(text.actions.includes('open-link'), false);
    await run(view, 'clip:1', 'open-link');
    await run(view, 'clip:1', 'download-video');
    assert.deepEqual(calls, [
      'hide',
      'open https://example.com/watch?v=1',
      'download https://example.com/watch?v=1',
    ]);
    await assert.rejects(run(view, 'clip:2', 'open-link'), /Not a web link/);
    state.download = false;
    await assert.rejects(run(view, 'clip:1', 'download-video'), /off/);
    const again = pushed(view.open()).view as ListView;
    assert.equal(
      again.sections[1].items[1].actions.includes('download-video'),
      false,
    );
  });
});

describe('a picture written out for a tool', () => {
  test('is named for when, never overwrites, and is the person’s only', async () => {
    const dir = path.join(root, 'images');
    const at = new Date(2026, 10, 30, 14, 5, 9).getTime();
    const first = await writeImageFile(dir, Buffer.from('a'), at);
    const second = await writeImageFile(dir, Buffer.from('b'), at);
    assert.equal(
      path.basename(first),
      'Clipboard Image 2026-11-30 at 14.05.09.png',
    );
    assert.equal(
      path.basename(second),
      'Clipboard Image 2026-11-30 at 14.05.09 2.png',
    );
    assert.equal(readFileSync(first, 'utf8'), 'a');
    assert.equal(statSync(first).mode & 0o777, 0o600);
  });

  test('is deleted a day later', async () => {
    const dir = path.join(root, 'old-images');
    const file = await writeImageFile(dir, Buffer.from('a'));
    await removeOldImageFiles(dir, Date.now() + 60_000);
    assert.equal(existsSync(file), true);
    await removeOldImageFiles(dir, Date.now() + 2 * 86_400_000);
    assert.equal(existsSync(file), false);
    // All of them, with clipboard history.
    const fresh = await writeImageFile(dir, Buffer.from('b'));
    await removeOldImageFiles(dir, Date.now(), true);
    assert.equal(existsSync(fresh), false);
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
