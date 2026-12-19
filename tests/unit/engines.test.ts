// SPDX-License-Identifier: GPL-3.0-or-later
// The Engine option: which engines a tool offers on a Mac, the one it runs
// on, how each row of its menu reads, and what a run takes. Main is the one
// that says; a page can't name an engine the area doesn't have, nor run on
// one that can't.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  Engines,
  EngineError,
  engineHasAnswered,
  runEngine,
  setEngines,
} from '../../src/engines';
import { HelperRunner } from '../../src/helper/run';
import type { HelperRun } from '../../src/helper/run';
import { ToolSettings } from '../../src/storage/tool-settings';
import { type ToolHandler, ToolQueue } from '../../src/tools/queue';
import {
  type DownloadPart,
  type EngineArea,
  type EngineOffer,
  type EngineSources,
  ENGINE_AREAS,
  canChoose,
  engineForRun,
  engineOffers,
  engineSize,
  enginesOf,
  firstEngine,
  MACOS,
  offerState,
  resolveEngine,
} from '../../shared/engines';
import type { Capabilities } from '../../shared/helper/protocol';
import type { MacState } from '../../shared/helper/reasons';
import { rememberable } from '../../shared/launcher/launch';
import {
  choiceUnavailable,
  defaultValues,
  defineOptions,
  engine,
  engineChoiceProblem,
  engineOption,
  parseValues,
  select,
  summarizeOptions,
} from '../../shared/tools';
import { startingValues } from '../../shared/toolSettings';
import { options as extractText } from '../../tools/text/extract-text/options';
import { options as removeBackground } from '../../tools/images/remove-background/options';
import { options as summarize } from '../../tools/text/summarize/options';
import { options as transcribe } from '../../tools/text/transcribe/options';
import { options as translate } from '../../tools/text/translate/options';

const MB = 1024 * 1024;

/** A Mac that can do everything, changed by `change`. */
function mac(change: (c: Capabilities) => void = () => {}): MacState {
  const capabilities: Capabilities = {
    macos: '26.4',
    text: { available: true, languages: ['en-US', 'fr-FR'] },
    subject: { available: true },
    speech: {
      available: true,
      languages: ['en-US', 'fr-FR'],
      installed: ['en-US'],
    },
    translation: { available: true, languages: ['en', 'fr'] },
    model: { availability: 'available', contextSize: 4096 },
  };
  change(capabilities);
  return { status: 'known', capabilities };
}

const oldMac = mac((c) => {
  c.macos = '15.5';
  c.speech.available = false;
  c.speech.languages = [];
  c.translation.available = false;
  c.model.availability = 'unsupported-os';
});

const part = (id: string, mb: number, role: DownloadPart['role']) => ({
  id,
  name: id,
  role,
  version: '1',
  bytes: mb * MB,
  licence: { name: 'MIT', url: 'https://opensource.org/license/mit' },
  madeBy: 'its makers',
  sha256: 'a'.repeat(64),
});

/** Every part published, at made-up sizes. */
const published: Record<string, DownloadPart> = {
  'whisper-cpp': part('whisper-cpp', 5, 'program'),
  'whisper-small': part('whisper-small', 465, 'model'),
  'whisper-large-v3-turbo': part('whisper-large-v3-turbo', 547, 'model'),
  'whisper-base': part('whisper-base', 141, 'model'),
  'llama-cpp': part('llama-cpp', 15, 'program'),
  'qwen3.5-4b': part('qwen3.5-4b', 2614, 'model'),
};

/** What main knows: `state`, the parts published, and those installed. */
function sources(
  state: MacState,
  installed: string[] = [],
  offered: Record<string, DownloadPart> = published,
): EngineSources {
  return {
    mac: state,
    part: (id) => offered[id] ?? null,
    installed: (id) =>
      installed.includes(id) ? (published[id]?.bytes ?? 0) : null,
    toolkit: () => null,
  };
}

const ids = (offers: readonly EngineOffer[]) => offers.map((one) => one.id);

describe('the engines each area has', () => {
  test('macOS first in every area, then the downloads', () => {
    for (const area of ENGINE_AREAS) {
      const engines = enginesOf(area);
      // Converting documents has no macOS engine: only its download.
      if (area === 'document') {
        assert.deepEqual(
          engines.map((one) => [one.id, one.kind]),
          [['pandoc', 'download']],
        );
        continue;
      }
      assert.equal(engines[0].id, MACOS, area);
      assert.ok(engines.length >= 2, area);
      assert.ok(
        engines.slice(1).every((one) => one.kind === 'download'),
        area,
      );
    }
    assert.deepEqual(
      enginesOf('speech').map((one) => one.name),
      ['macOS', 'Whisper Small', 'Whisper Large v3 Turbo', 'Whisper Base'],
    );
  });

  test('each tool with two engines has the option first, for its area', () => {
    const tools: [Record<string, unknown>, EngineArea][] = [
      [removeBackground, 'subject'],
      [extractText, 'text'],
      [transcribe, 'speech'],
      [translate, 'translation'],
      [summarize, 'model'],
    ];
    for (const [options, area] of tools) {
      assert.equal(Object.keys(options)[0], 'engine');
      const found = engineOption(options as typeof summarize);
      assert.equal(found?.[1].area, area);
      assert.equal(found?.[1].label, 'Engine');
    }
  });
});

describe('what a tool offers on a Mac', () => {
  test('nothing published: macOS only', () => {
    const offers = engineOffers('speech', 'Transcribe', sources(mac(), [], {}));
    assert.deepEqual(ids(offers), ['macos']);
    assert.equal(offers[0].ready, true);
    assert.equal(offers[0].reason, null);
  });

  test('published: each download with what it would take', () => {
    const offers = engineOffers('speech', 'Transcribe', sources(mac()));
    assert.deepEqual(ids(offers), [
      'macos',
      'whisper-small',
      'whisper-large-v3-turbo',
      'whisper-base',
    ]);
    const small = offers[1];
    assert.equal(small.ready, false);
    assert.equal(small.reason, null);
    assert.deepEqual(
      small.download?.parts.map((one) => one.id),
      ['whisper-cpp', 'whisper-small'],
    );
    assert.equal(small.download?.bytes, 470 * MB);
  });

  test('a part already there for another engine isn’t asked for again', () => {
    const offers = engineOffers(
      'speech',
      'Transcribe',
      sources(mac(), ['whisper-cpp', 'whisper-small']),
    );
    const [, small, large] = offers;
    assert.equal(small.ready, true);
    assert.equal(small.download, null);
    assert.equal(small.onDisk, 470 * MB);
    assert.deepEqual(
      large.download?.parts.map((one) => one.id),
      ['whisper-large-v3-turbo'],
    );
  });

  test('one with a part not published here isn’t offered', () => {
    const { 'whisper-base': _gone, ...rest } = published;
    const offers = engineOffers(
      'speech',
      'Transcribe',
      sources(mac(), [], rest),
    );
    assert.ok(!ids(offers).includes('whisper-base'));
  });

  test('macOS can’t run: offered all the same, with its reason', () => {
    const offers = engineOffers('speech', 'Transcribe', sources(oldMac));
    assert.equal(offers[0].ready, false);
    assert.equal(offers[0].reason?.code, 'macos-too-old');
    assert.match(offers[0].reason?.words ?? '', /Transcribe needs macOS 26/);
  });

  test('FFmpeg comes from the Media toolkit', () => {
    const withToolkit = (installed: number | null, offered: number | null) =>
      engineOffers('media', 'Replace Audio', {
        ...sources(mac()),
        toolkit: (id) => (id === 'media' ? { installed, offered } : null),
      });
    const missing = withToolkit(null, 45 * MB);
    assert.deepEqual(ids(missing), ['macos', 'ffmpeg']);
    assert.equal(missing[1].ready, false);
    assert.equal(missing[1].download?.bytes, 45 * MB);
    const there = withToolkit(52 * MB, 45 * MB)[1];
    assert.equal(there.ready, true);
    assert.equal(there.onDisk, 52 * MB);
    assert.deepEqual(ids(withToolkit(null, null)), ['macos']);
  });

  test('media on macOS waits only on the Mac being known', () => {
    for (const status of ['checking', 'unknown'] as const) {
      const [macos] = engineOffers(
        'media',
        'Replace Audio',
        sources({ status }),
      );
      assert.equal(macos.ready, false);
      assert.equal(macos.reason?.code, status);
    }
    assert.equal(
      engineOffers('media', 'Replace Audio', sources(oldMac))[0].ready,
      true,
    );
  });
});

describe('the engine a tool runs on', () => {
  /** Offers on `state` with `installed`, for Transcribe. */
  const offersOn = (state: MacState, installed: string[] = []) =>
    engineOffers('speech', 'Transcribe', sources(state, installed));

  // Every mix of the Mac (can run, can't, still asking, couldn't ask) and
  // what is downloaded (nothing, one, two).
  const states: [string, MacState][] = [
    ['a Mac that can', mac()],
    ['a Mac too old', oldMac],
    ['a Mac still being asked', { status: 'checking' }],
    ['a Mac that couldn’t be asked', { status: 'unknown' }],
  ];
  const installs: [string, string[]][] = [
    ['nothing downloaded', []],
    ['Whisper Base downloaded', ['whisper-cpp', 'whisper-base']],
    [
      'two downloaded',
      ['whisper-cpp', 'whisper-base', 'whisper-large-v3-turbo'],
    ],
  ];
  const expected: Record<string, string[]> = {
    'a Mac that can': ['macos', 'macos', 'macos'],
    'a Mac too old': ['macos', 'whisper-base', 'whisper-large-v3-turbo'],
    'a Mac still being asked': ['macos', 'macos', 'macos'],
    'a Mac that couldn’t be asked': [
      'macos',
      'whisper-base',
      'whisper-large-v3-turbo',
    ],
  };
  for (const [stateName, state] of states) {
    installs.forEach(([installName, installed], index) => {
      test(`first choice on ${stateName}, ${installName}`, () => {
        assert.equal(
          firstEngine(offersOn(state, installed))?.id,
          expected[stateName][index],
        );
      });
    });
  }

  test('one chosen stays chosen while it can run', () => {
    const offers = offersOn(mac(), ['whisper-cpp', 'whisper-small']);
    assert.equal(resolveEngine(offers, 'whisper-small')?.id, 'whisper-small');
    assert.equal(resolveEngine(offers, 'macos')?.id, 'macos');
    assert.equal(resolveEngine(offers, '')?.id, 'macos');
  });

  test('macOS chosen stays, with its reason, where it can’t run', () => {
    const offer = resolveEngine(offersOn(oldMac), 'macos');
    assert.equal(offer?.id, 'macos');
    assert.equal(offer?.ready, false);
  });

  test('one removed while chosen falls back to macOS, or its reason', () => {
    // Whisper Small was chosen, then removed in Settings.
    assert.equal(resolveEngine(offersOn(mac()), 'whisper-small')?.id, 'macos');
    const old = resolveEngine(offersOn(oldMac), 'whisper-small');
    assert.equal(old?.id, 'macos');
    assert.equal(old?.reason?.code, 'macos-too-old');
    // Unless another is downloaded, which then runs.
    assert.equal(
      resolveEngine(
        offersOn(oldMac, ['whisper-cpp', 'whisper-base']),
        'whisper-small',
      )?.id,
      'whisper-base',
    );
    // One no longer published, never downloaded, the same.
    const unpublished = engineOffers(
      'speech',
      'Transcribe',
      sources(mac(), [], {}),
    );
    assert.equal(resolveEngine(unpublished, 'whisper-small')?.id, 'macos');
  });
});

describe('a run’s engine', () => {
  const offers = engineOffers('speech', 'Transcribe', sources(mac()));

  test('none chosen runs on the first', () => {
    for (const sent of [undefined, '']) {
      const result = engineForRun('speech', offers, sent);
      assert.ok('offer' in result);
      assert.equal(result.offer.id, 'macos');
    }
  });

  test('a forged engine is refused', () => {
    for (const sent of [
      'tesseract', // another area's
      'whisper',
      '../whisper-cli',
      '/usr/bin/whisper-cli',
      42,
      { id: 'macos' },
      'macOS',
    ]) {
      const result = engineForRun('speech', offers, sent);
      assert.ok('problem' in result, String(sent));
      assert.match(result.problem, /can’t be used here/);
    }
  });

  test('macOS that can’t run is refused with its reason', () => {
    const old = engineOffers('speech', 'Transcribe', sources(oldMac));
    const result = engineForRun('speech', old, 'macos');
    assert.ok('problem' in result);
    assert.match(result.problem, /needs macOS 26 or later/);
  });

  test('a download not there gives way, as removing one does', () => {
    const result = engineForRun('speech', offers, 'whisper-small');
    assert.ok('offer' in result);
    assert.equal(result.offer.id, 'macos');
  });

  test('none at all to run on is said', () => {
    const result = engineForRun('speech', [], '');
    assert.ok('problem' in result);
  });
});

describe('the menu’s rows', () => {
  const offers = engineOffers(
    'speech',
    'Transcribe',
    sources(mac(), ['whisper-cpp', 'whisper-small']),
  );

  test('each says what it would take, on its right', () => {
    assert.deepEqual(offers.map(offerState), [
      'On this Mac · no download',
      'Downloaded · 470 MB',
      'Download · 547 MB…',
      'Download · 141 MB…',
    ]);
    assert.equal(
      offerState(engineOffers('model', 'Summarize', sources(mac()))[1]),
      'Download · 2.6 GB…',
    );
  });

  test('macOS, where it can’t run, says why in a few words, greyed', () => {
    const cases: [MacState, EngineArea, string][] = [
      [oldMac, 'speech', 'Needs macOS 26'],
      [oldMac, 'translation', 'Needs macOS 26.4'],
      [
        mac((c) => {
          c.model.availability = 'not-enabled';
        }),
        'model',
        'Apple Intelligence is off',
      ],
      [
        mac((c) => {
          c.model.availability = 'not-eligible';
        }),
        'model',
        'Needs Apple silicon',
      ],
      [
        mac((c) => {
          c.model.availability = 'not-ready';
        }),
        'model',
        'Getting ready',
      ],
      [{ status: 'checking' }, 'text', 'Checking…'],
      [{ status: 'unknown' }, 'text', 'Couldn’t check this Mac'],
    ];
    for (const [state, area, words] of cases) {
      const [macos] = engineOffers(area, 'Tool', sources(state));
      assert.equal(offerState(macos), words, `${area} ${words}`);
      assert.equal(canChoose(macos), false);
    }
  });

  test('those that can run or be downloaded can be chosen', () => {
    assert.ok(offers.every(canChoose));
  });

  test('sizes as people read them', () => {
    assert.equal(engineSize(0), '1 MB');
    assert.equal(engineSize(140 * MB), '140 MB');
    assert.equal(engineSize(999 * MB), '999 MB');
    assert.equal(engineSize(2614 * MB), '2.6 GB');
  });
});

describe('other options, per engine', () => {
  const options = defineOptions({
    engine: engine('media'),
    format: {
      ...select('Format', ['M4A', 'WAV', 'MP3']),
      only: { MP3: ['download'] },
    },
  });
  const macos = { kind: 'macos' as const, name: 'macOS' };
  const ffmpeg = { kind: 'download' as const, name: 'FFmpeg' };

  test('a choice an engine can’t make is greyed with words', () => {
    assert.equal(
      choiceUnavailable(options.format, 'MP3', macos),
      'Not with macOS’s engine',
    );
    assert.equal(choiceUnavailable(options.format, 'MP3', ffmpeg), null);
    assert.equal(choiceUnavailable(options.format, 'M4A', macos), null);
    assert.equal(choiceUnavailable(options.format, 'MP3', null), null);
  });

  test('a run with one is refused in words, never changed', () => {
    const values = { engine: 'macos', format: 'MP3' };
    assert.equal(
      engineChoiceProblem(options, values, macos),
      'MP3 can’t be made with macOS’s engine. Choose another Format.',
    );
    assert.equal(engineChoiceProblem(options, values, ffmpeg), null);
    assert.equal(values.format, 'MP3');
  });
});

describe('the Engine option’s values', () => {
  const options = defineOptions({
    engine: engine('speech'),
    format: select('Format', ['Plain Text', 'SRT']),
  });

  test('starts with none chosen', () => {
    assert.equal(defaultValues(options).engine, '');
  });

  test('takes only an engine of its area, or none', () => {
    const parsed = (value: unknown) => parseValues(options, { engine: value });
    assert.equal(parsed('whisper-small').engine, 'whisper-small');
    assert.equal(parsed('macos').engine, 'macos');
    for (const forged of ['tesseract', '../x', 7, null, 'WHISPER-SMALL']) {
      assert.equal(parsed(forged).engine, '', String(forged));
    }
  });

  test('is named in the summary once a run has chosen one', () => {
    assert.deepEqual(
      summarizeOptions(options, { engine: 'whisper-small', format: 'SRT' }),
      ['Whisper Small', 'SRT'],
    );
    assert.deepEqual(summarizeOptions(options, { engine: '', format: 'SRT' }), [
      'SRT',
    ]);
  });

  test('is remembered, and a new page starts from it', () => {
    assert.equal(rememberable(options, 'engine'), true);
    assert.equal(
      startingValues(options, undefined, { engine: 'whisper-base' }).engine,
      'whisper-base',
    );
    assert.equal(
      startingValues(options, undefined, { engine: 'tesseract' }).engine,
      '',
    );
  });
});

describe('a run of a tool with an Engine option', () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'engines-')));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'talk.wav');
  writeFileSync(input, 'RIFF');

  const options = defineOptions({
    engine: engine('speech'),
    format: {
      ...select('Format', ['Plain Text', 'SRT']),
      only: { SRT: ['download'] },
    },
  });
  const ran: Record<string, unknown>[] = [];
  const handler: ToolHandler<typeof options> = {
    options,
    run: async ({ values }) => {
      ran.push(values);
    },
  };

  function queue(state: MacState, installed: string[] = []) {
    const engines = new Engines({
      tools: [{ id: 'transcribe', name: 'Transcribe', area: 'speech' }],
      mac: () => state,
      run: () => Promise.reject(new Error('not used')),
      part: (id) => published[id] ?? null,
      installed: (id) =>
        installed.includes(id) ? (published[id]?.bytes ?? 0) : null,
    });
    return new ToolQueue({
      handlers: new Map([['transcribe', handler as unknown as ToolHandler]]),
      getFfmpeg: () => null,
      getOutputDir: () => dir,
      // The Mac's reason for the tool as a whole: an engine tool's is its
      // engine's instead.
      macReason: () => ({ code: 'unknown', words: 'held', action: null }),
      engineOffers: (toolId) => engines.offersFor(toolId),
    });
  }
  const request = (values: Record<string, unknown>) => ({
    files: [input],
    links: [],
    values,
  });
  const settled = async () => {
    for (let i = 0; i < 50 && ran.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  test('runs on the first engine, and the handler is told which', async () => {
    ran.length = 0;
    const [job] = queue(mac()).run(
      'transcribe',
      request({ engine: '', format: 'Plain Text' }),
    );
    assert.equal(job.status, 'queued');
    await settled();
    assert.equal(ran[0]?.engine, 'macos');
  });

  test('runs on a downloaded engine where macOS can’t', async () => {
    ran.length = 0;
    queue(oldMac, ['whisper-cpp', 'whisper-small']).run(
      'transcribe',
      request({ engine: 'whisper-small', format: 'SRT' }),
    );
    await settled();
    assert.equal(ran[0]?.engine, 'whisper-small');
  });

  test('refuses a forged engine before anything starts', () => {
    const tools = queue(mac());
    assert.throws(
      () =>
        tools.run('transcribe', request({ engine: '/bin/sh', format: 'SRT' })),
      /That engine can’t be used here/,
    );
    assert.deepEqual(tools.list(), []);
  });

  test('refuses macOS where it can’t run, with its reason', () => {
    const tools = queue(oldMac);
    assert.throws(
      () => tools.run('transcribe', request({ engine: 'macos' })),
      /Transcribe needs macOS 26 or later/,
    );
    assert.deepEqual(tools.list(), []);
  });

  test('refuses a choice the engine can’t make', () => {
    const tools = queue(mac());
    assert.throws(
      () =>
        tools.run('transcribe', request({ engine: 'macos', format: 'SRT' })),
      /SRT can’t be made with macOS’s engine/,
    );
  });

  test('without engines to ask, refuses', () => {
    const tools = new ToolQueue({
      handlers: new Map([['transcribe', handler as unknown as ToolHandler]]),
      getFfmpeg: () => null,
      getOutputDir: () => dir,
    });
    assert.throws(() => tools.run('transcribe', request({ engine: '' })));
  });
});

describe('running work on an engine', () => {
  const sent: string[] = [];
  const fakeRun = ((command: string) => {
    sent.push(command);
    return Promise.resolve({ text: 'Short.' });
  }) as unknown as HelperRun;
  const engines = new Engines({
    tools: [],
    mac: () => mac(),
    run: fakeRun,
  });

  test('macOS’s goes to the helper', async () => {
    const result = await engines.run('model', 'macos', {
      command: 'generate',
      input: {
        instructions: 'Summarize.',
        prompt: 'A long text.',
        maxTokens: 100,
        temperature: 0,
      },
    });
    assert.deepEqual(result, { text: 'Short.' });
    assert.deepEqual(sent, ['generate']);
  });

  test('a downloaded one isn’t there yet', async () => {
    await assert.rejects(
      engines.run('model', 'qwen3.5-4b', {
        command: 'count-tokens',
        input: { text: 'x' },
      }),
      (error: Error) =>
        error instanceof EngineError &&
        error.message === 'Qwen3.5 4B isn’t downloaded yet.',
    );
  });

  test('an unknown engine, or a command not of the area, is refused', async () => {
    sent.length = 0;
    await assert.rejects(
      engines.run('model', '/usr/bin/llama-cli', {
        command: 'count-tokens',
        input: { text: 'x' },
      }),
      EngineError,
    );
    await assert.rejects(
      engines.run('model', 'macos', {
        command: 'lift-subject',
        input: { image: '/a.png', out: '/b.png', crop: false },
      }),
      EngineError,
    );
    assert.deepEqual(sent, []);
  });

  test('an engine has answered a command only once a request of it succeeds', async () => {
    let fails = true;
    const tesseract = (() =>
      Promise.resolve({ pages: [] })) as unknown as HelperRun;
    const some = new Engines({
      tools: [],
      mac: () => mac(),
      run: (() =>
        fails
          ? Promise.reject(new Error('As asked.'))
          : Promise.resolve({ pages: [] })) as unknown as HelperRun,
      downloaded: (id) => (id === 'tesseract' ? tesseract : null),
    });
    const recognize = (engine: string) =>
      some.run('text', engine, {
        command: 'recognize-text',
        input: { images: [], languages: 'auto' },
      });
    const answered = (engine: string) =>
      some.hasAnswered('text', engine, 'recognize-text');
    assert.equal(answered('macos'), false);
    // One that failed hasn't got the engine ready.
    await assert.rejects(recognize('macos'));
    assert.equal(answered('macos'), false);
    fails = false;
    await recognize('macos');
    assert.equal(answered('macos'), true);
    // Each engine gets ready on its own, and only for what it was asked.
    assert.equal(answered('tesseract'), false);
    assert.equal(some.hasAnswered('model', 'macos', 'generate'), false);
    await recognize('tesseract');
    assert.equal(answered('tesseract'), true);
    // One that isn't an engine of the area never has.
    for (const forged of ['', 'whisper-small', '../macos', 'macos ']) {
      assert.equal(answered(forged), false, forged);
    }
    // Another core's engines start anew, and none have while there are none.
    assert.equal(engineHasAnswered('text', 'macos', 'recognize-text'), false);
    setEngines(some);
    try {
      assert.equal(engineHasAnswered('text', 'macos', 'recognize-text'), true);
    } finally {
      setEngines(null);
    }
  });

  test('runEngine goes through the app’s engines, on the fake helper', async () => {
    const fake = path.resolve(__dirname, '../fakes/helper.mjs');
    const runner = new HelperRunner({
      program: () => ({ file: process.execPath, args: [fake] }),
    });
    await assert.rejects(
      runEngine('model', 'macos', {
        command: 'count-tokens',
        input: { text: 'one two three' },
      }),
      /aren’t ready/,
    );
    setEngines(
      new Engines({
        tools: [],
        mac: () => mac(),
        run: (command, request, options) =>
          runner.run(command, request, options),
      }),
    );
    try {
      const counted = await runEngine('model', 'macos', {
        command: 'count-tokens',
        input: { text: 'one two three' },
      });
      assert.equal(typeof counted.tokens, 'number');
    } finally {
      setEngines(null);
      runner.stop();
    }
  });
});

describe('the view a page is given', () => {
  test('each engine tool’s offers, and nothing of paths', () => {
    const engines = new Engines({
      tools: [
        { id: 'transcribe', name: 'Transcribe', area: 'speech' },
        { id: 'summarize', name: 'Summarize', area: 'model' },
      ],
      mac: () => oldMac,
      run: () => Promise.reject(new Error('not used')),
      part: (id) => published[id] ?? null,
      installed: (id) => (id === 'llama-cpp' ? 15 * MB : null),
    });
    const view = engines.view();
    assert.deepEqual(Object.keys(view), ['transcribe', 'summarize']);
    assert.deepEqual(
      view.summarize[1].download?.parts.map((one) => one.id),
      ['qwen3.5-4b'],
    );
    assert.doesNotMatch(JSON.stringify(view), /\/(Users|home|Library)\//);
    assert.deepEqual(engines.offersFor('nothing'), []);
  });
});

describe('remembering the engine chosen', () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'engine-kept-')));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const options = defineOptions({
    engine: engine('speech'),
    format: select('Format', ['Plain Text', 'SRT']),
  });

  test('kept per tool, even when the tool keeps nothing else', () => {
    const settings = new ToolSettings(path.join(dir, 'a.json'), {
      launchOf: () => undefined,
      optionsOf: (id) => (id === 'transcribe' ? options : undefined),
    });
    settings.note('transcribe', { engine: 'whisper-small', format: 'SRT' });
    assert.deepEqual(settings.get('transcribe'), { engine: 'whisper-small' });
    settings.note('transcribe', { engine: 'tesseract' });
    assert.deepEqual(settings.get('transcribe'), { engine: 'whisper-small' });
    settings.flush();
  });

  test('beside what the tool says to keep', () => {
    const settings = new ToolSettings(path.join(dir, 'b.json'), {
      launchOf: () => ({
        kind: 'instant',
        action: 'Transcribe',
        remember: ['format'],
      }),
      optionsOf: () => options,
    });
    settings.note('transcribe', { engine: 'macos', format: 'SRT' });
    assert.deepEqual(settings.get('transcribe'), {
      format: 'SRT',
      engine: 'macos',
    });
    settings.flush();
  });
});
