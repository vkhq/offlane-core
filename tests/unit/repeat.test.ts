import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { Held } from '../../main/launcher/service/held';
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

describe('do the same again', () => {
  const setup = () =>
    runs({
      launchOf: (id) => launches.get(id),
    });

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

  test('runs on unrelated files don’t make an offer', () => {
    const { quick, end } = setup();
    quick.start({ toolId: 'mute-video', paths: ['/v/a.mov'] });
    end('0', { status: 'done' });
    quick.start({ toolId: 'compress-video', paths: ['/v/c.mov'] });
    assert.equal(quick.againFor('video', ['/v/b.mov']), null);
  });

  test('the second step starts only on what the first made', () => {
    const { quick, end, started } = setup();
    quick.start({ toolId: 'mute-video', paths: ['/v/a.mov'] });
    end('0', { status: 'done' });
    quick.start({ toolId: 'compress-video', paths: ['/out/a-muted.mov'] });
    end('1', { status: 'done' });
    quick.startAgain({ paths: ['/v/b.mov'] }, 'video');
    assert.deepEqual(started.at(-1), {
      toolId: 'mute-video',
      files: ['/v/b.mov'],
      values: { muted: true },
    });
    end('2', { status: 'done' });
    assert.deepEqual(started.at(-1)?.toolId, 'compress-video');
    assert.deepEqual(started.at(-1)?.files, ['/out/b-muted.mov']);
  });

  test('the first failed: the second never starts', () => {
    const { quick, end, started } = setup();
    quick.start({ toolId: 'mute-video', paths: ['/v/a.mov'] });
    end('0', { status: 'done' });
    quick.start({ toolId: 'compress-video', paths: ['/out/a-muted.mov'] });
    end('1', { status: 'done' });
    quick.startAgain({ paths: ['/v/b.mov'] }, 'video');
    const count = started.length;
    end('2', { status: 'failed', error: 'Broken.' });
    assert.equal(started.length, count);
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

test('cancelled part way: the second step never starts', () => {
  const { quick, end, started } = runs({ launchOf: (id) => launches.get(id) });
  quick.start({ toolId: 'mute-video', paths: ['/v/a.mov'] });
  end('0', { status: 'done' });
  quick.start({ toolId: 'compress-video', paths: ['/out/a-muted.mov'] });
  end('1', { status: 'done' });
  const id = quick.startAgain({ paths: ['/v/b.mov', '/v/c.mov'] }, 'video');
  end('2', { status: 'done' });
  quick.act(id, 'cancel');
  assert.equal(started.at(-1)?.toolId, 'mute-video');
});
