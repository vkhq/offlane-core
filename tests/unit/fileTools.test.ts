import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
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

const now = Date.UTC(2026, 10, 30);
const root = path.join(__dirname, '..', '..', '..');
const loader = createRequire(__filename)(
  path.join(root, 'scripts', 'webpack', 'manifest-requires-loader.cjs'),
) as (
  this: { resourcePath: string; emitError: (error: Error) => void },
  source: string,
) => string;

/** A manifest's source, through the main build's loader. */
function reduce(source: string) {
  const errors: string[] = [];
  const out = loader.call(
    { resourcePath: 'm.ts', emitError: ({ message }) => errors.push(message) },
    source,
  );
  return {
    errors,
    value: JSON.parse(
      out.slice('export default '.length).replace(/;\s*$/, ''),
    ) as ToolInfo & {
      requires: string[];
    },
  };
}

const toolsDir = path.join(root, 'src', 'tools');
const all = readdirSync(toolsDir, { recursive: true, encoding: 'utf8' })
  .filter((file) => /^[^/]+\/[^/]+\/manifest\.ts$/.test(file))
  .map((file) => reduce(readFileSync(path.join(toolsDir, file), 'utf8')));
const tools = all.map(({ value }) => value);
const toolsForKind = (
  kind: FileKind,
  ...rest: Parameters<typeof toolsForKinds> extends [unknown, ...infer Rest]
    ? Rest
    : never
) => toolsForKinds([kind], ...rest);
const ids = (list: ToolInfo[]) => list.map(({ id }) => id);

describe('the main build’s manifests', () => {
  test('every tool’s reduces without an error', () => {
    assert.ok(all.length > 30);
    assert.deepEqual(
      all.flatMap(({ errors }) => errors),
      [],
    );
    const download = tools.find(({ id }) => id === 'download-video');
    assert.equal(download?.enabledBy, 'ytdlp');
    assert.deepEqual(tools.find(({ id }) => id === 'transcribe')?.accepts, [
      'audio',
      'video',
    ]);
  });

  test('what each tool needs of macOS reaches main', () => {
    const needs = (id: string) =>
      (tools.find((tool) => tool.id === id) as { needs?: string[] }).needs;
    assert.deepEqual(needs('summarize'), ['model']);
    assert.deepEqual(needs('transcribe'), ['speech']);
    assert.deepEqual(needs('translate'), ['translation']);
    assert.deepEqual(needs('extract-text'), ['text']);
    assert.deepEqual(needs('remove-background'), ['subject']);
    assert.deepEqual(needs('trim-video'), []);
    assert.deepEqual(
      reduce("export default { id: 'x', name: 'X', needs: 'model' };").errors,
      ['m.ts: needs must be a literal list'],
    );
  });

  test('a tool is marked for one file exactly when its page has an editor', () => {
    const withEditor = readdirSync(toolsDir, {
      recursive: true,
      encoding: 'utf8',
    })
      .filter((file) => file.endsWith('/page.tsx'))
      .filter((file) =>
        /^\s+editor:/m.test(readFileSync(path.join(toolsDir, file), 'utf8')),
      )
      .map((file) => file.split('/')[1]);
    assert.ok(withEditor.length > 0);
    assert.deepEqual(
      tools
        .filter(({ oneFile }) => oneFile)
        .map(({ id }) => id)
        .sort(),
      withEditor.sort(),
    );
  });

  test('anything but literals stops the build', () => {
    for (const body of [
      "id: 'x', name: 'X', accepts: kinds",
      "id: 'x', name: 'X', accepts: ['video', kind]",
      "id: 'x', name: 'X', requires: needs",
      "id: 'x', name: title",
      "name: 'X'",
    ]) {
      assert.ok(reduce(`defineTool({ ${body} })`).errors.length > 0, body);
    }
    const fine = reduce(
      "defineTool({ id: 'x', name: 'It\\'s', accepts: ['pdf', // all\n 'image'] })",
    );
    assert.deepEqual(fine.errors, []);
    assert.equal(fine.value.name, "It's");
    assert.deepEqual(fine.value.accepts, ['pdf', 'image']);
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
      'summarize',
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
