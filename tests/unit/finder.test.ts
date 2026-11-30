import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  askForFinder,
  FinderSelection,
  finderSelection,
  MAX_SELECTED,
} from '../../main/launcher/providers/finder';
import type { RunScript } from '../../main/launcher/applescript';
import { actionTitle, checkRunRequest } from '../../shared/launcher/commands';
import { type ToolInfo, toolsForKinds } from '../../shared/launcher/fileTools';
import {
  FINDER_FILES_ID,
  FINDER_REFUSED_ID,
  type FinderContext,
  finderItemId,
  finderToolOf,
  selectionLabel,
  shortLabel,
} from '../../shared/launcher/finder';

const answering =
  (stdout: string, failure: string | null = null): RunScript =>
  async () => ({ stdout, failure });

const tools: ToolInfo[] = [
  { id: 'compress-images', name: 'Compress Images', accepts: ['image'] },
  { id: 'extract-text', name: 'Extract Text', accepts: ['image', 'pdf'] },
  { id: 'trim', name: 'Trim', accepts: ['video'], oneFile: true },
  { id: 'rename', name: 'Batch Rename', accepts: ['file'] },
];
const toolsFor = (kinds: Parameters<typeof toolsForKinds>[0]) =>
  toolsForKinds(kinds, tools, [], {}, 0);
const ids = (list: ToolInfo[]) => list.map(({ id }) => id);

describe('finderSelection', () => {
  test('paths, whatever is in their names', async () => {
    assert.deepEqual(
      await finderSelection(answering('/a/one.png\0/a/line\nbreak.png\0\n')),
      ['/a/one.png', '/a/line\nbreak.png'],
    );
    assert.deepEqual(await finderSelection(answering('\n')), []);
  });

  test('a folder or an app in it gives none, as do too many', async () => {
    assert.deepEqual(
      await finderSelection(answering('/a/one.png\0/a/folder/\0\n')),
      [],
    );
    assert.deepEqual(
      await finderSelection(answering('/a/b.png\0'.repeat(MAX_SELECTED + 1))),
      [],
    );
  });

  test('refused by macOS is told apart from any other failure', async () => {
    assert.equal(
      await finderSelection(
        answering(
          '',
          '31:40: execution error: Not authorized to send Apple events to Finder. (-1743)',
        ),
      ),
      'refused',
    );
    assert.equal(await finderSelection(answering('', 'timed out')), null);
  });

  test('turning it on leaves time to answer macOS’s question', async () => {
    const timeouts: number[] = [];
    const run: RunScript = async (_script, timeout) => {
      timeouts.push(timeout);
      return { stdout: '', failure: null };
    };
    await finderSelection(run);
    await askForFinder(run);
    assert.equal(timeouts[0], 1500);
    assert.ok(timeouts[1]! >= 60_000);
  });
});

describe('toolsForKinds', () => {
  test('only tools that take every file', () => {
    assert.deepEqual(ids(toolsFor(['image', 'image'])), [
      'rename',
      'compress-images',
      'extract-text',
    ]);
    assert.deepEqual(ids(toolsFor(['image', 'pdf'])), [
      'rename',
      'extract-text',
    ]);
    assert.deepEqual(ids(toolsFor(['image', 'video'])), ['rename']);
  });

  test('a tool for one file at a time isn’t offered several', () => {
    assert.deepEqual(ids(toolsFor(['video'])), ['rename', 'trim']);
    assert.deepEqual(ids(toolsFor(['video', 'video'])), ['rename']);
  });
});

test('selectionLabel', () => {
  assert.equal(selectionLabel(['a b.png'], ['image']), 'a b.png');
  assert.equal(selectionLabel(['a', 'b'], ['pdf', 'pdf']), '2 PDFs');
  assert.equal(selectionLabel(['a', 'b'], ['audio', 'audio']), '2 audio files');
  assert.equal(
    selectionLabel(['a', 'b', 'c'], ['image', 'pdf', 'pdf']),
    '3 files',
  );
});

test('shortLabel cuts in the middle, keeping the extension', () => {
  assert.equal(shortLabel('pic1.png'), 'pic1.png');
  assert.equal(shortLabel('exactly-20-chars.png'), 'exactly-20-chars.png');
  const long = shortLabel('a very long file name that goes on.png');
  assert.equal(long, 'a very long…s on.png');
  assert.ok(Array.from(long).length <= 20);
  assert.equal(
    shortLabel('no extension but very long'),
    'no extension bu…long',
  );
  // Never through the middle of an emoji.
  assert.equal(
    shortLabel(`${'😀'.repeat(30)}.mov`),
    `${'😀'.repeat(11)}…${'😀'.repeat(4)}.mov`,
  );
});

describe('FinderSelection', () => {
  const make = (
    selection: string[] | 'refused' | null,
    state = { on: true },
  ) => {
    const found: FinderContext[] = [];
    const asked = { count: 0 };
    const finder = new FinderSelection(
      () => state.on,
      toolsFor,
      (context) => found.push(context),
      async (image) => `data:${image.length}`,
      async () => {
        asked.count += 1;
        return selection;
      },
    );
    return { finder, found, asked };
  };

  test('tells the page the tools, never the paths, until it hides', async () => {
    const paths = ['/Users/me/a.png', '/Users/me/b.jpg'];
    const { finder, found } = make(paths);
    await finder.look();
    const files = {
      label: '2 images',
      kind: 'image',
      tools: ['rename', 'compress-images', 'extract-text'],
    };
    assert.deepEqual(found, [
      files,
      // The picture follows.
      { ...files, thumbnail: `data:${paths[0].length}` },
    ]);
    assert.ok(!JSON.stringify(found).includes('/Users'));
    const row = finder.lookup(finderItemId('compress-images'));
    assert.ok(row && row !== 'refused');
    assert.deepEqual(row.paths, paths);
    assert.equal(finder.lookup(finderItemId('trim')), null);
    assert.equal(finder.lookup(FINDER_REFUSED_ID), null);
    assert.equal(finder.preview(FINDER_FILES_ID), paths[0]);
    assert.equal(finder.preview(finderItemId('rename')), null);
    finder.clear();
    assert.equal(finder.preview(FINDER_FILES_ID), null);
    assert.equal(finder.lookup(finderItemId('compress-images')), null);
  });

  test('turned off, Finder isn’t asked', async () => {
    const { finder, found, asked } = make(['/a.png'], { on: false });
    await finder.look();
    assert.deepEqual([found, asked.count], [[], 0]);
  });

  test('refused: one row, to allow it', async () => {
    const { finder, found } = make('refused');
    await finder.look();
    assert.deepEqual(found, ['refused']);
    assert.equal(finder.lookup(FINDER_REFUSED_ID), 'refused');
    assert.equal(finder.lookup(finderItemId('rename')), null);
  });

  test('nothing selected, no answer, or an answer too late: nothing', async () => {
    for (const selection of [[], null]) {
      const { finder, found } = make(selection);
      await finder.look();
      assert.deepEqual(found, []);
    }
    const { finder, found } = make(['/a.png']);
    const looking = finder.look();
    finder.clear();
    await looking;
    assert.deepEqual(found, []);
  });
});

test('its rows: ids, titles and the run check', () => {
  const id = finderItemId('compress-images');
  assert.equal(finderToolOf(id), 'compress-images');
  assert.equal(finderToolOf(FINDER_REFUSED_ID), null);
  assert.equal(actionTitle('open', 'context', id), 'Open with Selection');
  assert.equal(
    actionTitle('open', 'context', FINDER_REFUSED_ID),
    'Open System Settings',
  );
  const request = { itemId: id, action: 'open', query: '' };
  assert.equal(checkRunRequest(request, new Set()), null);
  assert.ok(checkRunRequest(request, new Set(), new Set([id])));
  // The attached files can be previewed while offered, and nothing else.
  const files = { itemId: FINDER_FILES_ID, action: 'quick-look', query: '' };
  const known = new Set([FINDER_FILES_ID]);
  assert.ok(checkRunRequest(files, new Set(), known));
  assert.equal(checkRunRequest(files, new Set()), null);
  assert.equal(
    checkRunRequest({ ...files, action: 'open' }, new Set(), known),
    null,
  );
});
