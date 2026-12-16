// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  checkLaunch,
  defineLaunch,
  launchValues,
  rememberable,
} from '../../shared/launcher/launch';
import {
  defineOptions,
  editorValue,
  password,
  quality,
  select,
  shownWhen,
  text,
  time,
  toggle,
} from '../../shared/tools';
import { loadTools } from './toolLaunches';

const options = defineOptions({
  format: select('Format', ['MP3', 'M4A', 'WAV']),
  bitrate: shownWhen(select('Bitrate', ['192 kbps', '320 kbps']), 'format', [
    'MP3',
    'M4A',
  ]),
  quality: quality(),
  loud: toggle('Loud', true),
  tracks: text('Tracks'),
});

const launch = defineLaunch({
  kind: 'choice',
  action: 'Convert',
  words: { doing: 'Converting', done: 'Converted' },
  remember: ['quality', 'bitrate'],
  choices: [
    { id: 'mp3', title: 'Convert to MP3', values: { format: 'MP3' } },
    { id: 'wav', title: 'Convert to WAV', values: { format: 'WAV' } },
  ],
  defaultsFor: (facts) =>
    facts.audioTracks === undefined
      ? null
      : { tracks: String(facts.audioTracks) },
});

const facts = { name: 'a.mov', ext: 'mov', kind: 'video' as const, count: 1 };

describe('the values a run uses', () => {
  test('are the defaults with nothing else', () => {
    assert.deepEqual(
      launchValues(options, { ...launch, defaultsFor: undefined }),
      {
        format: 'MP3',
        bitrate: '192 kbps',
        quality: 80,
        loud: true,
        tracks: '',
      },
    );
  });

  test('come in order: remembered, the file, the choice, typed', () => {
    const values = launchValues(options, launch, {
      remembered: { quality: 60, bitrate: '320 kbps', format: 'WAV' },
      facts: { ...facts, audioTracks: 2 },
      choice: 'mp3',
      typed: { quality: 40 },
    });
    assert.deepEqual(values, {
      format: 'MP3',
      bitrate: '320 kbps',
      quality: 40,
      loud: true,
      tracks: '2',
    });
  });

  test('only remember the keys said, each checked', () => {
    const values = launchValues(options, launch, {
      remembered: {
        format: 'WAV',
        loud: false,
        quality: 'loud' as unknown as number,
        bitrate: '999 kbps',
      },
      facts: { ...facts, audioTracks: 1 },
    });
    assert.equal(values?.format, 'MP3');
    assert.equal(values?.loud, true);
    assert.equal(values?.quality, 80);
    assert.equal(values?.bitrate, '192 kbps');
  });

  test('a hidden option keeps its default, whatever was remembered', () => {
    const values = launchValues(options, launch, {
      remembered: { bitrate: '320 kbps' },
      facts: { ...facts, audioTracks: 1 },
      choice: 'wav',
    });
    assert.equal(values?.bitrate, '192 kbps');
  });

  test('are none when the file says the tool must open', () => {
    assert.equal(launchValues(options, launch, { facts, choice: 'mp3' }), null);
  });

  test('refuse a choice the tool doesn’t offer', () => {
    for (const choice of ['ogg', 'constructor', '', '__proto__']) {
      assert.throws(
        () => launchValues(options, launch, { facts, choice }),
        /isn’t one of/,
        choice,
      );
    }
  });
});

describe('what is wrong with a launch', () => {
  const problems = (made: Parameters<typeof defineLaunch>[0]) =>
    checkLaunch(options, made);

  test('nothing, for one that is right', () => {
    assert.deepEqual(problems(launch), []);
  });

  test('a choice value the options don’t offer', () => {
    assert.deepEqual(
      problems({
        ...launch,
        choices: [
          { id: 'ogg', title: 'Convert to OGG', values: { format: 'OGG' } },
          { id: 'x', title: 'X', values: { speed: '2×' } },
          { id: 'q', title: 'Q', values: { quality: '80' } },
          // Hidden by WAV, so it can't be set.
          {
            id: 'w',
            title: 'W',
            values: { format: 'WAV', bitrate: '320 kbps' },
          },
        ],
      }),
      [
        'choice "ogg" sets format to OGG, which it doesn’t offer',
        'choice "x" sets speed, which isn’t an option',
        'choice "q" sets quality to 80, which it doesn’t offer',
        'choice "w" sets bitrate to 320 kbps, which it doesn’t offer',
      ],
    );
  });

  test('ids used twice or malformed', () => {
    const one = { title: 'MP3', values: { format: 'MP3' } };
    assert.deepEqual(
      problems({
        ...launch,
        choices: [
          { id: 'mp3', ...one },
          { id: 'mp3', ...one },
          { id: 'MP3', ...one },
          { id: 'a:b', ...one },
          { id: '', ...one },
        ],
      }),
      [
        'choice "mp3" is twice',
        'choice "MP3" has a malformed id',
        'choice "a:b" has a malformed id',
        'choice "" has a malformed id',
      ],
    );
  });

  test('remembered keys that don’t exist or must never be kept', () => {
    const more = defineOptions({
      ...options,
      secret: password('Password'),
      start: time('Start', 0),
      left: editorValue('Left'),
    });
    assert.deepEqual(
      checkLaunch(more, {
        ...launch,
        remember: ['quality', 'nope', 'secret', 'tracks', 'start', 'left'],
      }),
      [
        'it remembers nope, which isn’t an option',
        'it remembers secret, which must never be kept',
        'it remembers tracks, which must never be kept',
        'it remembers start, which must never be kept',
        'it remembers left, which must never be kept',
      ],
    );
    assert.equal(rememberable(more, 'toString'), false);
  });

  test('a choice it leads with that it doesn’t offer', () => {
    assert.deepEqual(problems({ ...launch, lead: 'mp3' }), []);
    assert.deepEqual(problems({ ...launch, lead: 'ogg' }), [
      'it leads with "ogg", which isn’t a choice',
    ]);
    assert.deepEqual(
      problems({
        kind: 'instant',
        action: 'Mute',
        words: { doing: 'Muting', done: 'Muted' },
        lead: 'mp3',
      }),
      ['it leads with "mp3", which isn’t a choice'],
    );
  });

  test('one that runs needs its words, and a choice its choices', () => {
    assert.deepEqual(
      problems({ kind: 'choice', action: 'Convert', choices: [] }),
      [
        'it runs, but has no words for its card',
        'it is a choice with no choices',
      ],
    );
    assert.deepEqual(problems({ kind: 'editor', action: ' ' }), [
      'it has no action word',
    ]);
  });
});

test('Mute Video’s launch is found and right', () => {
  const mute = loadTools().find(({ id }) => id === 'mute-video');
  assert.ok(mute?.launch);
  assert.equal(mute.launch.kind, 'instant');
  assert.deepEqual(checkLaunch(mute.options, mute.launch), []);
  assert.deepEqual(launchValues(mute.options, mute.launch), {
    removeSubtitles: false,
  });
});
