// SPDX-License-Identifier: GPL-3.0-or-later
// Speak to Type's writing and typing: pieces written while the person still
// speaks, with the vocabulary and language; the words pasted into the app in
// front and the clipboard put back; and each refusal. The engines, the
// clipboard and the screen are fakes: nothing is heard, run or pasted.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';

import type { EngineOffer } from '../../shared/engines';
import type { HelperRequests } from '../../shared/helper/protocol';
import type { PasteContent } from '../../shared/launcher/effects';
import type { OverlayView } from '../../shared/launcher/overlay';
import type { SpeakCapture } from '../../shared/launcher/speakToType';
import type { HelperRunOptions } from '../../src/helper/run';
import {
  pasteKeepingClipboard,
  SPEAK_RESTORE_MS,
  type SpeakPasteboard,
  type SpeakTyped,
  SpeakTypist,
} from '../../src/launcher/features/speakTyping';
import type { PasteboardItems } from '../../src/native/launcher';

const RATE = 16_000;
const ms = (value: number) => (value / 1000) * RATE;
const voice = (length: number) => new Int16Array(ms(length)).fill(3000);
const room = (length: number) => new Int16Array(ms(length)).fill(30);
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A clipboard as macOS keeps one: items, and a count that rises. */
class FakeBoard implements SpeakPasteboard {
  items: PasteboardItems = [
    [
      ['public.rtf', Buffer.from('{\\rtf1 bold}')],
      ['public.utf8-plain-text', Buffer.from('copied before')],
    ],
  ];
  count = 10;
  ready = true;
  pastes = true;
  readable = true;
  pasted: string[] = [];
  holds: boolean[] = [];
  waits: number[] = [];
  /** Something the person copies while the app takes the paste. */
  copiedMeanwhile = false;
  pasteReady() {
    return this.ready;
  }
  async paste(content: PasteContent) {
    if (!('text' in content)) throw new Error('only text is pasted');
    this.put(content.text);
    if (!this.pastes) return false;
    this.pasted.push(content.text);
    return true;
  }
  async copy(text: string) {
    this.put(text);
  }
  read() {
    return this.readable ? this.items : null;
  }
  write(items: PasteboardItems) {
    this.items = items;
    this.count += 1;
  }
  changeCount() {
    return this.count;
  }
  hold(on: boolean) {
    this.holds.push(on);
  }
  text() {
    const found = this.items[0]?.find(
      ([type]) => type === 'public.utf8-plain-text',
    );
    return found ? found[1].toString() : '';
  }
  put(text: string) {
    this.items = [[['public.utf8-plain-text', Buffer.from(text)]]];
    this.count += 1;
  }
  wait = async (delay: number) => {
    this.waits.push(delay);
    if (this.copiedMeanwhile) this.put('copied meanwhile');
  };
}

describe('pasting, and putting the clipboard back', () => {
  test('pasted, then what was there is put back whole, and history keeps neither', async () => {
    const board = new FakeBoard();
    const before = board.items;
    assert.equal(
      await pasteKeepingClipboard(board, 'hello there', board.wait),
      'typed',
    );
    assert.deepEqual(board.pasted, ['hello there']);
    assert.deepEqual(board.waits, [SPEAK_RESTORE_MS]);
    assert.equal(board.items, before);
    assert.deepEqual(board.holds, [true, false]);
  });

  test('something copied meanwhile is left as it is', async () => {
    const board = new FakeBoard();
    board.copiedMeanwhile = true;
    await pasteKeepingClipboard(board, 'hello', board.wait);
    assert.equal(board.text(), 'copied meanwhile');
  });

  test('a clipboard too big to read is left with the words', async () => {
    const board = new FakeBoard();
    board.readable = false;
    assert.equal(await pasteKeepingClipboard(board, 'hi', board.wait), 'typed');
    assert.equal(board.text(), 'hi');
  });

  test('without Accessibility, or in a password field, the words are only copied', async () => {
    const board = new FakeBoard();
    board.ready = false;
    assert.equal(
      await pasteKeepingClipboard(board, 'hi', board.wait),
      'copied-secure',
    );
    assert.deepEqual(board.pasted, []);
    assert.equal(board.text(), 'hi');
    assert.deepEqual(board.holds, []);
  });

  test('a paste that didn’t happen leaves the words for ⌘V', async () => {
    const board = new FakeBoard();
    board.pastes = false;
    assert.equal(
      await pasteKeepingClipboard(board, 'hi', board.wait),
      'copied',
    );
    assert.equal(board.text(), 'hi');
    assert.deepEqual(board.waits, []);
    assert.deepEqual(board.holds, [true, false]);
  });

  test('history is let go of even when the paste fails outright', async () => {
    const board = new FakeBoard();
    board.paste = async () => {
      throw new Error('the screen went');
    };
    await assert.rejects(pasteKeepingClipboard(board, 'hi', board.wait));
    assert.deepEqual(board.holds, [true, false]);
  });
});

const offer = (id: string, ready = true, name = id): EngineOffer => ({
  id,
  kind: id === 'macos' ? 'macos' : 'download',
  area: 'speech',
  name,
  ready,
  reason: null,
  download: null,
  onDisk: null,
  ...(id !== 'macos' && { languages: ['en', 'fr'] }),
});

/** An engine that answers the nth piece written with the nth of
 *  `answers`, once its gate opens: two goes' pieces may reach it in either
 *  order. */
class FakeEngines {
  offered: EngineOffer[] = [offer('whisper-base', true, 'Whisper Base')];
  runs: {
    id: string;
    request: HelperRequests['transcribe'];
    seconds: number | undefined;
    wav: string;
    signal: AbortSignal | undefined;
  }[] = [];
  answers: string[] = [];
  fail = false;
  gates: (() => void)[] = [];
  gated = false;
  offers() {
    return this.offered;
  }
  async transcribe(
    id: string,
    request: HelperRequests['transcribe'],
    options: HelperRunOptions,
  ) {
    const wav = readFileSync(request.audio).subarray(0, 4).toString();
    this.runs.push({
      id,
      request,
      seconds: options.inputSeconds,
      wav,
      signal: options.signal,
    });
    const nth = Number(/piece-(\d+)\.wav$/.exec(request.audio)?.[1]);
    const answer = this.answers[nth - 1] ?? '';
    if (this.gated) {
      await new Promise<void>((resolve, reject) => {
        this.gates[nth - 1] = resolve;
        options.signal?.addEventListener('abort', () =>
          reject(new Error('Cancelled.')),
        );
      });
    }
    if (this.fail) throw new Error('Whisper Base took too long.');
    for (const text of answer.split('|')) {
      options.onSegment?.({ start: 0, end: 1, text });
    }
    return { language: 'en', seconds: 1 };
  }
}

const folders: string[] = [];
afterEach(async () => {
  for (const one of folders.splice(0)) {
    await rm(one, { recursive: true, force: true });
  }
});

async function setUp() {
  const root = realpathSync(await mkdtemp(path.join(tmpdir(), 'speak-')));
  folders.push(root);
  const engines = new FakeEngines();
  const board = new FakeBoard();
  const overlays: OverlayView[] = [];
  const hidden: string[] = [];
  const typed: SpeakTyped[] = [];
  const settings = { engine: null as string | null, vocabulary: ['Offlane'] };
  let listening = false;
  const typist = new SpeakTypist({
    engines,
    settings: () => settings,
    locale: () => 'en_GB',
    pasteboard: board,
    frontApp: () => ({ bundleId: 'com.apple.TextEdit', name: 'TextEdit' }),
    nameOf: () => null,
    overlay: (view) => {
      overlays.push(view);
      return true;
    },
    hideOverlay: (id) => hidden.push(id),
    listening: () => listening,
    typed: (said) => typed.push(said),
    tmpdir: () => root,
    wait: board.wait,
    log: () => {},
  });
  const files = () =>
    readdirSync(root).flatMap((folder) => readdirSync(path.join(root, folder)));
  return {
    root,
    engines,
    board,
    overlays,
    hidden,
    typed,
    settings,
    typist,
    files,
    setListening: (on: boolean) => {
      listening = on;
    },
  };
}

const capture = (heard: number, at = 1000): SpeakCapture => ({
  samples: new Int16Array(0),
  rate: RATE,
  ms: heard,
  app: 'com.apple.TextEdit',
  device: null,
  at,
});

/** Waits for the typist to write and type, as files are written and
 *  removed: until `ready`, or, with none, a while in which nothing more
 *  happens. */
const done = async (ready?: () => boolean) => {
  const until = Date.now() + 5000;
  if (!ready) {
    for (let i = 0; i < 10; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return;
  }
  while (!ready()) {
    assert.ok(Date.now() < until, 'it never got there');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await settle();
};

const title = (view: OverlayView | undefined) =>
  view?.content.kind === 'hud' ? view.content.title : null;

describe('writing what was heard, and typing it', () => {
  test('a piece is written while the person still speaks, and the rest once they stop', async () => {
    const { engines, board, typed, typist, files, overlays } = await setUp();
    engines.answers = ['We should meet on Tuesday.', 'At ten.'];
    const go = typist.begin();
    assert.ok(go);
    go.hear(voice(5000));
    go.hear(room(600));
    await done(() => engines.runs.length === 1 && files().length === 0);
    // Written before the key came up, and its sound file removed.
    assert.equal(engines.runs.length, 1);
    assert.equal(engines.runs[0].wav, 'RIFF');
    assert.deepEqual(files(), []);
    assert.deepEqual(board.pasted, []);
    go.hear(voice(1000));
    go.done(capture(6600));
    assert.equal(title(overlays.at(-1)), 'Writing');
    await done(() => typed.length === 1);
    assert.equal(engines.runs.length, 2);
    assert.deepEqual(board.pasted, ['We should meet on Tuesday. At ten.']);
    // The clipboard holds what it held.
    assert.equal(board.text(), 'copied before');
    assert.deepEqual(typed, [
      {
        text: 'We should meet on Tuesday. At ten.',
        app: { bundleId: 'com.apple.TextEdit', name: 'TextEdit' },
        at: 1000,
        ms: 6600,
        engine: 'Whisper Base',
      },
    ]);
    assert.deepEqual(files(), []);
  });

  test('each piece goes with the vocabulary and the Mac’s language', async () => {
    const { engines, typist, settings } = await setUp();
    settings.vocabulary = ['Offlane', ' offlane ', 'Siobhán'];
    engines.answers = ['Hello.'];
    const go = typist.begin();
    go?.hear(voice(1000));
    go?.done(capture(1000));
    await done(() => engines.runs.length === 1);
    assert.deepEqual(engines.runs[0].request.vocabulary, [
      'Offlane',
      'Siobhán',
    ]);
    assert.equal(engines.runs[0].request.language, 'en-GB');
    assert.equal(engines.runs[0].id, 'whisper-base');
    // How long the piece is, for how long the engine may take.
    assert.equal(engines.runs[0].seconds, 1);
  });

  test('no vocabulary, none is sent', async () => {
    const { engines, typist, settings } = await setUp();
    settings.vocabulary = [];
    const go = typist.begin();
    go?.hear(voice(1000));
    go?.done(capture(1000));
    await done(() => engines.runs.length === 1);
    assert.equal('vocabulary' in engines.runs[0].request, false);
  });

  test('pieces cut without a pause give their shared words once', async () => {
    const { engines, board, typist } = await setUp();
    engines.answers = ['and the plan is to ship it on', 'it on Friday.'];
    const go = typist.begin();
    go?.hear(voice(27_000));
    go?.done(capture(27_000));
    await done(() => board.pasted.length === 1);
    assert.deepEqual(board.pasted, ['and the plan is to ship it on Friday.']);
  });

  test('with no engine that can run, nothing is begun', async () => {
    const { engines, typist } = await setUp();
    engines.offered = [offer('macos', false), offer('whisper-base', false)];
    assert.equal(typist.begin(), null);
    assert.equal(typist.engineName(), null);
  });

  test('the engine chosen writes, while it can', async () => {
    const { engines, typist, settings } = await setUp();
    engines.offered = [
      offer('macos', true, 'macOS'),
      offer('whisper-small', true, 'Whisper Small'),
    ];
    assert.equal(typist.engineName(), 'macOS');
    settings.engine = 'whisper-small';
    assert.equal(typist.engineName(), 'Whisper Small');
  });

  test('silence alone is never sent, and says nothing was heard', async () => {
    const { engines, board, typist, overlays } = await setUp();
    const go = typist.begin();
    go?.hear(room(2000));
    go?.done(capture(2000));
    await done();
    assert.equal(engines.runs.length, 0);
    assert.deepEqual(board.pasted, []);
    assert.equal(title(overlays.at(-1)), 'Nothing Heard');
  });

  test('an engine that fails types nothing, and says so', async () => {
    const { engines, board, typist, overlays, files } = await setUp();
    engines.fail = true;
    const go = typist.begin();
    go?.hear(voice(1000));
    go?.done(capture(1000));
    await done(() => title(overlays.at(-1)) !== 'Writing');
    assert.deepEqual(board.pasted, []);
    assert.equal(title(overlays.at(-1)), 'Couldn’t Write That');
    assert.equal(board.text(), 'copied before');
    assert.deepEqual(files(), []);
  });

  test('cancelled while it is written: the engine is stopped and nothing is typed', async () => {
    const { engines, board, typist, hidden, files } = await setUp();
    engines.gated = true;
    const go = typist.begin();
    go?.hear(voice(1000));
    go?.done(capture(1000));
    await done(() => engines.runs.length === 1);
    go?.cancel();
    await done(() => hidden.length === 1 && files().length === 0);
    assert.equal(engines.runs[0].signal?.aborted, true);
    assert.deepEqual(board.pasted, []);
    assert.deepEqual(hidden, ['speak-to-type']);
    assert.deepEqual(files(), []);
  });

  test('turned off, nothing still being written is typed, and no sound is left', async () => {
    const { root, engines, board, typist } = await setUp();
    engines.gated = true;
    const go = typist.begin();
    go?.hear(voice(1000));
    go?.done(capture(1000));
    await done(() => engines.runs.length === 1);
    typist.cancelAll();
    engines.gates.forEach((open) => open());
    await done(() => readdirSync(root).length === 0);
    assert.deepEqual(board.pasted, []);
    // A go after makes its folder again.
    engines.gated = false;
    engines.answers = ['', 'again'];
    const next = typist.begin();
    next?.hear(voice(1000));
    next?.done(capture(1000));
    await done(() => board.pasted.length === 1);
    assert.deepEqual(board.pasted, ['again']);
  });

  test('two goes are typed in the order they were said', async () => {
    const { engines, board, typist } = await setUp();
    engines.gated = true;
    engines.answers = ['first', 'second'];
    const one = typist.begin();
    one?.hear(voice(1000));
    one?.done(capture(1000));
    const two = typist.begin();
    two?.hear(voice(1000));
    two?.done(capture(1000, 5000));
    await done(() => engines.runs.length === 2);
    assert.equal(engines.gates.length, 2);
    // The second is written first, and still waits for the first.
    engines.gates[1]();
    await done();
    assert.deepEqual(board.pasted, []);
    engines.gates[0]();
    await done(() => board.pasted.length === 2);
    assert.deepEqual(board.pasted, ['first', 'second']);
  });

  test('a new go listening keeps its HUD', async () => {
    const { engines, board, typist, overlays, hidden, setListening } =
      await setUp();
    engines.answers = ['hello'];
    const go = typist.begin();
    go?.hear(voice(1000));
    setListening(true);
    go?.done(capture(1000));
    await done(() => board.pasted.length === 1);
    assert.equal(overlays.length, 0);
    assert.deepEqual(hidden, []);
  });

  test('pasting not allowed leaves the words on the clipboard, with a note', async () => {
    const { engines, board, typist, overlays, typed } = await setUp();
    board.ready = false;
    engines.answers = ['hello'];
    const go = typist.begin();
    go?.hear(voice(1000));
    go?.done(capture(1000));
    await done(() => typed.length === 1);
    assert.equal(board.text(), 'hello');
    assert.equal(title(overlays.at(-1)), 'Copied');
    assert.equal(typed.length, 1);
  });

  test('stopping removes its folder', async () => {
    const { root, engines, typist, typed } = await setUp();
    engines.answers = ['hello'];
    const go = typist.begin();
    go?.hear(voice(1000));
    go?.done(capture(1000));
    await done(() => typed.length === 1);
    assert.equal(readdirSync(root).length, 1);
    await typist.stop();
    assert.deepEqual(readdirSync(root), []);
  });
});
