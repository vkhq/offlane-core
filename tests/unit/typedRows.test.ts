import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { Held } from '../../src/launcher/held';
import { runHeldRow } from '../../src/launcher/heldRun';
import type { FileKind } from '../../shared/fileKinds';
import { type ToolInfo, toolsForKinds } from '../../shared/launcher/fileTools';
import {
  heldItem,
  heldSections,
  type HeldState,
  heldToolOf,
  withTyped,
} from '../../shared/launcher/held';
import { typedRunsFor } from '../../shared/launcher/heldRows';
import { checkTypedRequest, readSettings } from '../../shared/launcher/params';
import type { LauncherItem } from '../../shared/launcher/types';
import { loadTools } from './toolLaunches';

const all = loadTools();
const optionsOf = (id: string) => all.find((tool) => tool.id === id)?.options;
const launchOf = (id: string) => all.find((tool) => tool.id === id)?.launch;
const tools: ToolInfo[] = all
  .filter(({ hasHandler }) => hasHandler)
  .map(({ id, name, accepts, oneFile }) => ({
    id,
    name,
    accepts: accepts as FileKind[],
    ...(oneFile && { oneFile }),
  }));

function holding() {
  let state: HeldState | null = null;
  let next = 0;
  const held = new Held({
    toolsFor: (kinds) => toolsForKinds(kinds, tools, [], {}, 0),
    launchOf,
    push: (now) => (state = now),
    newId: () => `h${++next}`,
    readTyped: (text, kind, facts, count) =>
      readSettings(text, { kind, facts, count, optionsOf, launchOf }),
    stat: async () => ({}),
  });
  return { held, state: () => state };
}

describe('settings typed, as rows', () => {
  test('a row for what was read, good for this hold and this text', () => {
    const { held } = holding();
    held.hold(['/v/clip.mov'], 'drop');
    const { rows } = held.typed('0:10-0:25');
    assert.equal(rows.length, 1);
    const [{ row }] = rows;
    assert.equal(row.id, 'held:h1:trim-video:typed-1-0');
    assert.equal(row.title, 'Trim 0:10 – 0:25 (15 s)');
    assert.equal(row.does, 'run');
    assert.equal(heldToolOf(row.id), 'trim-video');
    assert.deepEqual(held.typedValues(row.id), { start: 10, end: 25 });
    assert.equal(held.lookup(row.id), row);
    // What the page is handed says nothing of the values.
    assert.ok(!JSON.stringify(heldItem(row)).includes('25,'));
    assert.ok(!JSON.stringify(heldItem(row)).includes('"start"'));
    // Newer text: the row for the older is refused.
    held.typed('0:10-0:30');
    assert.equal(held.lookup(row.id), null);
    assert.equal(held.typedValues(row.id), undefined);
  });

  test('held anew, or let go: refused', () => {
    const { held } = holding();
    held.hold(['/v/clip.mov'], 'drop');
    const [{ row }] = held.typed('1.5x').rows;
    held.hold(['/v/other.mov'], 'drop');
    assert.equal(held.lookup(row.id), null);
    const [{ row: again }] = held.typed('1.5x').rows;
    held.release();
    assert.equal(held.lookup(again.id), null);
    assert.deepEqual(held.typed('1.5x').rows, []);
  });

  test('a choice’s row that says the same gives way to it', () => {
    const { held, state } = holding();
    held.hold(['/v/clip.mov'], 'drop');
    const [typed] = held.typed('1.6x').rows;
    assert.equal(typed.row.title, 'Speed Up to 1.5×, the nearest to 1.6×');
    assert.equal(typed.row.choice, '1-5x');
    const choiceRow = state()?.rows.find(
      (row) => row.toolId === 'change-speed' && row.choice === '1-5x',
    );
    assert.equal(typed.replaces, choiceRow?.id);
  });

  test('Video to GIF opens; nothing for several kinds, or text that is no setting', () => {
    const { held } = holding();
    held.hold(['/v/clip.mov'], 'drop');
    assert.equal(held.typed('gif').rows[0].row.does, 'open');
    assert.deepEqual(held.typed('compress').rows, []);
    held.hold(['/v/clip.mov', '/a/song.mp3'], 'drop');
    assert.deepEqual(held.typed('mp3').rows, []);
  });

  test('Video to GIF typed gives way to its own row in Open to Adjust', () => {
    const { held, state } = holding();
    held.hold(['/v/clip.mov'], 'drop');
    const [typed] = held.typed('gif').rows;
    const own = state()?.rows.find(
      (row) => row.toolId === 'video-to-gif' && row.section === 'adjust',
    );
    assert.ok(own);
    assert.equal(typed.yields, own.id);
    // Listed as the panel lists it: once, under Open to Adjust.
    const current = state();
    assert.ok(current);
    const listed = withTyped(
      heldSections(current, 'gif'),
      [typed].map(({ row, yields }) => ({ item: heldItem(row), yields })),
    ).filter(({ items }) => items.length > 0);
    assert.deepEqual(
      listed.map(({ heading, items }) => [heading, items.map(({ id }) => id)]),
      [['Open to Adjust', [own.id]]],
    );
  });

  test('“comp” with a video held lists what compresses, not Extract Audio', () => {
    const { held, state } = holding();
    held.hold(['/v/clip.mov'], 'drop');
    const current = state();
    assert.ok(current);
    // Extract Audio is offered for the video, as MP3 among others.
    assert.ok(
      current.rows.some(
        (row) => row.toolId === 'extract-audio' && row.choice === 'mp3',
      ),
    );
    const found = heldSections(current, 'comp').flatMap(({ items }) =>
      items.map(({ id }) => heldToolOf(id)),
    );
    assert.ok(found.includes('compress-video'));
    assert.ok(!found.includes('extract-audio'));
  });

  test('a typed row that runs at once gives way to nothing', () => {
    const { held } = holding();
    held.hold(['/v/clip.mov'], 'drop');
    const [trim] = held.typed('0:10-0:25').rows;
    assert.equal(trim.row.does, 'run');
    assert.equal(trim.yields, undefined);
    const [speed] = held.typed('1.6x').rows;
    assert.equal(speed.row.does, 'run');
    assert.equal(speed.yields, undefined);
  });

  test('run: with the values main read, never any from the page', async () => {
    const { held } = holding();
    held.hold(['/v/clip.mov'], 'drop');
    const [{ row }] = held.typed('0:10-0:25').rows;
    const started: unknown[] = [];
    const result = await runHeldRow(row.id, 'do', {
      held,
      quickRuns: {
        start: (start: unknown) => {
          started.push(start);
          return 'run-1';
        },
        can: () => false,
        valuesFor: () => null,
      },
      finder: { drop: () => {} },
      store: { recordKind: () => {} },
      launches: new Map(),
      toolsFor: (kinds: FileKind[]) => toolsForKinds(kinds, tools, [], {}, 0),
      openInTool: async () => ({ kind: 'done', hide: true }),
      fileAction: async () => ({ kind: 'done', hide: true }),
      linkAction: async () => ({ kind: 'done', hide: true }),
      privacy: async () => ({ kind: 'done', hide: true }),
      confirm: { ask: () => true },
      sizeOf: async () => 0,
      stat: async () => ({}),
    } as unknown as Parameters<typeof runHeldRow>[2]);
    assert.deepEqual(result, { kind: 'done', hide: false, job: 'run-1' });
    assert.deepEqual((started[0] as { typed: unknown; paths: unknown }).typed, {
      start: 10,
      end: 25,
    });
  });

  test('ids and requests are checked', () => {
    assert.deepEqual(checkTypedRequest({ requestId: 3, text: '1.5x' }), {
      requestId: 3,
      text: '1.5x',
    });
    for (const bad of [
      null,
      [],
      { requestId: 1.5, text: 'x' },
      { requestId: 1, text: 5 },
      { requestId: 1, text: 'x'.repeat(1001) },
    ]) {
      assert.throws(() => checkTypedRequest(bad));
    }
  });
});

describe('where typed rows go', () => {
  const item = (id: string): LauncherItem => ({
    id,
    source: 'held',
    title: id,
    actions: ['do'],
  });

  test('first, in Do Now, which comes first; what they replace goes', () => {
    const sections = [
      { heading: 'Open to Adjust', items: [item('trim')] },
      { heading: 'Do Now', items: [item('speed-1.5'), item('mute')] },
      { heading: 'File', items: [item('reveal')] },
    ];
    assert.deepEqual(
      withTyped(sections, [{ item: item('typed'), replaces: 'speed-1.5' }]).map(
        ({ heading, items }) => [heading, items.map(({ id }) => id)],
      ),
      [
        ['Do Now', ['typed', 'mute']],
        ['Open to Adjust', ['trim']],
        ['File', ['reveal']],
      ],
    );
    assert.deepEqual(withTyped(sections, []), sections);
  });

  test('one that only opens goes while its tool’s own row is listed', () => {
    const sections = [
      { heading: 'Do Now', items: [item('mute')] },
      { heading: 'Open to Adjust', items: [item('gif')] },
    ];
    const typed = [
      { item: item('typed-gif'), yields: 'gif' },
      { item: item('typed-trim') },
    ];
    const ids = (listed: ReturnType<typeof withTyped>) =>
      listed.map(({ heading, items }) => [heading, items.map(({ id }) => id)]);
    assert.deepEqual(ids(withTyped(sections, typed)), [
      ['Do Now', ['typed-trim', 'mute']],
      ['Open to Adjust', ['gif']],
    ]);
    // Its tool's row not listed (what was typed doesn't find it): it stays,
    // so what was typed is still offered.
    assert.deepEqual(
      ids(withTyped([{ heading: 'Do Now', items: [item('mute')] }], typed)),
      [['Do Now', ['typed-gif', 'typed-trim', 'mute']]],
    );
  });

  test('a row typed that runs stays beside its tool’s own row', () => {
    const sections = [
      { heading: 'Do Now', items: [] },
      { heading: 'Open to Adjust', items: [item('trim')] },
    ];
    assert.deepEqual(
      withTyped(sections, [{ item: item('typed-trim') }]).map(
        ({ heading, items }) => [heading, items.map(({ id }) => id)],
      ),
      [
        ['Do Now', ['typed-trim']],
        ['Open to Adjust', ['trim']],
      ],
    );
  });

  test('a typed editor runs with what was typed, never with nothing', () => {
    const trim = launchOf('trim-video');
    assert.equal(
      typedRunsFor('trim-video', trim, { start: 1, end: 2 }, []),
      true,
    );
    assert.equal(
      typedRunsFor('video-to-gif', launchOf('video-to-gif'), {}, []),
      false,
    );
    assert.equal(
      typedRunsFor('merge-videos', launchOf('merge-videos'), {}, []),
      false,
    );
    assert.equal(typedRunsFor('add-password', trim, { start: 1 }, []), false);
  });
});

describe('a setting that needs the length', () => {
  /** A Held whose looking at the file tells what `tell` is given, when
   *  the test says, and timers the test moves. */
  function waiting() {
    let tell: (facts: { facts: unknown[] }) => void = () => {};
    const timers: (() => void)[] = [];
    let next = 0;
    const held = new Held({
      toolsFor: (kinds) => toolsForKinds(kinds, tools, [], {}, 0),
      launchOf,
      push: () => {},
      newId: () => `h${++next}`,
      readTyped: (text, kind, facts, count) =>
        readSettings(text, { kind, facts, count, optionsOf, launchOf }),
      look: (_files, _signal, told) => {
        tell = told as typeof tell;
      },
      setTimer: (fn) => {
        timers.push(fn);
        return fn;
      },
      clearTimer: () => {},
      stat: async () => ({}),
    });
    held.hold(['/v/clip.mov'], 'drop');
    const length = (duration: number) =>
      tell({
        facts: [
          { name: 'clip.mov', ext: 'mov', kind: 'video', count: 1, duration },
        ],
      });
    return { held, length, timeUp: () => timers.forEach((fn) => fn()) };
  }

  test('says it is reading the length; ↵ waits for it, then reads again', async () => {
    const { held, length } = waiting();
    const [{ row }] = held.typed('last 10s').rows;
    assert.equal(row.detail, 'Reading the length…');
    assert.equal(row.does, 'run');
    assert.equal(held.needsLength(row.id), true);
    const read = held.readAgain(row.id, 2000);
    length(42);
    assert.deepEqual(await read, { values: { start: 32, end: 42 } });
  });

  test('longer than the file, once known: said', async () => {
    const { held, length } = waiting();
    const [{ row }] = held.typed('first 60s').rows;
    const read = held.readAgain(row.id, 2000);
    length(42);
    assert.deepEqual(await read, { note: 'The video is only 0:42 long' });
  });

  test('not known within the wait: said, nothing run', async () => {
    const { held, timeUp } = waiting();
    const [{ row }] = held.typed('first 30s').rows;
    const read = held.readAgain(row.id, 2000);
    timeUp();
    assert.deepEqual(await read, {
      note: 'Couldn’t read the length of clip.mov',
    });
  });

  test('held anew while waiting: refused', async () => {
    const { held, timeUp } = waiting();
    const [{ row }] = held.typed('first 30s').rows;
    const read = held.readAgain(row.id, 2000);
    held.hold(['/v/other.mov'], 'drop');
    timeUp();
    await assert.rejects(read, /offered/);
  });
});

test('no path in what the page is told of typed rows', () => {
  const { held } = holding();
  held.hold(['/Users/me/Movies/clip.mov'], 'drop');
  for (const text of ['0:10-0:25', '1.5x', 'mp3', 'first 30s', 'q60']) {
    const told = JSON.stringify(
      held.typed(text).rows.map(({ row }) => heldItem(row)),
    );
    assert.ok(!told.includes('/Users'), text);
  }
});

test('the same text read again keeps its rows’ ids', () => {
  const { held } = holding();
  held.hold(['/v/clip.mov'], 'drop');
  const [first] = held.typed('1.5x').rows;
  const [again] = held.typed('1.5x').rows;
  assert.equal(again.row.id, first.row.id);
  const [other] = held.typed('2x').rows;
  assert.notEqual(other.row.id, first.row.id);
});
