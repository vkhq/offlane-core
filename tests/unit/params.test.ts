import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { FileKind } from '../../shared/fileKinds';
import type { HeldFacts } from '../../shared/launcher/held';
import { readSettings } from '../../shared/launcher/params';
import { parseValues, defaultValues } from '../../shared/tools';
import { loadTools } from './toolLaunches';

const tools = loadTools();
const optionsOf = (id: string) => tools.find((tool) => tool.id === id)?.options;
const launchOf = (id: string) => tools.find((tool) => tool.id === id)?.launch;

const read = (text: string, kind: FileKind, facts?: Partial<HeldFacts>) =>
  readSettings(text, {
    kind,
    facts: facts && { name: 'a', ext: '', kind, count: 1, ...facts },
    optionsOf,
    launchOf,
  });

/** What one text gives: each setting's tool and values, in order. */
const gives = (text: string, kind: FileKind, facts?: Partial<HeldFacts>) =>
  read(text, kind, facts).settings.map(({ toolId, values }) => [
    toolId,
    values,
  ]);

// [typed, kind, what it gives]
const CASES: [string, FileKind, [string, Record<string, unknown>][]][] = [
  // Audio formats.
  ['mp3', 'audio', [['convert-audio', { format: 'MP3' }]]],
  ['to wav', 'audio', [['convert-audio', { format: 'WAV' }]]],
  ['M4A', 'audio', [['convert-audio', { format: 'M4A' }]]],
  ['aac', 'audio', [['convert-audio', { format: 'M4A' }]]],
  ['flac', 'audio', [['convert-audio', { format: 'FLAC' }]]],
  ['as ogg', 'audio', [['convert-audio', { format: 'OGG' }]]],
  ['opus', 'audio', [['convert-audio', { format: 'Opus' }]]],
  ['aiff', 'audio', [['convert-audio', { format: 'AIFF' }]]],
  ['alac', 'audio', [['convert-audio', { format: 'ALAC' }]]],
  ['.wav', 'audio', [['convert-audio', { format: 'WAV' }]]],
  // From a video, Extract Audio's formats only.
  ['mp3', 'video', [['extract-audio', { format: 'MP3' }]]],
  ['to flac', 'video', [['extract-audio', { format: 'FLAC' }]]],
  ['opus', 'video', []],
  ['mp3', 'image', []],
  // Video to GIF.
  ['gif', 'video', [['video-to-gif', {}]]],
  ['make a gif', 'video', [['video-to-gif', {}]]],
  ['gif', 'audio', []],
  // Speeds: those offered, or the nearest, never 1×.
  ['1.5x', 'video', [['change-speed', { speed: '1.5×' }]]],
  ['2×', 'video', [['change-speed', { speed: '2×' }]]],
  ['x2', 'video', [['change-speed', { speed: '2×' }]]],
  ['0.5 x', 'video', [['change-speed', { speed: '0.5×' }]]],
  ['.25x', 'video', [['change-speed', { speed: '0.25×' }]]],
  ['1.6x', 'video', [['change-speed', { speed: '1.5×' }]]],
  ['10x', 'video', [['change-speed', { speed: '4×' }]]],
  ['1x', 'video', []],
  ['0x', 'video', []],
  ['100x', 'video', []],
  ['2x', 'audio', []],
  // Sizes.
  ['720', 'video', [['resize-video', { size: '1280 × 720' }]]],
  ['720p', 'video', [['resize-video', { size: '1280 × 720' }]]],
  ['1080p', 'video', [['resize-video', { size: '1920 × 1080' }]]],
  ['1280x720', 'video', [['resize-video', { size: '1280 × 720' }]]],
  ['720x1280', 'video', [['resize-video', { size: '1280 × 720' }]]],
  ['1920 × 1080', 'video', [['resize-video', { size: '1920 × 1080' }]]],
  ['4k', 'video', [['resize-video', { size: '3840 × 2160' }]]],
  ['hd', 'video', [['resize-video', { size: '1280 × 720' }]]],
  ['480p', 'video', [['resize-video', { size: '854 × 480' }]]],
  [
    '1000x500',
    'video',
    [['resize-video', { size: 'Custom', width: 1000, height: 500 }]],
  ],
  ['100000p', 'video', []],
  ['999p', 'video', []],
  ['1x1', 'video', []],
  ['99999x2', 'video', []],
  // Shapes, with bars.
  [
    '9:16',
    'video',
    [
      [
        'change-aspect-ratio',
        { aspect: '9:16 Vertical', fit: 'Fit with Bars' },
      ],
    ],
  ],
  [
    'square',
    'video',
    [['change-aspect-ratio', { aspect: '1:1 Square', fit: 'Fit with Bars' }]],
  ],
  [
    'vertical',
    'video',
    [
      [
        'change-aspect-ratio',
        { aspect: '9:16 Vertical', fit: 'Fit with Bars' },
      ],
    ],
  ],
  [
    'reels',
    'video',
    [
      [
        'change-aspect-ratio',
        { aspect: '9:16 Vertical', fit: 'Fit with Bars' },
      ],
    ],
  ],
  [
    '16:9',
    'video',
    [
      [
        'change-aspect-ratio',
        { aspect: '16:9 Landscape', fit: 'Fit with Bars' },
      ],
    ],
  ],
  ['3:7', 'video', []],
  ['square', 'image', []],
  // Times.
  ['0:10-0:25', 'video', [['trim-video', { start: 10, end: 25 }]]],
  ['10s-25s', 'video', [['trim-video', { start: 10, end: 25 }]]],
  ['10 to 25', 'audio', [['trim-audio', { start: 10, end: 25 }]]],
  ['1:00–1:30.5', 'audio', [['trim-audio', { start: 60, end: 90.5 }]]],
  ['25-10', 'video', []],
  ['10-10', 'video', []],
  ['1:75-2:00', 'video', []],
  ['0:10-0:25', 'image', []],
  // Turns.
  ['90', 'video', [['rotate-video', { rotate: '90° Right' }]]],
  ['left', 'video', [['rotate-video', { rotate: '90° Left' }]]],
  ['rotate right', 'video', [['rotate-video', { rotate: '90° Right' }]]],
  ['-90', 'video', [['rotate-video', { rotate: '90° Left' }]]],
  ['180°', 'video', [['rotate-video', { rotate: '180°' }]]],
  [
    'flip',
    'video',
    [['rotate-video', { rotate: 'None', flipHorizontally: true }]],
  ],
  ['left', 'image', [['rotate-images', { rotate: '90° Left' }]]],
  ['flip', 'image', []],
  ['left', 'audio', []],
  // Quality.
  ['q60', 'video', [['compress-video', { quality: 60 }]]],
  ['60%', 'video', [['compress-video', { quality: 60 }]]],
  ['quality 45', 'video', [['compress-video', { quality: 45 }]]],
  ['q60', 'image', [['compress-images', { quality: 60 }]]],
  ['q0', 'video', []],
  ['q150', 'video', []],
  ['q60', 'audio', []],
  // Pictures.
  ['png', 'image', [['convert-images', { format: 'PNG' }]]],
  ['jpg', 'image', [['convert-images', { format: 'JPEG' }]]],
  ['to heic', 'image', [['convert-images', { format: 'HEIC' }]]],
  ['1280', 'image', [['resize-images', { width: '1280 px' }]]],
  ['1920px', 'image', [['resize-images', { width: '1920 px' }]]],
  ['1000', 'image', [['resize-images', { width: '1280 px' }]]],
  // Nonsense, and what is only a filter.
  ['', 'video', []],
  ['   ', 'video', []],
  ['compress', 'video', []],
  ['banana', 'audio', []],
  ['x', 'video', []],
  ['%', 'video', []],
  ['mp3', 'file', []],
  ['a'.repeat(200), 'video', []],
  ['0:10-0:25; rm -rf /', 'video', []],
];

describe('typed settings', () => {
  test(`at least 60 cases (${CASES.length})`, () => {
    assert.ok(CASES.length >= 60);
  });

  for (const [text, kind, expected] of CASES) {
    test(`"${text.slice(0, 20)}" with ${kind}`, () => {
      assert.deepEqual(gives(text, kind), expected);
    });
  }

  test('every value passes its tool’s own checks unchanged', () => {
    for (const [text, kind] of CASES) {
      for (const { toolId, values } of read(text, kind).settings) {
        const options = optionsOf(toolId);
        assert.ok(options, toolId);
        const checked = parseValues(options, {
          ...defaultValues(options),
          ...values,
        }) as Record<string, unknown>;
        for (const [key, value] of Object.entries(values)) {
          assert.equal(checked[key], value, `${text}: ${key}`);
        }
      }
    }
  });

  test('what was understood is said, and a choice that says the same is named', () => {
    const [trim] = read('0:10-0:25', 'video').settings;
    assert.equal(trim.title, 'Trim 0:10 – 0:25 (15 s)');
    assert.equal(
      read('1:00-2:30', 'audio').settings[0].title,
      'Trim 1:00 – 2:30 (1:30)',
    );
    const [speed] = read('1.6x', 'video').settings;
    assert.equal(speed.title, 'Speed Up to 1.5×, the nearest to 1.6×');
    assert.equal(speed.choice, '1-5x');
    assert.equal(read('720p', 'video').settings[0].choice, '1280-x-720');
    assert.equal(read('1000x500', 'video').settings[0].choice, undefined);
    assert.equal(read('square', 'video').settings[0].choice, '1-1');
    assert.equal(
      read('q60', 'video').settings[0].title,
      'Compress at Quality 60',
    );
  });

  test('times within the file, once its length is known', () => {
    assert.deepEqual(gives('0:10-0:25', 'video', { duration: 30 }), [
      ['trim-video', { start: 10, end: 25 }],
    ]);
    const past = read('0:10-0:45', 'video', { duration: 42 });
    assert.deepEqual(past.settings, []);
    assert.equal(past.note, 'The video is only 0:42 long');
    assert.equal(
      read('1:00-2:00', 'audio', { duration: 30 }).note,
      'The sound is only 0:30 long',
    );
  });
});

describe('first and last seconds', () => {
  test('without the length: a row that says it waits for it', () => {
    const [first] = read('first 30s', 'video').settings;
    assert.deepEqual(
      [first.toolId, first.title, first.needsLength],
      ['trim-video', 'Trim to the first 30 s', true],
    );
    assert.equal(read('last 10s', 'audio').settings[0].toolId, 'trim-audio');
    assert.equal(
      read('last 2 min', 'audio').settings[0].title,
      'Trim to the last 2:00',
    );
  });

  test('with it: the part of the file, said', () => {
    const facts = { duration: 42 };
    assert.deepEqual(gives('first 30s', 'video', facts), [
      ['trim-video', { start: 0, end: 30 }],
    ]);
    assert.deepEqual(gives('last 10s', 'video', facts), [
      ['trim-video', { start: 32, end: 42 }],
    ]);
    assert.deepEqual(gives('last 1:00', 'audio', { duration: 90.5 }), [
      ['trim-audio', { start: 30.5, end: 90.5 }],
    ]);
    assert.equal(
      read('last 10s', 'video', facts).settings[0].title,
      'Trim to the last 10 s (0:32 – 0:42)',
    );
  });

  test('longer than the file: said, and no row', () => {
    const past = read('first 60s', 'video', { duration: 42 });
    assert.deepEqual(past.settings, []);
    assert.equal(past.note, 'The video is only 0:42 long');
    assert.equal(
      read('last 2 min', 'audio', { duration: 42 }).note,
      'The sound is only 0:42 long',
    );
  });

  test('nonsense, several files, or a kind with no time: none', () => {
    for (const text of ['first 0', 'first banana', 'first', 'last -5s']) {
      assert.deepEqual(read(text, 'video').settings, [], text);
    }
    assert.deepEqual(
      readSettings('first 30s', {
        kind: 'video',
        count: 3,
        optionsOf,
        launchOf,
      }).settings,
      [],
    );
    assert.deepEqual(read('first 30s', 'image').settings, []);
  });
});
