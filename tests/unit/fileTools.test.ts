import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  checkRunRequest,
  describeActions,
} from '../../shared/launcher/commands';
import {
  listsTool,
  readyToolIds,
  type ToolInfo,
  toolsForKinds,
} from '../../shared/launcher/fileTools';
import type { FileKind } from '../../shared/fileKinds';
import { catalog } from '../../shared/tools/catalog';
import { bundledTools } from '../../src/tools/registry';

const now = Date.UTC(2026, 10, 30);
// Every tool, as the core gives them to the launcher.
const tools = [...bundledTools().accepts.values()];
const toolsForKind = (
  kind: FileKind,
  ...rest: Parameters<typeof toolsForKinds> extends [unknown, ...infer Rest]
    ? Rest
    : never
) => toolsForKinds([kind], ...rest);
const ids = (list: ToolInfo[]) => list.map(({ id }) => id);

describe('the catalogue’s manifests', () => {
  test('every tool reaches the core, with what it takes', () => {
    assert.equal(tools.length, catalog.length);
    assert.ok(tools.length > 30);
    const download = tools.find(({ id }) => id === 'download-video');
    assert.equal(download?.enabledBy, 'ytdlp');
    assert.deepEqual(tools.find(({ id }) => id === 'transcribe')?.accepts, [
      'audio',
      'video',
    ]);
  });

  test('what each tool needs of macOS reaches the core', () => {
    const { needs } = bundledTools();
    assert.deepEqual(needs.get('summarize'), ['model']);
    assert.deepEqual(needs.get('transcribe'), ['speech']);
    assert.deepEqual(needs.get('translate'), ['translation']);
    assert.deepEqual(needs.get('extract-text'), ['text']);
    assert.deepEqual(needs.get('remove-background'), ['subject']);
    assert.deepEqual(needs.get('trim-video'), []);
  });
});

describe('toolsForKind', () => {
  test('the tools for a kind, and those for any file, by name', () => {
    const pdf = toolsForKind('pdf', tools, [], {}, now);
    assert.ok(ids(pdf).includes('compress-pdf'));
    assert.ok(ids(pdf).includes('summarize'));
    assert.ok(ids(pdf).includes('translate'));
    assert.ok(!ids(pdf).includes('video-to-gif'));
    const names = pdf.map(({ name }) => name);
    assert.deepEqual(
      names,
      [...names].sort((a, b) => a.localeCompare(b)),
    );
    assert.deepEqual(ids(toolsForKind('file', tools, [], {}, now)), [
      'batch-rename',
    ]);
  });

  test('those used most come first, fading with time', () => {
    const week = 7 * 24 * 60 * 60 * 1000;
    const used = {
      'video-to-gif': [2, now - 4 * week] as [number, number],
      'trim-video': [1, now] as [number, number],
    };
    assert.deepEqual(
      ids(toolsForKind('video', tools, [], used, now)).slice(0, 2),
      ['trim-video', 'video-to-gif'],
    );
  });

  test('one waiting for a program is left out until it is on', () => {
    const waiting: ToolInfo[] = [
      { id: 'a', name: 'A', accepts: ['video'], enabledBy: 'ytdlp' },
    ];
    assert.deepEqual(toolsForKind('video', waiting, [], {}, now), []);
    assert.equal(toolsForKind('video', waiting, ['ytdlp'], {}, now).length, 1);
  });
});

describe('Open in a tool', () => {
  const toolIds = new Set(['trim-video']);
  const id = 'file:/Users/me/a.mov';
  const known = new Set([id, 'app:x']);
  const ask = (request: object) =>
    checkRunRequest({ query: 'a', ...request }, toolIds, known);

  test('a known file and a known tool pass', () => {
    assert.deepEqual(
      ask({ itemId: id, action: 'open-in-tool', toolId: 'trim-video' }),
      {
        kind: 'file',
        itemId: id,
        action: 'open-in-tool',
        query: 'a',
        inTool: 'trim-video',
      },
    );
  });

  test('no tool, an unknown one, or not a file is refused', () => {
    for (const request of [
      { itemId: id, action: 'open-in-tool' },
      { itemId: id, action: 'open-in-tool', toolId: '../settings' },
      { itemId: id, action: 'open-in-tool', toolId: 7 },
      { itemId: 'app:x', action: 'open-in-tool', toolId: 'trim-video' },
      {
        itemId: 'tool:trim-video',
        action: 'open-in-tool',
        toolId: 'trim-video',
      },
      { itemId: 'file:/etc/x', action: 'open-in-tool', toolId: 'trim-video' },
    ]) {
      assert.equal(ask(request), null, JSON.stringify(request));
    }
  });

  test('⌘K lists the tools after the file’s own actions, before Trash', () => {
    const actions = describeActions({ kind: 'file', itemId: id }, [
      { id: 'trim-video', name: 'Trim Video' },
    ]);
    assert.deepEqual(actions.at(-2), {
      id: 'open-in-tool',
      title: 'Open in Trim Video',
      group: 'tools',
      toolId: 'trim-video',
    });
    assert.deepEqual(
      actions.map((action) => action.id),
      [
        'open',
        'reveal',
        'quick-look',
        'copy-file',
        'copy-path',
        'copy-name',
        'open-in-tool',
        'trash',
      ],
    );
  });
});

describe('a tool that takes only some extensions', () => {
  const sheet = 'convert-spreadsheet';
  const offers = (kinds: FileKind[], names?: string[]) =>
    ids(toolsForKinds(kinds, tools, [], {}, now, names)).includes(sheet);

  test('is offered for files named as ones it takes, whatever their kind', () => {
    assert.ok(tools.find(({ id }) => id === sheet)?.extensions);
    assert.equal(offers(['document'], ['Budget.xlsx']), true);
    assert.equal(offers(['document', 'document'], ['a.csv', 'b.ODS']), true);
    // JSON is no document, but this tool lists it.
    assert.equal(offers(['file'], ['rows.json']), true);
  });

  test('isn’t offered for a file of its kind named as another', () => {
    assert.equal(offers(['document'], ['Letter.docx']), false);
    assert.equal(offers(['document', 'document'], ['a.csv', 'b.txt']), false);
    assert.equal(offers(['file'], ['data.bin']), false);
  });

  test('isn’t offered when the files’ names aren’t given', () => {
    // It can't be told whether they fit, so it is left out, while a tool
    // for any document still is.
    assert.equal(offers(['document']), false);
    assert.equal(offers(['file']), false);
    assert.ok(
      ids(toolsForKinds(['document'], tools, [], {}, now)).includes(
        'translate',
      ),
    );
  });
});

describe('ready tools', () => {
  // As main offers tools for files: only the ready ones are looked at.
  const offered = (kind: FileKind, connected: string[], on = false) => {
    const ready = new Set(readyToolIds(tools, connected));
    return ids(
      toolsForKinds(
        [kind],
        tools.filter(({ id }) => ready.has(id)),
        on ? ['ytdlp'] : [],
        {},
        now,
      ),
    );
  };

  test('with only Trim Video connected, a video offers just that', () => {
    assert.deepEqual(offered('video', ['trim-video']), ['trim-video']);
    assert.deepEqual(offered('pdf', ['trim-video']), []);
    assert.deepEqual(offered('image', ['trim-video']), []);
  });

  test('one that runs through a program is ready, and listed once it is on', () => {
    const ready = new Set(readyToolIds(tools, ['trim-video']));
    const download = tools.find(({ id }) => id === 'download-video');
    assert.ok(download && ready.has('download-video'));
    assert.equal(listsTool(download, ready, []), false);
    assert.equal(listsTool(download, ready, ['ytdlp']), true);
  });

  test('one that isn’t ready is listed only while its alias is typed', () => {
    const ready = new Set(readyToolIds(tools, ['trim-video']));
    const pdf = { id: 'merge-pdfs' };
    assert.equal(listsTool(pdf, ready, []), false);
    assert.equal(listsTool(pdf, ready, [], true), true);
    assert.equal(listsTool({ id: 'trim-video' }, ready, []), true);
  });

  test('an unknown id is never ready', () => {
    assert.deepEqual(readyToolIds(tools, ['nothing-like-it']), [
      'download-video',
    ]);
  });
});
