import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  LIMITS,
  checkCapabilities,
  checkHelperPath,
  checkHelperRequest,
  checkHelperResult,
  checkAudioState,
  checkLanguageTag,
  parseHelperLine,
  parseWatchLine,
  checkWatchRequest,
} from '../../../shared/helper/checks';
import {
  BASE_TIMEOUT_MS,
  CAPTURE_CHUNK_MAX,
  HELPER_COMMANDS,
  COLD_TEXT_EXTRA_MS,
  LONGEST_TIMEOUT_MS,
  helperTimeoutMs,
} from '../../../shared/helper/protocol';

const everything = {
  macos: '27.0.1',
  text: { available: true, languages: ['en-US', 'fr-FR'] },
  subject: { available: true },
  speech: { available: true, languages: ['en-US'], installed: ['en-US'] },
  translation: { available: true, languages: ['en', 'fr'] },
  model: { availability: 'available', contextSize: 4096 },
};

describe('helper paths and languages', () => {
  test('absolute paths main makes are let through', () => {
    assert.equal(checkHelperPath('/tmp/a b/c.png'), '/tmp/a b/c.png');
    assert.equal(
      checkHelperPath('/Users/me/Café ☕.png'),
      '/Users/me/Café ☕.png',
    );
  });

  test('anything that could name another file is refused', () => {
    for (const bad of [
      'relative.png',
      '',
      '/',
      '/tmp/../etc/passwd',
      '/tmp/./a',
      '/tmp//a',
      '/tmp/a/',
      '/tmp/a\nb',
      '/tmp/a\u0000b',
      `/${'a'.repeat(LIMITS.path)}`,
      42,
      null,
    ]) {
      assert.equal(checkHelperPath(bad), null, String(bad));
    }
  });

  test('language tags as macOS writes them', () => {
    for (const tag of ['en', 'en-US', 'zh-Hans', 'zh-Hant-TW', 'pt-BR']) {
      assert.equal(checkLanguageTag(tag), tag);
    }
    for (const bad of ['', 'e', 'en_US', 'en US', 'en-', '-en', '../en', 7]) {
      assert.equal(checkLanguageTag(bad), null, String(bad));
    }
  });
});

describe('helper requests', () => {
  test('only the fields the protocol names are sent', () => {
    assert.deepEqual(
      checkHelperRequest('lift-subject', {
        image: '/a/in.png',
        out: '/a/out.png',
        crop: true,
        extra: 'dropped',
      }),
      { image: '/a/in.png', out: '/a/out.png', crop: true },
    );
  });

  test('a good request for every command', () => {
    const good = {
      capabilities: {},
      'recognize-text': { images: ['/a/1.png'], languages: 'auto', fast: true },
      'lift-subject': { image: '/a/in.png', out: '/a/out.png', crop: false },
      transcribe: { audio: '/a/in.wav', language: 'en-US' },
      'speech-language': { language: 'fr-FR', install: false },
      translate: { from: null, to: 'fr', texts: ['Hello'] },
      'translation-language': { from: 'en', to: 'fr', install: true },
      generate: {
        instructions: 'Summarise.',
        prompt: 'Text',
        maxTokens: 200,
        temperature: 0.3,
      },
      'count-tokens': { text: '' },
      'replace-audio': {
        video: '/a/in.mov',
        audio: '/a/song.m4a',
        out: '/a/out.mov',
        loop: true,
        keepOriginal: false,
        gain: 0.5,
      },
      'burn-subtitles': {
        video: '/a/in.mp4',
        subtitles: '/a/in.srt',
        out: '/a/out.mp4',
        size: 0.055,
      },
      'probe-media': { file: '/a/in.mov' },
      'extract-audio': { media: '/a/in.mov', out: '/a/sound.wav' },
      'audio-devices': {},
      'audio-set': {
        changes: [{ uid: 'BuiltInMic', side: 'input', muted: true }],
        output: 'BuiltInSpeakers',
      },
      'microphone-access': { ask: true },
      'microphone-in-use': {},
      'permission-probe': { permission: 'camera', ask: true },
      'travel-time': { mode: 'car', from: null, to: 'Heathrow' },
      'read-codes': { image: '/a/screen.png' },
      'make-qr': { text: 'https://example.com/' },
      voices: {},
      'capture-pick': { mode: 'area', leaveOut: ['app.offlane.desktop'] },
      'capture-take': {
        target: { kind: 'window', window: 42, shadow: false },
        out: '/a/capture.png',
        leaveOut: [],
      },
      'join-recording': {
        parts: [
          '/a/0b6c3f1e-7a1d-4c3e-9f5a-2b8d4e6f1a2c.part1.mov',
          '/a/0b6c3f1e-7a1d-4c3e-9f5a-2b8d4e6f1a2c.part2.mov',
        ],
        out: '/a/0b6c3f1e-7a1d-4c3e-9f5a-2b8d4e6f1a2c.mov',
      },
      'calendar-access': { ask: false },
      'calendar-list': {},
      'calendar-events': { from: 0, to: 86_400_000, calendars: ['A-1'] },
      'calendar-add': {
        title: 'Lunch',
        location: null,
        when: { kind: 'all-day', day: '2026-12-25', days: 1 },
        calendar: null,
      },
      'calendar-remove': { id: 'E-1' },
      'reminder-access': { ask: true },
      'reminder-lists': {},
      'reminder-add': {
        title: 'Call Priya',
        notes: null,
        link: 'https://example.com/',
        list: null,
        due: { kind: 'timed', at: 1_800_000_000_000 },
        repeat: { unit: 'week', interval: 1, weekdays: [1] },
      },
      'reminder-remove': { id: 'R-1' },
      'reminder-day': {
        before: 1_800_000_000_000,
        doneFrom: 1_799_900_000_000,
        doneTo: 1_800_000_000_000,
      },
      'reminder-done': { id: 'R-1', done: true },
      'reminder-move': { id: 'R-1', due: { kind: 'day', day: '2026-12-15' } },
    } as const;
    for (const command of HELPER_COMMANDS) {
      assert.deepEqual(
        checkHelperRequest(command, good[command]),
        good[command],
        command,
      );
    }
  });

  test('bad requests are refused', () => {
    const bad: [string, unknown][] = [
      ['capabilities', { anything: 1 }],
      ['capabilities', null],
      ['recognize-text', { images: [], languages: 'auto' }],
      ['recognize-text', { images: ['a.png'], languages: 'auto' }],
      ['recognize-text', { images: ['/a.png'], languages: [] }],
      ['recognize-text', { images: ['/a.png'], languages: ['en_US'] }],
      ['recognize-text', { images: ['/a.png'], languages: 'auto', fast: 1 }],
      [
        'recognize-text',
        {
          images: Array.from({ length: LIMITS.images + 1 }, () => '/a.png'),
          languages: 'auto',
        },
      ],
      ['lift-subject', { image: '/a.png', out: '/a.png', crop: false }],
      ['lift-subject', { image: '/a.png', out: '/b.png' }],
      ['transcribe', { audio: '/a.wav' }],
      ['speech-language', { language: 'fr', install: 'yes' }],
      ['translate', { from: null, to: 'fr', texts: [] }],
      ['translate', { from: 'xx_1', to: 'fr', texts: ['a'] }],
      ['translate', { from: null, to: 'fr', texts: [1] }],
      [
        'translate',
        {
          from: null,
          to: 'fr',
          texts: ['a'.repeat(LIMITS.translateChars), 'b'],
        },
      ],
      [
        'generate',
        { instructions: '', prompt: '', maxTokens: 1, temperature: 0 },
      ],
      [
        'generate',
        { instructions: '', prompt: 'a', maxTokens: 0, temperature: 0 },
      ],
      [
        'generate',
        { instructions: '', prompt: 'a', maxTokens: 1.5, temperature: 0 },
      ],
      [
        'generate',
        { instructions: '', prompt: 'a', maxTokens: 1, temperature: 3 },
      ],
      [
        'generate',
        { instructions: '', prompt: 'a', maxTokens: 1, temperature: NaN },
      ],
      ['count-tokens', { text: 5 }],
      // Never written over what it reads, never louder, a sensible size.
      [
        'replace-audio',
        {
          video: '/a/v.mov',
          audio: '/a/s.m4a',
          out: '/a/v.mov',
          loop: false,
          keepOriginal: false,
          gain: 1,
        },
      ],
      [
        'replace-audio',
        {
          video: '/a/v.mov',
          audio: '/a/s.m4a',
          out: '/a/o.mov',
          loop: false,
          keepOriginal: false,
          gain: 2,
        },
      ],
      [
        'replace-audio',
        {
          video: 'v.mov',
          audio: '/a/s.m4a',
          out: '/a/o.mov',
          loop: false,
          keepOriginal: false,
          gain: 1,
        },
      ],
      [
        'burn-subtitles',
        {
          video: '/a/v.mp4',
          subtitles: '/a/s.srt',
          out: '/a/s.srt',
          size: 0.05,
        },
      ],
      [
        'burn-subtitles',
        {
          video: '/a/v.mp4',
          subtitles: '/a/s.srt',
          out: '/a/o.mp4',
          size: 0.5,
        },
      ],
      // Something to change, each side named, a volume from 0 to 1.
      ['audio-devices', { all: true }],
      ['audio-set', { changes: [] }],
      ['audio-set', { changes: [{ uid: 'a', side: 'input' }] }],
      ['audio-set', { changes: [{ uid: 'a', side: 'both', muted: true }] }],
      ['audio-set', { changes: [{ uid: '', side: 'input', muted: true }] }],
      ['audio-set', { changes: [{ uid: 'a', side: 'input', volume: 1.5 }] }],
      ['audio-set', { changes: [{ uid: 'a', side: 'input', muted: 1 }] }],
      ['audio-set', { changes: [], output: '' }],
      [
        'audio-set',
        {
          changes: Array.from({ length: LIMITS.audioDevices + 1 }, () => ({
            uid: 'a',
            side: 'input',
            muted: true,
          })),
        },
      ],
      ['nonsense', {}],
    ];
    for (const [command, request] of bad) {
      assert.equal(
        checkHelperRequest(command as 'capabilities', request),
        null,
        `${command} ${JSON.stringify(request)}`,
      );
    }
  });
});

describe('helper results', () => {
  test('capabilities are copied, repeats dropped', () => {
    const checked = checkCapabilities({
      ...everything,
      text: { available: true, languages: ['en-US', 'en-US'] },
      extra: true,
    });
    assert.deepEqual(checked, {
      ...everything,
      text: { available: true, languages: ['en-US'] },
    });
  });

  test('capabilities of the wrong shape are refused', () => {
    for (const bad of [
      { ...everything, macos: 'Sonoma' },
      { ...everything, macos: 27 },
      { ...everything, text: { available: 'yes', languages: [] } },
      { ...everything, speech: { available: true, languages: ['en'] } },
      { ...everything, model: { availability: 'maybe', contextSize: null } },
      { ...everything, model: { availability: 'available', contextSize: -1 } },
      { ...everything, translation: { available: true, languages: ['<b>'] } },
      [],
      'everything',
    ]) {
      assert.equal(checkCapabilities(bad), null, JSON.stringify(bad));
    }
  });

  test('recognised text has one page per picture, boxes kept in bounds', () => {
    const request = {
      images: ['/a.png', '/b.png'],
      languages: 'auto' as const,
    };
    const line = { text: 'Hi', box: [0, -0.0005, 1.0005, 0.5], confidence: 1 };
    const result = checkHelperResult('recognize-text', request, {
      pages: [
        { lines: [line], language: 'en-US' },
        { lines: [], language: null },
      ],
    });
    assert.deepEqual(result?.pages[0].lines[0].box, [0, 0, 1, 0.5]);
    assert.equal(
      checkHelperResult('recognize-text', request, {
        pages: [{ lines: [], language: null }],
      }),
      null,
    );
    assert.equal(
      checkHelperResult('recognize-text', request, {
        pages: [
          { lines: [{ ...line, box: [0, 0, 2, 1] }], language: null },
          { lines: [], language: null },
        ],
      }),
      null,
    );
  });

  test('a translation has one text for each sent', () => {
    const request = { from: null, to: 'fr', texts: ['a', 'b'] };
    assert.deepEqual(
      checkHelperResult('translate', request, {
        from: 'en',
        texts: ['x', 'y'],
      }),
      { from: 'en', texts: ['x', 'y'] },
    );
    assert.equal(
      checkHelperResult('translate', request, { from: 'en', texts: ['x'] }),
      null,
    );
    assert.equal(
      checkHelperResult('translate', request, {
        from: 'en',
        texts: ['x', 'y', 'z'],
      }),
      null,
    );
  });

  test('the other results', () => {
    const lift = { image: '/a.png', out: '/b.png', crop: false };
    assert.ok(
      checkHelperResult('lift-subject', lift, {
        width: 10,
        height: 20,
        subjects: 0,
      }),
    );
    assert.equal(
      checkHelperResult('lift-subject', lift, {
        width: 0,
        height: 20,
        subjects: 0,
      }),
      null,
    );
    const transcribe = { audio: '/a.wav', language: 'en-US' };
    assert.ok(
      checkHelperResult('transcribe', transcribe, {
        language: 'en-US',
        seconds: 3,
      }),
    );
    assert.equal(
      checkHelperResult('transcribe', transcribe, {
        language: 'en-US',
        seconds: -1,
      }),
      null,
    );
    const language = { language: 'fr', install: false };
    assert.deepEqual(
      checkHelperResult('speech-language', language, {
        status: 'downloadable',
      }),
      { status: 'downloadable' },
    );
    assert.equal(
      checkHelperResult('speech-language', language, { status: 'maybe' }),
      null,
    );
    const count = { text: 'abc' };
    assert.deepEqual(checkHelperResult('count-tokens', count, { tokens: 1 }), {
      tokens: 1,
    });
    assert.equal(
      checkHelperResult('count-tokens', count, { tokens: 0.5 }),
      null,
    );
  });
});

describe('helper lines', () => {
  const transcribe = { audio: '/a.wav', language: 'en-US' };
  const count = { text: 'abc' };

  test('each kind of line', () => {
    assert.deepEqual(
      parseHelperLine(
        'count-tokens',
        count,
        '{"type":"progress","fraction":0.5}',
      ),
      { type: 'progress', fraction: 0.5 },
    );
    assert.deepEqual(
      parseHelperLine(
        'count-tokens',
        count,
        '{"type":"progress","fraction":null}',
      ),
      { type: 'progress', fraction: null },
    );
    assert.deepEqual(
      parseHelperLine(
        'transcribe',
        transcribe,
        '{"type":"segment","start":1,"end":2,"text":"Hi","x":1}',
      ),
      { type: 'segment', start: 1, end: 2, text: 'Hi' },
    );
    assert.deepEqual(
      parseHelperLine(
        'count-tokens',
        count,
        '{"type":"result","value":{"tokens":3}}',
      ),
      { type: 'result', value: { tokens: 3 } },
    );
    assert.deepEqual(
      parseHelperLine(
        'count-tokens',
        count,
        '{"type":"error","code":"not-enabled","message":"Off\\n\\u001b[31m."}',
      ),
      { type: 'error', code: 'not-enabled', message: 'Off [31m.' },
    );
  });

  test('a long message is cut short', () => {
    const line = JSON.stringify({
      type: 'error',
      code: 'failed',
      message: 'a'.repeat(5000),
    });
    const parsed = parseHelperLine('count-tokens', count, line);
    assert.equal(parsed?.type, 'error');
    assert.equal(
      parsed?.type === 'error' && parsed.message.length,
      LIMITS.message,
    );
  });

  test('lines the protocol doesn’t allow are refused', () => {
    for (const bad of [
      'not json',
      '[]',
      'null',
      '{"type":"progress","fraction":1.5}',
      '{"type":"progress","fraction":-0.1}',
      '{"type":"progress"}',
      '{"type":"segment","start":0,"end":1,"text":"Not for this command"}',
      '{"type":"result","value":{"tokens":"3"}}',
      '{"type":"result"}',
      '{"type":"error","code":"oops","message":"x"}',
      '{"type":"error","code":"failed"}',
      '{"type":"something"}',
    ]) {
      assert.equal(parseHelperLine('count-tokens', count, bad), null, bad);
    }
    for (const bad of [
      '{"type":"segment","start":2,"end":1,"text":"Backwards"}',
      '{"type":"segment","start":-1,"end":1,"text":"Before the start"}',
      '{"type":"segment","start":0,"end":1}',
    ]) {
      assert.equal(parseHelperLine('transcribe', transcribe, bad), null, bad);
    }
  });
});

describe('the sound devices, as the helper says them', () => {
  const mic = {
    uid: 'mic',
    name: 'Microphone',
    transport: 'usb',
    headphones: false,
    input: { muted: null, volume: 0.5 },
    output: null,
  };
  const speakers = {
    uid: 'speakers',
    name: 'Speakers',
    transport: 'built-in',
    headphones: false,
    input: null,
    output: { muted: false, volume: 1 },
  };
  const state = { devices: [mic, speakers], output: 'speakers', input: 'mic' };

  test('are copied, holding only what the protocol names', () => {
    assert.deepEqual(
      checkAudioState({
        ...state,
        extra: 1,
        devices: [{ ...mic, secret: 'x' }, speakers],
      }),
      state,
    );
  });

  test('a default that isn’t listed on its side is none', () => {
    assert.deepEqual(
      checkAudioState({ ...state, output: 'mic', input: 'gone' }),
      { ...state, output: null, input: null },
    );
  });

  test('a name with control characters is cleaned; one with none is named', () => {
    const checked = checkAudioState({
      devices: [
        { ...mic, name: 'Mic\u0007One' },
        { ...speakers, name: '' },
      ],
      output: null,
      input: null,
    });
    assert.equal(checked?.devices[0].name, 'Mic One');
    assert.equal(checked?.devices[1].name, 'Unnamed Device');
  });

  test('the wrong shape is refused', () => {
    for (const bad of [
      { ...state, devices: [mic, mic] },
      { ...state, devices: [{ ...mic, transport: 'carrier pigeon' }] },
      { ...state, devices: [{ ...mic, input: { muted: 'no', volume: 1 } }] },
      { ...state, devices: [{ ...mic, input: { muted: null, volume: 2 } }] },
      { ...state, devices: [{ ...mic, headphones: 1 }] },
      { ...state, devices: [{ ...mic, uid: 7 }] },
      { ...state, output: 7 },
      { devices: 'all', output: null, input: null },
    ]) {
      assert.equal(checkAudioState(bad), null, JSON.stringify(bad));
    }
  });

  test('a change failed only for a device it was asked to change', () => {
    const request = {
      changes: [{ uid: 'mic', side: 'input' as const, muted: true }],
      output: 'speakers',
    };
    assert.deepEqual(
      checkHelperResult('audio-set', request, {
        state,
        failed: ['mic', 'speakers'],
      }),
      { state, failed: ['mic', 'speakers'] },
    );
    assert.equal(
      checkHelperResult('audio-set', request, { state, failed: ['other'] }),
      null,
    );
  });

  test('a watch’s lines: devices or an error, nothing else', () => {
    assert.deepEqual(
      parseWatchLine(
        'watch-audio',
        JSON.stringify({ type: 'devices', value: state }),
      ),
      { type: 'devices', value: state },
    );
    assert.deepEqual(
      parseWatchLine(
        'watch-audio',
        JSON.stringify({ type: 'error', code: 'failed', message: 'No.' }),
      ),
      { type: 'error', code: 'failed', message: 'No.' },
    );
    for (const bad of [
      'not JSON',
      JSON.stringify({ type: 'progress', fraction: 0.5 }),
      JSON.stringify({ type: 'result', value: state }),
      JSON.stringify({ type: 'devices', value: { devices: 'none' } }),
      JSON.stringify({ type: 'error', code: 'odd', message: 'No.' }),
    ]) {
      assert.equal(parseWatchLine('watch-audio', bad), null, bad);
    }
    assert.equal(
      parseWatchLine(
        'nonsense' as 'watch-audio',
        JSON.stringify({ type: 'devices', value: state }),
      ),
      null,
    );
  });
});

describe('a permission probe', () => {
  const helper = {
    pid: 4321,
    path: '/Applications/Offlane.app/Contents/Resources/offlane-helper',
    id: 'offlane-helper',
    team: 'ABCDE12345',
  };

  test('is sent a permission it knows and whether to ask, and nothing else', () => {
    assert.deepEqual(
      checkHelperRequest('permission-probe', {
        permission: 'calendar',
        ask: false,
      }),
      { permission: 'calendar', ask: false },
    );
    for (const bad of [
      {},
      { permission: 'calendar' },
      { permission: 'calendar', ask: 'yes' },
      { permission: 'bluetooth', ask: true },
      { permission: 'calendar', ask: true, more: 1 },
    ]) {
      assert.equal(checkHelperRequest('permission-probe', bad), null);
    }
  });

  test('answers with its process and states, and a time only once asked', () => {
    const asked = { permission: 'camera', ask: true } as const;
    const looked = { permission: 'camera', ask: false } as const;
    const answer = {
      process: helper,
      before: 'not-asked',
      answer: 'granted',
      ms: 3200,
      after: 'granted',
    };
    assert.deepEqual(
      checkHelperResult('permission-probe', asked, answer),
      answer,
    );
    const unsigned = {
      ...answer,
      process: { ...helper, id: null, team: null, path: null },
    };
    assert.deepEqual(
      checkHelperResult('permission-probe', asked, unsigned),
      unsigned,
    );
    const lookedAt = { ...answer, answer: null, ms: null };
    assert.deepEqual(
      checkHelperResult('permission-probe', looked, lookedAt),
      lookedAt,
    );
    // An answer it wasn't asked for, or none where it was, is refused.
    assert.equal(checkHelperResult('permission-probe', looked, answer), null);
    assert.equal(checkHelperResult('permission-probe', asked, lookedAt), null);
    for (const bad of [
      { ...answer, before: 'maybe' },
      { ...answer, after: undefined },
      { ...answer, ms: -1 },
      { ...answer, process: { ...helper, pid: 0 } },
      { ...answer, process: { ...helper, path: 7 } },
      { ...answer, process: null },
    ]) {
      assert.equal(checkHelperResult('permission-probe', asked, bad), null);
    }
  });

  test('asking may wait for the person; looking may not', () => {
    assert.equal(
      helperTimeoutMs('permission-probe', { permission: 'camera', ask: true }),
      10 * BASE_TIMEOUT_MS,
    );
    assert.equal(
      helperTimeoutMs('permission-probe', { permission: 'camera', ask: false }),
      BASE_TIMEOUT_MS,
    );
  });
});

describe('the microphone', () => {
  test('access is asked with ask alone, and answered with a known word', () => {
    assert.deepEqual(checkHelperRequest('microphone-access', { ask: false }), {
      ask: false,
    });
    for (const bad of [{}, { ask: 'yes' }, { ask: true, more: 1 }]) {
      assert.equal(checkHelperRequest('microphone-access', bad), null);
    }
    const request = { ask: false };
    for (const access of ['allowed', 'denied', 'not-asked', 'restricted']) {
      assert.deepEqual(
        checkHelperResult('microphone-access', request, { access }),
        { access },
      );
    }
    assert.equal(
      checkHelperResult('microphone-access', request, { access: 'maybe' }),
      null,
    );
  });

  test('whether one is in use is asked with nothing, and answered yes or no', () => {
    assert.deepEqual(checkHelperRequest('microphone-in-use', {}), {});
    assert.equal(checkHelperRequest('microphone-in-use', { ask: true }), null);
    for (const inUse of [true, false]) {
      assert.deepEqual(checkHelperResult('microphone-in-use', {}, { inUse }), {
        inUse,
      });
    }
    for (const bad of [{}, { inUse: 1 }, { inUse: 'yes' }]) {
      assert.equal(checkHelperResult('microphone-in-use', {}, bad), null);
    }
  });

  test('a capture is sent a device or null, and nothing else', () => {
    assert.deepEqual(checkWatchRequest('capture-microphone', { device: 'm' }), {
      device: 'm',
    });
    assert.deepEqual(
      checkWatchRequest('capture-microphone', { device: null }),
      { device: null },
    );
    for (const bad of [
      {},
      { device: '' },
      { device: 7 },
      { device: 'x'.repeat(600) },
      { device: null, more: 1 },
      null,
    ]) {
      assert.equal(checkWatchRequest('capture-microphone', bad), null);
    }
    assert.deepEqual(checkWatchRequest('watch-audio', {}), {});
    assert.equal(checkWatchRequest('watch-audio', { device: null }), null);
  });

  test('a capture’s lines: started, whole samples, or an error', () => {
    const samples = Buffer.from(new Int16Array([1, -1, 300]).buffer).toString(
      'base64',
    );
    const line = (value: unknown) =>
      parseWatchLine('capture-microphone', JSON.stringify(value));
    assert.deepEqual(line({ type: 'started', device: 'mic', name: 'Mic' }), {
      type: 'started',
      device: 'mic',
      name: 'Mic',
    });
    assert.deepEqual(line({ type: 'audio', seq: 3, samples }), {
      type: 'audio',
      seq: 3,
      samples,
    });
    assert.deepEqual(
      line({ type: 'error', code: 'not-enabled', message: 'No' }),
      {
        type: 'error',
        code: 'not-enabled',
        message: 'No',
      },
    );
    const tooMany = Buffer.alloc((CAPTURE_CHUNK_MAX + 1) * 2).toString(
      'base64',
    );
    for (const bad of [
      { type: 'started', device: '', name: 'Mic' },
      { type: 'audio', seq: -1, samples },
      { type: 'audio', seq: 1.5, samples },
      { type: 'audio', seq: 0, samples: '' },
      { type: 'audio', seq: 0, samples: 'not base64!' },
      // Three bytes: half a sample.
      { type: 'audio', seq: 0, samples: Buffer.alloc(3).toString('base64') },
      { type: 'audio', seq: 0, samples: tooMany },
      { type: 'devices', value: { devices: [], output: null, input: null } },
    ]) {
      assert.equal(line(bad), null, JSON.stringify(bad).slice(0, 80));
    }
    // And a capture's lines are no sound watch's.
    assert.equal(
      parseWatchLine(
        'watch-audio',
        JSON.stringify({ type: 'audio', seq: 0, samples }),
      ),
      null,
    );
    assert.equal(
      parseWatchLine(
        'watch-audio',
        JSON.stringify({ type: 'started', device: 'mic', name: 'Mic' }),
      ),
      null,
    );
  });
});

describe('how long the helper may take', () => {
  test('most commands get the base time', () => {
    assert.equal(helperTimeoutMs('capabilities', {}), BASE_TIMEOUT_MS);
    assert.equal(
      helperTimeoutMs('speech-language', { language: 'fr', install: false }),
      BASE_TIMEOUT_MS,
    );
  });

  test('transcripts scale with the audio, and get the most when unknown', () => {
    const request = { audio: '/a.wav', language: 'en' };
    const short = helperTimeoutMs('transcribe', request, { inputSeconds: 60 });
    const long = helperTimeoutMs('transcribe', request, { inputSeconds: 3600 });
    assert.ok(short > BASE_TIMEOUT_MS && long > short && long > 3600_000);
    assert.equal(helperTimeoutMs('transcribe', request), LONGEST_TIMEOUT_MS);
    assert.equal(
      helperTimeoutMs('transcribe', request, { inputSeconds: Infinity }),
      LONGEST_TIMEOUT_MS,
    );
    assert.equal(
      helperTimeoutMs('transcribe', request, { inputSeconds: 1e9 }),
      LONGEST_TIMEOUT_MS,
    );
  });

  test('generation scales with what it reads and writes', () => {
    const base = { instructions: '', temperature: 0 };
    const small = helperTimeoutMs('generate', {
      ...base,
      prompt: 'a',
      maxTokens: 10,
    });
    const big = helperTimeoutMs('generate', {
      ...base,
      prompt: 'a'.repeat(100_000),
      maxTokens: 2000,
    });
    assert.ok(small >= BASE_TIMEOUT_MS && big > small);
  });

  test('the first recognition since the core started gets longer', () => {
    const request = {
      images: ['/a.png', '/b.png'],
      languages: 'auto' as const,
    };
    const warm = helperTimeoutMs('recognize-text', request);
    assert.equal(
      helperTimeoutMs('recognize-text', request, { cold: false }),
      warm,
    );
    assert.equal(
      helperTimeoutMs('recognize-text', request, { cold: true }),
      warm + COLD_TEXT_EXTRA_MS,
    );
    // Well past the three minutes a cold start was seen to take.
    assert.ok(warm + COLD_TEXT_EXTRA_MS >= 6 * 60_000);
  });

  test('a download from Apple gets longer than a question', () => {
    assert.ok(
      helperTimeoutMs('translation-language', {
        from: 'en',
        to: 'fr',
        install: true,
      }) >
        helperTimeoutMs('translation-language', {
          from: 'en',
          to: 'fr',
          install: false,
        }),
    );
  });
});
