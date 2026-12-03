import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { type Described, lookedKinds } from '../../main/launcher/service/facts';
import { FinderSelection } from '../../main/launcher/service/providers/finder';
import { Held, pathsToHold } from '../../main/launcher/service/held';
import {
  actionTitle,
  checkRunRequest,
  describeActions,
} from '../../shared/launcher/commands';
import type { FileKind } from '../../shared/fileKinds';
import { type ToolInfo, toolsForKinds } from '../../shared/launcher/fileTools';
import {
  STREAM_HEAD,
  checkHoldItems,
  displayName,
  goneNote,
  isPackage,
  isTransportStream,
  kindOf,
  heldFileOf,
  heldNote,
  heldRowId,
  heldSections,
  type HeldState,
  heldToolOf,
  MAX_HELD,
  parseHeldRowId,
  takesHeld,
} from '../../shared/launcher/held';

const tools: ToolInfo[] = [
  { id: 'compress-video', name: 'Compress Video', accepts: ['video'] },
  { id: 'mute-video', name: 'Mute Video', accepts: ['video'] },
  { id: 'trim-video', name: 'Trim Video', accepts: ['video'], oneFile: true },
  { id: 'convert-audio', name: 'Convert Audio', accepts: ['audio'] },
];
const toolsFor = (kinds: FileKind[]) => toolsForKinds(kinds, tools, [], {}, 0);

/** A Held, everything it told the page, and ids that count up. */
function make() {
  const pushed: (HeldState | null)[] = [];
  let next = 0;
  const held = new Held({
    toolsFor,
    push: (state) => pushed.push(state),
    newId: () => `h${++next}`,
  });
  return { held, pushed };
}

const ids = (state: HeldState | null) => state?.rows.map(({ id }) => id);

/** Every string in a state but its picture, which is a data: URL. */
function strings(state: HeldState | null): string[] {
  if (!state) return [];
  const { thumbnail: _picture, ...rest } = state;
  const found: string[] = [];
  const walk = (value: unknown) => {
    if (typeof value === 'string') found.push(value);
    else if (value && typeof value === 'object') {
      for (const one of Object.values(value)) walk(one);
    }
  };
  walk(rest);
  return found;
}

describe('Held', () => {
  test('holds files: their name, kind, rows, and never a path', () => {
    const { held, pushed } = make();
    held.hold(['/Users/me/Movies/demo.mov'], 'finder');
    const state = held.state();
    assert.deepEqual(pushed, [state]);
    assert.equal(state?.label, 'demo.mov');
    assert.equal(state?.kind, 'video');
    assert.equal(state?.count, 1);
    assert.equal(state?.origin, 'finder');
    // In the order set for videos; without a launch.ts, each opens.
    assert.deepEqual(ids(state), [
      'held:h1:compress-video',
      'held:h1:trim-video',
      'held:h1:mute-video',
      'held:h1:file-open',
      'held:h1:file-reveal',
      'held:h1:file-quick-look',
      'held:h1:file-copy-file',
      'held:h1:file-copy-path',
    ]);
    assert.deepEqual(
      state?.rows.map(({ title, section, does }) => [title, section, does]),
      [
        ['Compress Video', 'adjust', 'open'],
        ['Trim Video', 'adjust', 'open'],
        ['Mute Video', 'adjust', 'open'],
        ['Open', 'file', 'run'],
        ['Reveal in Finder', 'file', 'run'],
        ['Quick Look', 'file', 'run'],
        ['Copy File', 'file', 'run'],
        ['Copy Path', 'file', 'run'],
      ],
    );
    for (const text of strings(state)) assert.ok(!text.includes('/'), text);
    assert.deepEqual(held.paths(), ['/Users/me/Movies/demo.mov']);
  });

  test('several: a count, the tools that take them all, no Open', () => {
    const { held } = make();
    held.hold(['/a/one.mov', '/a/two.mp4'], 'finder');
    const state = held.state();
    assert.equal(state?.label, '2 videos');
    assert.deepEqual(
      state?.rows.map(({ title }) => title),
      [
        'Compress Video',
        'Mute Video',
        'Reveal in Finder',
        'Quick Look',
        'Copy Files',
        'Copy Paths',
      ],
    );
  });

  test('nothing takes them: held anyway, with a note and the file rows', () => {
    const { held } = make();
    held.hold(['/a/photo.png'], 'finder');
    assert.equal(held.state()?.note, 'Image tools aren’t ready yet.');
    assert.deepEqual(
      held.state()?.rows.map(({ file }) => file),
      ['open', 'reveal', 'quick-look', 'copy-file', 'copy-path'],
    );
    held.hold(['/a/notes.xyz'], 'search');
    assert.equal(held.state()?.note, 'Nothing here opens this kind of file.');
    held.hold(['/a/a.mov', '/a/b.mp3'], 'search');
    assert.equal(
      held.state()?.note,
      'Nothing here takes all of these together.',
    );
  });

  test('add: the same file twice is held once', () => {
    const { held, pushed } = make();
    assert.throws(() => held.add(['/a/one.mov']), /Nothing is held/);
    held.hold(['/a/one.mov', '/a/one.mov', '/a/./one.mov'], 'search');
    assert.equal(held.state()?.count, 1);
    held.add(['/a/one.mov']);
    // Nothing new: nothing changes, and the rows keep their ids.
    assert.equal(pushed.length, 1);
    held.add(['/a/two.mov']);
    assert.deepEqual(held.paths(), ['/a/one.mov', '/a/two.mov']);
    assert.equal(held.state()?.id, 'h2');
  });

  test('more than 1,000 are refused, and what was held stays', () => {
    const { held } = make();
    held.hold(['/a/one.mov'], 'search');
    const many = Array.from({ length: MAX_HELD + 1 }, (_, i) => `/a/${i}.mov`);
    assert.throws(() => held.hold(many, 'finder'), /at most 1,000/);
    assert.throws(
      () => held.add(many.slice(0, MAX_HELD)),
      /at most 1,000 files/,
    );
    assert.deepEqual(held.paths(), ['/a/one.mov']);
    held.hold(many.slice(0, MAX_HELD), 'finder');
    assert.equal(held.state()?.count, MAX_HELD);
  });

  test('only absolute paths are taken', () => {
    const { held } = make();
    for (const bad of ['a.mov', '', '/a\0.mov', 5]) {
      assert.throws(() => held.hold([bad as string], 'search'), /Not a file/);
    }
    assert.equal(held.state(), null);
  });

  test('dropLast takes off the last added, then lets go', () => {
    const { held, pushed } = make();
    held.hold(['/a/one.mov'], 'search');
    held.add(['/a/two.mov']);
    held.dropLast();
    assert.deepEqual(held.paths(), ['/a/one.mov']);
    held.dropLast();
    assert.deepEqual([held.paths(), held.state()], [[], null]);
    assert.equal(pushed.at(-1), null);
  });

  test('⌫ takes off Finder’s selection at once, as it always did', () => {
    const { held } = make();
    held.hold(['/a/one.mov', '/a/two.mov', '/a/three.mov'], 'finder');
    held.add(['/b/four.mov', '/b/five.mov']);
    // What was added with + goes first, together.
    held.dropLast();
    assert.equal(held.state()?.count, 3);
    held.dropLast();
    assert.equal(held.state(), null);
  });

  test('release lets go, once', () => {
    const { held, pushed } = make();
    held.hold(['/a/one.mov'], 'search');
    held.release();
    held.release();
    assert.deepEqual(pushed.slice(1), [null]);
    assert.equal(held.lookup('held:h1:compress-video'), null);
  });

  test('a row of an earlier hold is refused', () => {
    const { held } = make();
    held.hold(['/a/one.mov'], 'search');
    const old = 'held:h1:mute-video';
    assert.equal(held.lookup(old)?.toolId, 'mute-video');
    held.hold(['/a/one.mov'], 'search');
    assert.equal(held.lookup(old), null);
    assert.equal(held.lookup('held:h2:mute-video')?.toolId, 'mute-video');
    for (const forged of [
      'held:h2:convert-audio',
      'held:h2:file-open/../x',
      'held:h3:mute-video',
      5,
      null,
    ]) {
      assert.equal(held.lookup(forged), null);
    }
  });

  test('what is learnt follows, unless the hold has changed', () => {
    const tells: ((found: Described) => void)[] = [];
    const signals: AbortSignal[] = [];
    const pushed: (HeldState | null)[] = [];
    let next = 0;
    const held = new Held({
      toolsFor,
      push: (state) => pushed.push(state),
      newId: () => `h${++next}`,
      look: (_files, signal, tell) => {
        signals.push(signal);
        tells.push(tell);
      },
    });
    held.hold(['/a/one.mov'], 'finder');
    held.hold(['/a/two.mov'], 'finder');
    // Holding anew stops looking at what was held.
    assert.deepEqual(
      signals.map(({ aborted }) => aborted),
      [true, false],
    );
    tells[0]({ details: 'old' });
    tells[1]({ details: '0:05 · 1.0 MB' });
    tells[1]({ thumbnail: 'data:image/jpeg;base64,x' });
    assert.equal(pushed.length, 4);
    assert.equal(pushed[3]?.details, '0:05 · 1.0 MB');
    assert.equal(pushed[3]?.thumbnail, 'data:image/jpeg;base64,x');
    // What follows never changes the rows.
    assert.deepEqual(ids(pushed[3]), ids(pushed[1]));
    // Letting go stops it.
    held.release();
    assert.equal(signals[1].aborted, true);
  });

  test('what is learnt dims rows in place, and the name leaves some out', () => {
    let tell: ((found: Described) => void) | undefined;
    const pushed: (HeldState | null)[] = [];
    const held = new Held({
      toolsFor,
      push: (state) => pushed.push(state),
      newId: () => 'h1',
      launchOf: (id) =>
        id === 'convert-audio'
          ? {
              kind: 'choice',
              action: 'Convert',
              words: { doing: 'Converting', done: 'Converted' },
              choices: ['MP3', 'WAV', 'FLAC'].map((format) => ({
                id: format.toLowerCase(),
                title: `Convert to ${format}`,
                values: { format },
                pointless: (facts) =>
                  facts.ext === format.toLowerCase()
                    ? `Already ${format}`
                    : null,
                refuses: (facts) =>
                  format === 'FLAC' && facts.duration === 0
                    ? 'It is empty'
                    : null,
              })),
            }
          : undefined,
      look: (_files, _signal, told) => {
        tell = told;
      },
    });
    held.hold(['/a/song.mp3'], 'drop');
    const first = held.state();
    assert.deepEqual(
      first?.rows.filter(({ toolId }) => toolId).map(({ title }) => title),
      ['Convert to WAV', 'Convert to FLAC', 'Convert Audio…'],
    );
    tell?.({
      facts: [
        { name: 'song.mp3', ext: 'mp3', kind: 'audio', count: 1, duration: 0 },
      ],
    });
    const later = held.state();
    assert.deepEqual(ids(later), ids(first));
    assert.deepEqual(
      later?.rows.map(({ blocked }) => blocked?.reason ?? null),
      [null, 'It is empty', null, null, null, null, null, null],
    );
    assert.equal(pushed.at(-1), later);
    // A dimmed row is still one main handed out, to say why on ↵.
    assert.equal(
      held.lookup(later?.rows[1].id)?.blocked?.reason,
      'It is empty',
    );
  });

  test('a link: its site, and nothing to do with it yet', () => {
    const { held } = make();
    held.holdLink('https://www.example.com/a/b?c=d');
    assert.equal(held.state()?.what, 'link');
    assert.equal(held.state()?.label, 'example.com');
    assert.deepEqual(held.paths(), []);
    for (const text of strings(held.state())) assert.ok(!text.includes('/'));
    assert.throws(() => held.holdLink('file:///etc/passwd'), /Not a web link/);
  });

  test('odd names are shown safely', () => {
    const { held } = make();
    const name = `a\nb‮gpj.mov`;
    held.hold([`/a/${name}`], 'search');
    assert.equal(held.state()?.label, 'a bgpj.mov');
    assert.deepEqual(held.paths(), [`/a/${name}`]);
    assert.equal(displayName('"50%" ‏x.mov'), '"50%" x.mov');
    const long = displayName(`${'é'.repeat(200)}.mov`);
    assert.ok(Array.from(long).length <= 120);
    assert.ok(long.endsWith('é.mov'));
    assert.equal(displayName('\n'), '?');
  });
});

test('heldNote', () => {
  assert.equal(heldNote(['pdf']), 'PDF tools aren’t ready yet.');
  assert.equal(heldNote(['file']), 'Nothing here opens this kind of file.');
});

test('row ids name their hold and their row', () => {
  const id = heldRowId('Ab_9-', 'mute-video');
  assert.deepEqual(parseHeldRowId(id), { holdId: 'Ab_9-', key: 'mute-video' });
  assert.equal(heldToolOf(id), 'mute-video');
  assert.equal(heldFileOf(id), null);
  const file = heldRowId('Ab_9-', 'file-quick-look');
  assert.equal(heldFileOf(file), 'quick-look');
  assert.equal(heldToolOf(file), null);
  for (const bad of ['held:a/b:mute-video', 'held::x', 'held:a:B', 'x:a:b']) {
    assert.equal(parseHeldRowId(bad), null, bad);
  }
});

describe('running a held row', () => {
  const toolIds = new Set(['mute-video', 'trim-video']);
  const row = heldRowId('h1', 'mute-video');
  const reveal = heldRowId('h1', 'file-reveal');
  const known = new Set([row, reveal]);
  const ask = (request: object) =>
    checkRunRequest({ query: '', ...request }, toolIds, known);

  test('only one main handed out', () => {
    assert.deepEqual(ask({ itemId: row, action: 'do' }), {
      kind: 'held',
      itemId: row,
      action: 'do',
      query: '',
    });
    assert.ok(ask({ itemId: row, action: 'adjust' }));
    assert.equal(
      ask({ itemId: heldRowId('h0', 'mute-video'), action: 'do' }),
      null,
    );
    assert.equal(ask({ itemId: row, action: 'open' }), null);
    assert.equal(ask({ itemId: row, action: 'trash' }), null);
  });

  test('a row runs itself: no quick conversion is asked of it', () => {
    for (const toolId of ['mute-video', 'trim-video', undefined]) {
      assert.equal(ask({ itemId: row, action: 'quick-run', toolId }), null);
    }
    assert.equal(ask({ itemId: reveal, action: 'quick-run' }), null);
  });

  test('a File row is only done', () => {
    assert.ok(ask({ itemId: reveal, action: 'do' }));
    assert.equal(ask({ itemId: reveal, action: 'adjust' }), null);
  });

  test('⌘K: the row, and opening it to adjust', () => {
    assert.deepEqual(
      describeActions({ kind: 'held', itemId: row }).map(
        ({ id, title, shortcut }) => [id, title, shortcut],
      ),
      [
        ['do', 'Open in Tool', '↵'],
        ['adjust', 'Adjust', '⌘↵'],
        // Main names it for where it saves, for a row that runs.
        ['save-elsewhere', 'Run and Save Elsewhere', undefined],
        // A hotkey for its action, with its choice, for a row that runs.
        ['set-hotkey', 'Set Hotkey…', undefined],
        // Main offers Pin or Unpin, as it is (see Pins); no keys of their
        // own in the list.
        ['pin', 'Pin', undefined],
        ['unpin', 'Unpin', undefined],
        ['hide-item', 'Hide from Launcher', undefined],
      ],
    );
    assert.deepEqual(
      describeActions({ kind: 'held', itemId: reveal }).map(
        ({ title }) => title,
      ),
      ['Reveal in Finder'],
    );
    assert.equal(actionTitle('do', 'held', reveal), 'Reveal in Finder');
  });
});

describe('the page', () => {
  const state = (origin: HeldState['origin'], id = 'h1'): HeldState => ({
    id,
    what: 'files',
    origin,
    label: 'demo.mov',
    kind: 'video',
    count: 1,
    rows: [],
  });

  test('Finder’s selection never replaces a search being typed', () => {
    const finder = state('finder');
    const quiet = { typing: false, detached: false };
    assert.ok(takesHeld(null, finder, quiet));
    assert.ok(!takesHeld(null, finder, { typing: true, detached: false }));
    // Taken off this show: it doesn't come back.
    assert.ok(!takesHeld(null, finder, { typing: false, detached: true }));
    // Its picture, which follows, is taken.
    assert.ok(
      takesHeld(finder, state('finder'), { typing: true, detached: false }),
    );
    // But never in place of a file held from a search.
    assert.ok(
      !takesHeld(state('search'), finder, { typing: false, detached: false }),
    );
    // Letting go always is; a file held from a search always is.
    assert.ok(takesHeld(finder, null, { typing: true, detached: true }));
    assert.ok(
      takesHeld(null, state('search'), { typing: true, detached: true }),
    );
  });

  test('rows in their sections, filtered by what is typed', () => {
    const { held } = make();
    held.hold(['/a/one.mov'], 'finder');
    const all = heldSections(held.state()!, '');
    assert.deepEqual(
      all.map(({ heading, items }) => [heading, items.length]),
      [
        ['Do Now', 0],
        ['Open to Adjust', 3],
        ['File', 5],
      ],
    );
    assert.deepEqual(all[1].items[0].actions, ['do']);
    const typed = heldSections(held.state()!, 'mute');
    assert.deepEqual(
      typed.flatMap(({ items }) => items.map(({ title }) => title)),
      ['Mute Video'],
    );
    // Found by the words a tool is found by with nothing held, too.
    const words = (id: string) =>
      id === 'mute-video' ? { keywords: ['silence'] } : undefined;
    const spoken = (query: string, known?: typeof words) =>
      heldSections(held.state()!, query, known).flatMap(({ items }) =>
        items.map(({ title }) => title),
      );
    assert.deepEqual(spoken('silence'), []);
    assert.deepEqual(spoken('silence', words), ['Mute Video']);
  });
});

describe('a page that loads late', () => {
  test('is told again what is held, if anything', () => {
    const pushed: (HeldState | null)[] = [];
    const held = new Held({
      toolsFor,
      push: (state) => pushed.push(state),
      newId: () => 'h1',
      setTimer: () => 1,
      clearTimer: () => {},
    });
    held.retell();
    assert.deepEqual(pushed, []);
    held.hold(['/a/one.mov'], 'dock');
    held.retell();
    assert.equal(pushed.length, 2);
    assert.equal(pushed[1], pushed[0]);
    // Not while it is only kept, with the panel hidden.
    held.suspend();
    held.retell();
    assert.equal(pushed.length, 2);
  });
});

describe('kept for a minute after the panel hides', () => {
  /** A Held on a fake clock: `tick(ms)` moves it on. */
  function onClock() {
    let now = 0;
    const timers = new Map<number, { at: number; fn: () => void }>();
    let next = 0;
    let ids = 0;
    const pushed: (HeldState | null)[] = [];
    const held = new Held({
      toolsFor,
      push: (state) => pushed.push(state),
      newId: () => `k${++ids}`,
      setTimer: (fn, ms) => {
        timers.set(++next, { at: now + ms, fn });
        return next;
      },
      clearTimer: (timer) => void timers.delete(timer as number),
    });
    const tick = (ms: number) => {
      now += ms;
      for (const [id, timer] of timers) {
        if (timer.at > now) continue;
        timers.delete(id);
        timer.fn();
      }
    };
    return { held, pushed, tick, timers };
  }

  test('back within 59 s, with new row ids', () => {
    const { held, pushed, tick } = onClock();
    held.hold(['/a/one.mov'], 'search');
    const before = held.state()!.rows[0].id;
    held.suspend();
    // Nothing handed out can be run while it is hidden.
    assert.equal(held.lookup(before), null);
    tick(59_000);
    held.resume();
    const after = held.state()!;
    assert.deepEqual(held.paths(), ['/a/one.mov']);
    assert.notEqual(after.rows[0].id, before);
    assert.equal(held.lookup(before), null);
    assert.ok(held.lookup(after.rows[0].id));
    assert.equal(pushed.at(-1), after);
  });

  test('gone after 61 s: nothing comes back', () => {
    const { held, pushed, tick, timers } = onClock();
    held.hold(['/a/one.mov'], 'drop');
    held.suspend();
    tick(61_000);
    assert.equal(held.state(), null);
    assert.deepEqual(held.paths(), []);
    const told = pushed.length;
    held.resume();
    assert.equal(pushed.length, told);
    assert.equal(timers.size, 0);
  });

  test('not after a row was used, even as the panel hides for it', () => {
    const { held, tick } = onClock();
    held.hold(['/a/one.mov'], 'search');
    held.used();
    held.suspend();
    assert.equal(held.state(), null);
    // Opening a tool hides the panel before it is known to have worked.
    held.hold(['/a/one.mov'], 'search');
    held.suspend();
    held.used();
    tick(1);
    held.resume();
    assert.equal(held.state(), null);
  });

  test('what was kept wins over a new Finder selection', () => {
    const { held } = onClock();
    held.hold(['/a/one.mov'], 'paste');
    held.suspend();
    held.resume();
    assert.equal(held.asksFinder(), false);
    held.release();
    assert.equal(held.asksFinder(), true);
  });

  test('Finder’s selection isn’t kept: it is asked again', () => {
    const { held, timers } = onClock();
    held.hold(['/a/one.mov'], 'finder');
    held.suspend();
    assert.equal(held.state(), null);
    assert.equal(timers.size, 0);
  });

  test('letting go, or holding anew, ends the wait', () => {
    const { held, timers } = onClock();
    held.hold(['/a/one.mov'], 'search');
    held.suspend();
    held.release();
    assert.equal(timers.size, 0);
    held.hold(['/a/one.mov'], 'search');
    held.suspend();
    held.hold(['/a/two.mov'], 'paste');
    assert.equal(timers.size, 0);
    assert.deepEqual(held.paths(), ['/a/two.mov']);
  });
});

describe('⇥ holds a file or a result', () => {
  const files = new Map([
    ['file:/a/demo.mov', { path: '/a/demo.mov', folder: false }],
    ['output:/b/made.mp3', { path: '/b/made.mp3', folder: false }],
    ['file:/a/Movies', { path: '/a/Movies', folder: true }],
  ]);
  const lookup = (id: string) => files.get(id);

  test('rows main listed, by id', () => {
    assert.deepEqual(
      pathsToHold(['file:/a/demo.mov', 'output:/b/made.mp3'], lookup),
      ['/a/demo.mov', '/b/made.mp3'],
    );
  });

  test('an unknown id, or one of another kind, is refused', () => {
    for (const id of [
      'file:/etc/passwd',
      'app:/Applications/X.app',
      'held:h1:x',
    ]) {
      assert.throws(() => pathsToHold([id], lookup), /can’t be held/, id);
    }
  });

  test('a folder isn’t held yet', () => {
    assert.throws(() => pathsToHold(['file:/a/Movies'], lookup), /Folders/);
  });

  test('a held result opens in a tool', () => {
    const { held } = make();
    held.hold(pathsToHold(['output:/b/made.mp3'], lookup), 'search');
    assert.equal(held.state()?.origin, 'search');
    assert.deepEqual(
      held
        .state()
        ?.rows.filter(({ toolId }) => toolId)
        .map(({ toolId }) => toolId),
      ['convert-audio'],
    );
  });

  test('the request is checked', () => {
    assert.deepEqual(checkHoldItems({ ids: ['a', 'a', 'b'] }), {
      ids: ['a', 'b'],
      add: false,
    });
    assert.equal(checkHoldItems({ ids: ['a'], add: true }).add, true);
    for (const bad of [
      null,
      [],
      { ids: [] },
      { ids: 'a' },
      { ids: [5] },
      { ids: ['a'], add: 'yes' },
      { ids: ['x'.repeat(2000)] },
      { ids: Array.from({ length: MAX_HELD + 1 }, (_, i) => `${i}`) },
    ]) {
      assert.throws(() => checkHoldItems(bad), /Not a request/);
    }
  });
});

describe('files that moved, or aren’t what they seem', () => {
  /** A Held whose files are as `disk` says: there, gone or refused. */
  function onDisk(disk: Record<string, 'there' | 'gone' | 'refused'>) {
    let next = 0;
    const held = new Held({
      toolsFor,
      push: () => {},
      newId: () => `d${++next}`,
      stat: async (file) => {
        const state = disk[file] ?? 'gone';
        if (state === 'there') return {};
        throw Object.assign(new Error(state), {
          code: state === 'refused' ? 'EPERM' : 'ENOENT',
        });
      },
    });
    return held;
  }

  test('all there: nothing to say, nothing changes', async () => {
    const held = onDisk({ '/a/one.mov': 'there' });
    held.hold(['/a/one.mov'], 'search');
    const before = held.state();
    assert.equal(await held.recheck(), null);
    assert.equal(held.state(), before);
  });

  test('those gone are named and let go; the rest stay, with new rows', async () => {
    const held = onDisk({ '/a/one.mov': 'there' });
    held.hold(['/a/one.mov', '/a/demo.mov'], 'search');
    const old = held.state()!.rows[0].id;
    assert.equal(await held.recheck(), 'Couldn’t find demo.mov');
    assert.deepEqual(held.paths(), ['/a/one.mov']);
    // What was offered before can't be run: it waits for ↵ again.
    assert.equal(held.lookup(old), null);
  });

  test('all gone: let go', async () => {
    const held = onDisk({});
    held.hold(['/a/a.mov', '/a/b.mov', '/a/c.mov'], 'search');
    assert.equal(await held.recheck(), 'Couldn’t find a.mov, b.mov and 1 more');
    assert.equal(held.state(), null);
  });

  test('macOS refuses: one line, and a row to where that is changed', async () => {
    const held = onDisk({ '/Users/me/Desktop/a.mov': 'refused' });
    held.hold(['/Users/me/Desktop/a.mov'], 'finder');
    assert.equal(
      await held.recheck(),
      'macOS won’t let Offlane read this folder.',
    );
    const state = held.state()!;
    assert.equal(state.note, 'macOS won’t let Offlane read this folder.');
    const privacy = state.rows.find(({ file }) => file === 'privacy');
    assert.equal(privacy?.title, 'Open Privacy Settings');
    assert.equal(heldFileOf(privacy!.id), 'privacy');
    // Asked again, still refused: still said, and nothing runs.
    assert.equal(
      await held.recheck(),
      'macOS won’t let Offlane read this folder.',
    );
  });

  test('a package is one file, with only the file actions', () => {
    const { held } = make();
    held.hold(['/Users/me/Pictures/Photos Library.photoslibrary'], 'search');
    const state = held.state()!;
    assert.equal(state.count, 1);
    assert.deepEqual(
      state.rows.map(({ file }) => file),
      ['open', 'reveal', 'quick-look', 'copy-file', 'copy-path'],
    );
    assert.ok(isPackage('/Applications/Mail.app/'));
    assert.ok(!isPackage('/a/report.pdf'));
    assert.ok(!isPackage('/a/app'));
  });

  test('a .ts is a video only if it is one inside', async () => {
    assert.equal(kindOf('clip.ts'), 'file');
    assert.equal(kindOf('index.TS'), 'file');
    assert.equal(kindOf('clip.ts', true), 'video');
    assert.equal(kindOf('clip.mov'), 'video');
    const stream = (start: number, size: number) => {
      const head = new Uint8Array(STREAM_HEAD);
      for (let at = start; at < head.length; at += size) head[at] = 0x47;
      return head;
    };
    assert.ok(isTransportStream(stream(0, 188)));
    assert.ok(isTransportStream(stream(4, 192)));
    // "G" alone, as text may begin, or too short a file.
    assert.ok(!isTransportStream(new TextEncoder().encode('Go home')));
    assert.ok(!isTransportStream(new Uint8Array()));
    const read: string[] = [];
    assert.deepEqual(
      await lookedKinds(
        ['/a/clip.ts', '/a/index.ts', '/a/b.mov', '/a/gone.ts'],
        async (file) => {
          read.push(file);
          if (file === '/a/gone.ts') throw new Error('ENOENT');
          return file === '/a/clip.ts'
            ? stream(0, 188)
            : new TextEncoder().encode('export const a = 1;');
        },
      ),
      ['video', 'file', 'video', 'file'],
    );
    assert.deepEqual(read, ['/a/clip.ts', '/a/index.ts', '/a/gone.ts']);
    const { held } = make();
    held.hold(['/a/index.ts'], 'finder', { kinds: ['file'] });
    assert.equal(held.state()?.note, 'Nothing here opens this kind of file.');
  });

  test('Finder’s selection is held with what is inside', async () => {
    const found: [string[], FileKind[] | undefined][] = [];
    const finder = new FinderSelection(
      () => true,
      (paths, kinds) => found.push([paths, kinds]),
      () => {},
      async () => ['/a/index.ts'],
      async () => ['file'],
    );
    await finder.look();
    assert.deepEqual(found, [[['/a/index.ts'], ['file']]]);
    // Hidden while they were looked inside: dropped.
    const late = new FinderSelection(
      () => true,
      (paths) => found.push([paths, undefined]),
      () => {},
      async () => ['/a/index.ts'],
      async () => {
        late.clear();
        return ['file'];
      },
    );
    await late.look();
    assert.equal(found.length, 1);
  });

  test('goneNote', () => {
    assert.equal(goneNote(['a.mov', 'b.mov']), 'Couldn’t find a.mov or b.mov');
    assert.equal(goneNote(['a\nb.mov']), 'Couldn’t find a b.mov');
  });
});
