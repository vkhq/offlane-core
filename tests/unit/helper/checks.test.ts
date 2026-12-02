import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  LIMITS,
  checkCapabilities,
  checkHelperPath,
  checkHelperRequest,
  checkHelperResult,
  checkLanguageTag,
  parseHelperLine,
} from '../../../shared/helper/checks';
import {
  BASE_TIMEOUT_MS,
  HELPER_COMMANDS,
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
