import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { EventEmitter } from 'node:events';

import type { QuickChains } from '../../src/launcher/features/quickrun';
import { Held } from '../../src/launcher/held';
import type { FileKind } from '../../shared/fileKinds';
import { type ToolInfo, toolsForKinds } from '../../shared/launcher/fileTools';
import {
  heldAgainOf,
  heldToolOf,
  type HeldState,
  repeatHint,
  repeatRow,
} from '../../shared/launcher/held';
import type { Launch } from '../../shared/launcher/launch';
import type { RecipeRunView } from '../../shared/recipes/run';
import type { Recipe } from '../../shared/recipes/types';
import { runs } from './quickRunsFake';

const compress: Launch = {
  kind: 'instant',
  action: 'Compress',
  words: { doing: 'Compressing', done: 'Compressed' },
};
const convert: Launch = {
  kind: 'choice',
  action: 'Convert',
  words: { doing: 'Converting', done: 'Converted' },
  choices: [{ id: 'mp3', title: 'Convert to MP3', values: {} }],
};
const mute: Launch = {
  kind: 'instant',
  action: 'Mute Video',
  words: { doing: 'Muting', done: 'Muted' },
};
const launches = new Map([
  ['compress-video', compress],
  ['mute-video', mute],
  ['convert-audio', convert],
]);

const tools: ToolInfo[] = [
  { id: 'compress-video', name: 'Compress Video', accepts: ['video'] },
  { id: 'mute-video', name: 'Mute Video', accepts: ['video'] },
  { id: 'convert-audio', name: 'Convert Audio', accepts: ['audio'] },
];

describe('⌘R: what was done last, per kind', () => {
  function holding(last: Partial<Record<FileKind, string>>) {
    let state: HeldState | null = null;
    const held = new Held({
      toolsFor: (kinds) => toolsForKinds(kinds, tools, [], {}, 0),
      launchOf: (id) => launches.get(id),
      lastFor: (kind) => last[kind],
      detailOf: (id) => (id === 'compress-video' ? 'quality 60' : undefined),
      push: (now) => (state = now),
    });
    return { held, state: () => state };
  }

  test('a video: Compress; an audio file: Convert to MP3', () => {
    const { held, state } = holding({
      video: 'compress-video',
      audio: 'convert-audio:mp3',
    });
    held.hold(['/a.mov'], 'drop');
    const video = repeatRow(state());
    assert.equal(heldToolOf(video?.id ?? ''), 'compress-video');
    assert.equal(repeatHint(video!), 'Repeat: Compress Video, quality 60');
    held.hold(['/b.wav'], 'drop');
    const audio = repeatRow(state());
    assert.equal(audio?.title, 'Convert to MP3');
    assert.equal(repeatHint(audio!), 'Repeat: Convert to MP3');
  });

  test('nothing done to this kind yet, or of several kinds: nothing', () => {
    const { held, state } = holding({ video: 'compress-video' });
    held.hold(['/b.wav'], 'drop');
    assert.equal(repeatRow(state()), null);
    held.hold(['/a.mov', '/b.wav'], 'drop');
    assert.equal(repeatRow(state()), null);
    assert.equal(repeatRow(null), null);
  });
});

/** A recipe runner that starts nothing: what it was asked, and runs that
 *  move on when a test says. */
function fakeChains() {
  const events = new EventEmitter();
  const started: { recipe: Recipe; paths: readonly string[] }[] = [];
  const cancelled: string[] = [];
  const chains: QuickChains = {
    start: (recipe, { paths }) => {
      started.push({ recipe, paths });
      return `run${started.length}`;
    },
    cancel: (id) => cancelled.push(id),
    on: (event, listener) => events.on(event, listener),
  };
  const move = (id: string, change: Partial<RecipeRunView>) =>
    events.emit('run-updated', {
      id,
      name: 'Mute Video, then Compress',
      state: 'running',
      progress: 0,
      step: 1,
      steps: 2,
      files: 1,
      results: [],
      failed: [],
      // oxlint-disable-next-line unicorn/no-thenable
      then: [],
      startedAt: 0,
      ...change,
    });
  return { chains, started, cancelled, move };
}

describe('do the same again', () => {
  const setup = () => {
    const fake = fakeChains();
    const quick = runs({
      launchOf: (id) => launches.get(id),
      chains: fake.chains,
    });
    return { ...quick, queueStarted: quick.started, ...fake };
  };

  /** Mute, then Compress what that made: the two to offer again. */
  const twoInARow = ({ quick, end }: ReturnType<typeof setup>) => {
    quick.start({ toolId: 'mute-video', paths: ['/v/a.mov'] });
    end('0', { status: 'done' });
    quick.start({ toolId: 'compress-video', paths: ['/out/a-muted.mov'] });
    end('1', { status: 'done' });
  };

  test('two runs in a row, the second on what the first made: offered once, for other files of that kind', () => {
    const { quick, end } = setup();
    quick.start({ toolId: 'mute-video', paths: ['/v/a.mov'] });
    assert.equal(quick.againFor('video', ['/v/b.mov']), null);
    end('0', { status: 'done' });
    quick.start({ toolId: 'compress-video', paths: ['/out/a-muted.mov'] });
    const offered = 'Do the same again: Mute Video, then Compress';
    assert.equal(quick.againFor('video', ['/v/b.mov']), offered);
    // Not for the files those two were run on, nor another kind.
    assert.equal(quick.againFor('video', ['/v/a.mov']), null);
    assert.equal(quick.againFor('video', ['/out/a-muted.mov']), null);
    assert.equal(quick.againFor('audio', ['/v/b.wav']), null);
  });

  test('not offered where nothing runs steps one after the other', () => {
    const { quick, end } = runs({ launchOf: (id) => launches.get(id) });
    quick.start({ toolId: 'mute-video', paths: ['/v/a.mov'] });
    end('0', { status: 'done' });
    quick.start({ toolId: 'compress-video', paths: ['/out/a-muted.mov'] });
    assert.equal(quick.againFor('video', ['/v/b.mov']), null);
  });

  test('runs on unrelated files don’t make an offer', () => {
    const { quick, end } = setup();
    quick.start({ toolId: 'mute-video', paths: ['/v/a.mov'] });
    end('0', { status: 'done' });
    quick.start({ toolId: 'compress-video', paths: ['/v/c.mov'] });
    assert.equal(quick.againFor('video', ['/v/b.mov']), null);
  });

  test('done again as one run of two steps, as a recipe is run', () => {
    const fake = setup();
    twoInARow(fake);
    const count = fake.queueStarted.length;
    fake.quick.startAgain({ paths: ['/v/b.mov', '/v/c.mov'] }, 'video');
    // No tool is started by itself: the runner starts both.
    assert.equal(fake.queueStarted.length, count);
    assert.deepEqual(fake.started, [
      {
        recipe: {
          v: 1,
          id: '',
          name: 'Mute Video, then Compress',
          accepts: ['video'],
          // Only what differs from each tool's defaults is held.
          steps: [
            { toolId: 'mute-video', values: {} },
            { toolId: 'compress-video', values: {} },
          ],
          end: { save: 'settings' },
        },
        paths: ['/v/b.mov', '/v/c.mov'],
      },
    ]);
  });

  test('its card follows the run, to its end', () => {
    const fake = setup();
    twoInARow(fake);
    const id = fake.quick.startAgain({ paths: ['/v/b.mov'] }, 'video');
    fake.move('run1', { progress: 40 });
    assert.equal(fake.quick.job(id)?.state, 'running');
    assert.equal(fake.quick.job(id)?.progress, 40);
    assert.equal(fake.quick.running(id), true);
    fake.move('run1', {
      state: 'done',
      progress: 100,
      results: ['/out/b-muted-small.mov'],
    });
    const ended = fake.quick.job(id);
    assert.equal(ended?.state, 'done');
    assert.equal(ended?.made, 1);
    assert.equal(fake.quick.running(id), false);
  });

  test('every file failed: its card says so', () => {
    const fake = setup();
    twoInARow(fake);
    const id = fake.quick.startAgain({ paths: ['/v/b.mov'] }, 'video');
    fake.move('run1', {
      state: 'failed',
      failed: [{ file: 'b.mov', step: 1, error: 'Broken.' }],
    });
    const ended = fake.quick.job(id);
    assert.equal(ended?.state, 'failed');
    assert.equal(ended?.title, 'Mute Video, then Compress failed');
    assert.match(ended?.detail ?? '', /Broken\./);
  });

  test('not offered: refused; and gone when the launcher is reset', () => {
    const { quick, end } = setup();
    assert.throws(() => quick.startAgain({ paths: ['/v/b.mov'] }, 'video'));
    quick.start({ toolId: 'mute-video', paths: ['/v/a.mov'] });
    end('0', { status: 'done' });
    quick.start({ toolId: 'compress-video', paths: ['/out/a-muted.mov'] });
    quick.forget();
    assert.equal(quick.againFor('video', ['/v/b.mov']), null);
  });

  test('held files of that kind offer it first, as a row that is only done', () => {
    let state: HeldState | null = null;
    const held = new Held({
      toolsFor: (kinds) => toolsForKinds(kinds, tools, [], {}, 0),
      launchOf: (id) => launches.get(id),
      againFor: (kind) =>
        kind === 'video' ? 'Do the same again: A, then B' : null,
      push: (now) => (state = now),
    });
    held.hold(['/v/b.mov'], 'drop');
    const [first] = (state as HeldState | null)?.rows ?? [];
    assert.equal(first.title, 'Do the same again: A, then B');
    assert.equal(heldAgainOf(first.id), true);
    assert.equal(heldToolOf(first.id), null);
    held.hold(['/b.wav'], 'drop');
    assert.ok(!(state as HeldState | null)?.rows.some(({ again }) => again));
  });
});

test('cancelled part way: the run is cancelled, and its card goes', () => {
  const fake = fakeChains();
  const { quick, end } = runs({
    launchOf: (id) => launches.get(id),
    chains: fake.chains,
  });
  quick.start({ toolId: 'mute-video', paths: ['/v/a.mov'] });
  end('0', { status: 'done' });
  quick.start({ toolId: 'compress-video', paths: ['/out/a-muted.mov'] });
  end('1', { status: 'done' });
  const id = quick.startAgain({ paths: ['/v/b.mov', '/v/c.mov'] }, 'video');
  quick.act(id, 'cancel');
  assert.deepEqual(fake.cancelled, ['run1']);
  fake.move('run1', { state: 'cancelled' });
  assert.equal(quick.job(id), null);
});
