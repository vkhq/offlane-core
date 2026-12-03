import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  askForFinder,
  FinderSelection,
  finderSelection,
  MAX_SELECTED,
  selectionForTool,
} from '../../main/launcher/service/providers/finder';
import type { RunScript } from '../../main/launcher/service/applescript';
import { actionTitle, checkRunRequest } from '../../shared/launcher/commands';
import { type ToolInfo, toolsForKinds } from '../../shared/launcher/fileTools';
import { FINDER_REFUSED_ID } from '../../shared/launcher/finder';
import { selectionLabel, shortLabel } from '../../shared/launcher/held';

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
  test('Finder answers only while it is in front', async () => {
    let asked = '';
    await finderSelection(async (script) => {
      asked = script;
      return { stdout: '', failure: null };
    });
    assert.match(asked, /if not frontmost then return ""/);
  });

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
    '1 image, 2 PDFs',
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
    const found: string[][] = [];
    const refused = { count: 0 };
    const asked = { count: 0 };
    const finder = new FinderSelection(
      () => state.on,
      (paths) => found.push(paths),
      () => (refused.count += 1),
      async () => {
        asked.count += 1;
        return selection;
      },
    );
    return { finder, found, refused, asked };
  };

  test('reports what is selected, to be held', async () => {
    const paths = ['/Users/me/a.png', '/Users/me/b.jpg'];
    const { finder, found } = make(paths);
    await finder.look();
    assert.deepEqual(found, [paths]);
    assert.equal(finder.lookup(FINDER_REFUSED_ID), null);
  });

  test('turned off, Finder isn’t asked', async () => {
    const { finder, found, asked } = make(['/a.png'], { on: false });
    await finder.look();
    assert.deepEqual([found, asked.count], [[], 0]);
  });

  test('refused: one row, to allow it, until the panel hides', async () => {
    const { finder, found, refused } = make('refused');
    await finder.look();
    assert.deepEqual([found, refused.count], [[], 1]);
    assert.equal(finder.lookup(FINDER_REFUSED_ID), 'refused');
    assert.equal(finder.lookup('context:finder:rename'), null);
    finder.clear();
    assert.equal(finder.lookup(FINDER_REFUSED_ID), null);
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

  test('let go meanwhile, a late answer doesn’t hold it again', async () => {
    const { finder, found } = make(['/a.png']);
    const looking = finder.look();
    finder.drop();
    await looking;
    assert.deepEqual(found, []);
  });
});

describe('a tool’s hotkey takes Finder’s selection', () => {
  const answer = (paths: string[] | 'refused' | null) => async () => paths;

  test('when the tool takes every file', async () => {
    const taken = await selectionForTool(
      'compress-images',
      toolsFor,
      answer(['/a/b.png', '/a/c.jpg']),
    );
    assert.equal(taken?.tool.id, 'compress-images');
    assert.deepEqual(taken?.paths, ['/a/b.png', '/a/c.jpg']);
  });

  test('not when it doesn’t, nor with nothing selected or no answer', async () => {
    for (const paths of [['/a/b.mov'], [], null, 'refused' as const]) {
      assert.equal(
        await selectionForTool('compress-images', toolsFor, answer(paths)),
        null,
      );
    }
    // Trim takes one video at a time.
    assert.equal(
      await selectionForTool('trim', toolsFor, answer(['/a.mov', '/b.mov'])),
      null,
    );
  });
});

test('the row that helps when macOS refused', () => {
  assert.equal(
    actionTitle('open', 'context', FINDER_REFUSED_ID),
    'Open System Settings',
  );
  const request = { itemId: FINDER_REFUSED_ID, action: 'open', query: '' };
  assert.equal(checkRunRequest(request, new Set()), null);
  assert.ok(checkRunRequest(request, new Set(), new Set([FINDER_REFUSED_ID])));
});
