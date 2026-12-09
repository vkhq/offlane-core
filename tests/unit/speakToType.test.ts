// SPDX-License-Identifier: GPL-3.0-or-later
// Speak to Type's capture and key: the pure rules (the key, holding and
// tapping, the buffer of what is heard, the level, Settings' line), and the
// feature on a real input monitor with a fake tap and a fake helper. No
// microphone is heard, no event tap is made and no permission is asked
// for.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type {
  CaptureLine,
  MicrophoneAccess,
} from '../../shared/helper/protocol';
import { CAPTURE_CHUNK_MAX } from '../../shared/helper/protocol';
import type { InputRules } from '../../shared/input/rules';
import type { LauncherSound } from '../../shared/launcher/effects';
import type { OverlayView } from '../../shared/launcher/overlay';
import {
  CaptureBuffer,
  chunkDb,
  isMicrophoneUid,
  isSpeakKey,
  LEVEL_FLOOR_DB,
  meterOfDb,
  meterStep,
  SPEAK_IDLE,
  SPEAK_KEY_DEFAULT,
  SPEAK_KEY_FALLBACK,
  SPEAK_MOST_MISSING,
  SPEAK_MOST_MS,
  type SpeakCapture,
  type SpeakMachine,
  speakKeyOf,
  speakStatus,
  speakStep,
  speakStrokeOf,
} from '../../shared/launcher/speakToType';
import { HelperError } from '../../src/helper/run';
import type { FinishingWatch, WatchListener } from '../../src/helper/watch';
import { InputMonitor, type InputTap } from '../../src/input/monitor';
import {
  samplesOf,
  type SpeakHelper,
  type SpeakSettings,
  SpeakToType,
  type SpeakToTypeDeps,
} from '../../src/launcher/features/speakToType';

describe('the key', () => {
  test('an accelerator becomes the key code and modifiers it names', () => {
    assert.deepEqual(speakStrokeOf('Alt+Space'), { key: 49, mods: ['opt'] });
    assert.deepEqual(speakStrokeOf('Alt+Shift+Space'), {
      key: 49,
      mods: ['opt', 'shift'],
    });
    assert.deepEqual(speakStrokeOf('Command+Control+K'), {
      key: 40,
      mods: ['cmd', 'ctrl'],
    });
    // A function key may stand alone.
    assert.deepEqual(speakStrokeOf('F5'), { key: 96, mods: [] });
    assert.deepEqual(speakStrokeOf('Control+Alt+Return'), {
      key: 36,
      mods: ['ctrl', 'opt'],
    });
  });

  test('a key that isn’t a hotkey, or a Mac hasn’t, is refused', () => {
    for (const bad of ['Shift+A', 'A', 'F21', 'Alt+F24', '', 'Alt+', 7, null]) {
      assert.equal(speakStrokeOf(bad), null, String(bad));
      assert.equal(isSpeakKey(bad), false, String(bad));
    }
  });

  test('⌥Space unless the launcher opens with it', () => {
    assert.equal(speakKeyOf(null, 'Alt+Space'), SPEAK_KEY_FALLBACK);
    assert.equal(speakKeyOf(null, 'Control+Alt+Space'), SPEAK_KEY_DEFAULT);
    assert.equal(speakKeyOf('F6', 'Alt+Space'), 'F6');
  });

  test('a microphone’s uid is any short plain text', () => {
    assert.equal(isMicrophoneUid('BuiltInMicrophoneDevice'), true);
    for (const bad of ['', 'a\nb', 'x'.repeat(513), 3, null]) {
      assert.equal(isMicrophoneUid(bad), false, String(bad));
    }
  });
});

/** Runs events through the machine from idle, giving each action. */
function run(
  events: Parameters<typeof speakStep>[1][],
  from: SpeakMachine = SPEAK_IDLE,
) {
  let machine = from;
  const actions: string[] = [];
  for (const event of events) {
    const next = speakStep(machine, event);
    machine = next.machine;
    actions.push(next.action);
  }
  return { machine, actions };
}

describe('holding and tapping', () => {
  test('held, it listens until the key comes up', () => {
    const { machine, actions } = run([
      { type: 'down', at: 1000 },
      { type: 'up', at: 2500 },
    ]);
    assert.deepEqual(actions, ['start', 'finish']);
    assert.equal(machine.phase, 'idle');
  });

  test('tapped, it listens until the key is pressed again', () => {
    const { machine, actions } = run([
      { type: 'down', at: 1000 },
      { type: 'up', at: 1100 },
      { type: 'down', at: 5000 },
      { type: 'up', at: 5100 },
    ]);
    assert.deepEqual(actions, ['start', 'none', 'finish', 'none']);
    assert.equal(machine.phase, 'idle');
  });

  test('let go just at the tap’s time is a hold', () => {
    const { actions } = run([
      { type: 'down', at: 0 },
      { type: 'up', at: 300 },
    ]);
    assert.deepEqual(actions, ['start', 'finish']);
  });

  test('a clock that went back counts as a tap', () => {
    const { machine } = run([
      { type: 'down', at: 5000 },
      { type: 'up', at: 1000 },
    ]);
    assert.equal(machine.phase, 'latched');
  });

  test('cancelled while held, the key’s coming up does nothing', () => {
    const { machine, actions } = run([
      { type: 'down', at: 0 },
      { type: 'cancel' },
      { type: 'up', at: 2000 },
    ]);
    assert.deepEqual(actions, ['start', 'cancel', 'none']);
    assert.equal(machine.phase, 'idle');
  });

  test('cancelled after a tap, it is idle at once', () => {
    const { machine, actions } = run([
      { type: 'down', at: 0 },
      { type: 'up', at: 50 },
      { type: 'cancel' },
    ]);
    assert.deepEqual(actions, ['start', 'none', 'cancel']);
    assert.equal(machine.phase, 'idle');
  });

  test('full, it finishes, held or tapped', () => {
    const held = run([{ type: 'down', at: 0 }, { type: 'full' }]);
    assert.deepEqual(held.actions, ['start', 'finish']);
    assert.equal(held.machine.phase, 'closing');
    const tapped = run([
      { type: 'down', at: 0 },
      { type: 'up', at: 10 },
      { type: 'full' },
    ]);
    assert.deepEqual(tapped.actions, ['start', 'none', 'finish']);
    assert.equal(tapped.machine.phase, 'idle');
  });

  test('a press while closing starts afresh, as its coming up was missed', () => {
    const { machine, actions } = run([{ type: 'down', at: 9000 }], {
      phase: 'closing',
    });
    assert.deepEqual(actions, ['start']);
    assert.equal(machine.phase, 'held');
  });

  test('nothing happens idle but a press', () => {
    assert.deepEqual(
      run([{ type: 'up', at: 0 }, { type: 'cancel' }, { type: 'full' }])
        .actions,
      ['none', 'none', 'none'],
    );
  });
});

const chunk = (length: number, value = 1000) =>
  new Int16Array(length).fill(value);

describe('what is heard', () => {
  test('chunks are kept in order, and taken as one', () => {
    const buffer = new CaptureBuffer();
    assert.equal(buffer.push(0, new Int16Array([1, 2])), 'kept');
    assert.equal(buffer.push(1, new Int16Array([3])), 'kept');
    assert.deepEqual([...buffer.take()], [1, 2, 3]);
    assert.equal(buffer.samples, 3);
    assert.deepEqual([...(buffer.latest() ?? [])], [3]);
  });

  test('a chunk again, or out of order, is refused', () => {
    const buffer = new CaptureBuffer();
    buffer.push(0, chunk(4));
    buffer.push(1, chunk(4));
    assert.equal(buffer.push(1, chunk(4)), 'refused');
    assert.equal(buffer.push(0, chunk(4)), 'refused');
    assert.equal(buffer.push(-1, chunk(4)), 'refused');
    assert.equal(buffer.samples, 8);
  });

  test('empty and overlong chunks are refused', () => {
    const buffer = new CaptureBuffer();
    assert.equal(buffer.push(0, new Int16Array(0)), 'refused');
    assert.equal(buffer.push(0, chunk(CAPTURE_CHUNK_MAX + 1)), 'refused');
    assert.equal(buffer.push(0, chunk(CAPTURE_CHUNK_MAX)), 'kept');
  });

  test('lines missing between are silence, so times stay right', () => {
    const buffer = new CaptureBuffer();
    buffer.push(0, chunk(2, 5));
    assert.equal(buffer.push(3, chunk(2, 7)), 'kept');
    assert.deepEqual([...buffer.take()], [5, 5, 0, 0, 0, 0, 7, 7]);
    assert.equal(buffer.missing, 2);
  });

  test('too many missing is a capture gone wrong', () => {
    const buffer = new CaptureBuffer();
    buffer.push(0, chunk(2));
    assert.equal(buffer.push(SPEAK_MOST_MISSING + 2, chunk(2)), 'refused');
  });

  test('it keeps no more than it may, and says when it is full', () => {
    const buffer = new CaptureBuffer(5);
    assert.equal(buffer.push(0, chunk(3, 1)), 'kept');
    assert.equal(buffer.push(1, chunk(3, 2)), 'full');
    assert.equal(buffer.full, true);
    assert.deepEqual([...buffer.take()], [1, 1, 1, 2, 2]);
    assert.equal(buffer.push(2, chunk(3)), 'full');
    assert.equal(buffer.samples, 5);
  });

  test('its length in time, at 16 kHz', () => {
    const buffer = new CaptureBuffer();
    buffer.push(0, chunk(1600));
    assert.equal(buffer.ms, 100);
  });

  test('samples from base64 are little-endian 16-bit', () => {
    const bytes = Buffer.alloc(6);
    [1, -2, 32767].forEach((v, i) => bytes.writeInt16LE(v, i * 2));
    assert.deepEqual([...samplesOf(bytes.toString('base64'))], [1, -2, 32767]);
  });
});

describe('the level', () => {
  test('silence is the floor, and full scale is the top', () => {
    assert.equal(chunkDb(new Int16Array(160)), LEVEL_FLOOR_DB);
    assert.equal(chunkDb(new Int16Array(0)), LEVEL_FLOOR_DB);
    assert.equal(meterOfDb(chunkDb(new Int16Array(160))), 0);
    const loud = new Int16Array(160).map((_, i) => (i % 2 ? 32767 : -32768));
    assert.ok(chunkDb(loud) > -0.01);
    assert.equal(meterOfDb(chunkDb(loud)), 100);
    // A tenth of full scale is 20 dB down: two thirds of the meter.
    assert.equal(meterOfDb(chunkDb(chunk(160, 3277))), 67);
  });

  test('the meter rises at once, and falls slowly', () => {
    assert.equal(meterStep(10, 80, 100), 80);
    assert.equal(meterStep(80, 0, 100), 65);
    assert.equal(meterStep(80, 70, 100), 70);
    assert.equal(meterStep(80, 0, 10_000), 0);
    assert.equal(meterStep(80, 0, -50), 80);
    assert.equal(meterOfDb(Number.NaN), 0);
  });
});

describe('Settings’ line', () => {
  const facts = {
    tap: true,
    helper: true,
    access: { listen: true, post: true },
    microphone: 'allowed' as MicrophoneAccess,
    key: 'Alt+Space',
    launcherHotkey: 'Control+Alt+Space',
    taken: false,
    engine: 'Whisper Base' as string | null,
  };

  test('all there, nothing is missing', () => {
    assert.deepEqual(speakStatus(facts), {
      available: true,
      key: 'Alt+Space',
      keyLabel: '⌥Space',
      missing: [],
      engine: 'Whisper Base',
    });
  });

  test('the engine that writes is named, or none', () => {
    assert.equal(speakStatus({ ...facts, engine: null }).engine, null);
  });

  test('each permission missing is named, with the microphone once known', () => {
    assert.deepEqual(
      speakStatus({
        ...facts,
        access: { listen: false, post: false },
        microphone: 'denied',
      }).missing,
      ['input-monitoring', 'accessibility', 'microphone'],
    );
    assert.deepEqual(speakStatus({ ...facts, microphone: null }).missing, []);
  });

  test('no tap or no helper is not available, and nothing is named missing', () => {
    const none = {
      access: { listen: false, post: false },
      microphone: 'denied' as const,
    };
    assert.deepEqual(speakStatus({ ...facts, ...none, tap: false }), {
      available: false,
      key: 'Alt+Space',
      keyLabel: '⌥Space',
      missing: ['microphone'],
      engine: 'Whisper Base',
    });
    assert.deepEqual(
      speakStatus({ ...facts, ...none, helper: false }).missing,
      ['input-monitoring', 'accessibility'],
    );
  });

  test('the launcher’s key, or one another feature has, is a problem', () => {
    assert.equal(
      speakStatus({ ...facts, launcherHotkey: 'Alt+Space' }).problem,
      '⌥Space opens the launcher. Choose another key.',
    );
    assert.equal(
      speakStatus({ ...facts, taken: true }).problem,
      '⌥Space is used by another feature. Choose another key.',
    );
  });
});

// ---- The feature

class FakeTap implements InputTap {
  access = { listen: true, post: true };
  asked: string[] = [];
  rules: InputRules | null = null;
  report: ((report: unknown) => void) | null = null;
  inputAccess() {
    return { ...this.access };
  }
  askInputAccess(what: 'listen' | 'post') {
    this.asked.push(what);
    return this.access[what];
  }
  startInputTap(rules: string, report: (report: unknown) => void) {
    this.rules = JSON.parse(rules) as InputRules;
    this.report = report;
    return true;
  }
  setInputRules(rules: string) {
    if (!this.report) return false;
    this.rules = JSON.parse(rules) as InputRules;
    return true;
  }
  stopInputTap() {
    this.rules = null;
    this.report = null;
  }
  /** The key pressed in an app. */
  press(kind: 'down' | 'up', at: number, id = 'speak-to-type/key') {
    this.report?.({ kind, id, app: 'com.apple.TextEdit', at });
  }
}

/** A capture the test drives: lines go in by hand, and finishing writes
 *  `tail` first, as the helper does. */
class FakeCapture implements FinishingWatch {
  stopped = false;
  finished = false;
  tail: CaptureLine[] = [];
  private seq = 0;
  constructor(
    readonly device: string | null,
    readonly listener: WatchListener<'capture-microphone'>,
  ) {}
  started(device = this.device ?? 'BuiltInMic') {
    this.listener.onState({ type: 'started', device, name: 'Mic' });
  }
  audio(samples: Int16Array) {
    this.listener.onState({
      type: 'audio',
      seq: this.seq++,
      samples: Buffer.from(samples.buffer).toString('base64'),
    });
  }
  stop() {
    this.stopped = true;
  }
  async finish() {
    this.finished = true;
    await Promise.resolve();
    for (const line of this.tail) this.listener.onState(line);
  }
}

class FakeHelper implements SpeakHelper {
  access_: MicrophoneAccess = 'allowed';
  asks: boolean[] = [];
  captures: FakeCapture[] = [];
  async access(ask: boolean) {
    this.asks.push(ask);
    return this.access_;
  }
  capture(
    device: string | null,
    listener: WatchListener<'capture-microphone'>,
  ) {
    const capture = new FakeCapture(device, listener);
    this.captures.push(capture);
    return capture;
  }
  async microphones() {
    return [{ uid: 'BuiltInMic', name: 'MacBook Microphone' }];
  }
  get last() {
    const last = this.captures.at(-1);
    assert.ok(last, 'nothing was captured');
    return last;
  }
}

function setUp(
  options: {
    settings?: Partial<SpeakSettings>;
    helper?: FakeHelper | null;
    tap?: FakeTap;
    typist?: SpeakToTypeDeps['typist'];
  } = {},
) {
  const tap = options.tap ?? new FakeTap();
  const monitor = new InputMonitor({ tap: () => tap, log: () => {} });
  const helper =
    options.helper === undefined ? new FakeHelper() : options.helper;
  const settings: SpeakSettings = {
    on: true,
    key: null,
    microphone: null,
    launcherHotkey: 'Control+Alt+Space',
    ...options.settings,
  };
  const overlays: OverlayView[] = [];
  const hidden: string[] = [];
  const heard: SpeakCapture[] = [];
  const limits: (() => void)[] = [];
  const sounds: LauncherSound[] = [];
  let now = 0;
  let active = true;
  const speak = new SpeakToType({
    monitor,
    helper: () => helper,
    settings: () => settings,
    active: () => active,
    overlay: (view) => {
      overlays.push(view);
      return true;
    },
    hideOverlay: (id) => hidden.push(id),
    sound: (sound) => sounds.push(sound),
    heard: (capture) => heard.push(capture),
    later: (fn) => {
      limits.push(fn);
      return () => {
        const at = limits.indexOf(fn);
        if (at >= 0) limits.splice(at, 1);
      };
    },
    now: () => now,
    log: () => {},
    ...(options.typist && { typist: options.typist }),
  });
  speak.sync();
  return {
    speak,
    tap,
    monitor,
    helper: helper as FakeHelper,
    settings,
    overlays,
    hidden,
    heard,
    limits,
    sounds,
    tick: (ms: number) => {
      now += ms;
    },
    setActive: (on: boolean) => {
      active = on;
    },
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
const lastOverlay = (overlays: OverlayView[]) => {
  const view = overlays.at(-1);
  assert.ok(view);
  return view;
};

describe('Speak to Type', () => {
  test('on, it takes its key from the apps, and nothing else', () => {
    const { tap } = setUp();
    assert.deepEqual(tap.rules?.swallow, [
      { id: 'speak-to-type/key', key: 49, mods: ['opt'] },
    ]);
    assert.deepEqual(tap.rules?.keys, []);
  });

  test('while the launcher opens with ⌥Space, it listens for ⌥⇧Space', () => {
    const { tap } = setUp({ settings: { launcherHotkey: 'Alt+Space' } });
    assert.deepEqual(tap.rules?.swallow, [
      { id: 'speak-to-type/key', key: 49, mods: ['opt', 'shift'] },
    ]);
  });

  test('a key chosen that the launcher opens with isn’t taken', () => {
    const { tap, speak } = setUp({
      settings: { key: 'Alt+L', launcherHotkey: 'Alt+L' },
    });
    assert.equal(tap.rules, null);
    assert.equal(
      speak.status().problem,
      '⌥L opens the launcher. Choose another key.',
    );
  });

  test('off, or with the launcher off, no key is taken', () => {
    const off = setUp({ settings: { on: false } });
    assert.equal(off.tap.rules, null);
    const { tap, speak, setActive } = setUp();
    setActive(false);
    speak.sync();
    assert.equal(tap.rules, null);
  });

  test('nothing is asked for until it is turned on', async () => {
    const tap = new FakeTap();
    tap.access = { listen: false, post: false };
    const { helper, speak } = setUp({ tap });
    speak.sync();
    assert.deepEqual(tap.asked, []);
    assert.deepEqual(helper.asks, []);
    // Nor is the tap started without what it needs.
    assert.equal(tap.rules, null);
    await speak.turningOn();
    assert.deepEqual(tap.asked, ['listen', 'post']);
    assert.deepEqual(helper.asks, [true]);
  });

  test('turned on with everything allowed, nothing more is asked', async () => {
    const { tap, helper, speak } = setUp();
    await speak.turningOn();
    assert.deepEqual(tap.asked, []);
    // The microphone is asked of the helper, which asks the person only
    // if they never were.
    assert.deepEqual(helper.asks, [true]);
    await speak.refresh();
    assert.deepEqual(helper.asks, [true, false]);
  });

  test('held: it hears the microphone chosen, shows the level, and hands on what was said', async () => {
    const { tap, helper, overlays, hidden, heard, tick } = setUp({
      settings: { microphone: 'USBMic' },
    });
    tap.press('down', 1000);
    const capture = helper.last;
    assert.equal(capture.device, 'USBMic');
    // ⎋ now cancels.
    assert.deepEqual(
      tap.rules?.swallow.map((rule) => rule.id),
      ['speak-to-type/key', 'speak-to-type/cancel'],
    );
    const first = lastOverlay(overlays);
    assert.equal(first.content.kind, 'hud');
    assert.equal(
      first.content.kind === 'hud' && first.content.title,
      'Listening',
    );
    assert.equal(first.clickThrough, true);
    capture.started('USBMic');
    tick(100);
    capture.audio(chunk(1600, 3277));
    const level = lastOverlay(overlays);
    assert.equal(level.content.kind === 'hud' && level.content.progress, 67);
    tick(100);
    capture.audio(chunk(1600, 5));
    capture.tail = [
      {
        type: 'audio',
        seq: 2,
        samples: Buffer.from(chunk(1600, 9).buffer).toString('base64'),
      },
    ];
    tap.press('up', 2000);
    await settle();
    assert.equal(capture.finished, true);
    assert.equal(capture.stopped, false);
    assert.deepEqual(hidden, ['speak-to-type']);
    // ⎋ goes back to the app.
    assert.deepEqual(
      tap.rules?.swallow.map((rule) => rule.id),
      ['speak-to-type/key'],
    );
    assert.equal(heard.length, 1);
    const [said] = heard;
    assert.equal(said.samples.length, 4800);
    // The last words, written as it finished, are kept.
    assert.equal(said.samples[4799], 9);
    assert.equal(said.ms, 300);
    assert.equal(said.rate, 16_000);
    assert.equal(said.app, 'com.apple.TextEdit');
    assert.equal(said.device, 'USBMic');
    assert.equal(said.at, 1000);
  });

  test('the HUD is drawn no more often than it needs to be', () => {
    const { tap, helper, overlays, tick } = setUp();
    tap.press('down', 0);
    const drawn = overlays.length;
    for (let i = 0; i < 5; i++) {
      tick(10);
      helper.last.audio(chunk(160));
    }
    assert.equal(overlays.length, drawn);
    tick(100);
    helper.last.audio(chunk(160));
    assert.equal(overlays.length, drawn + 1);
  });

  test('tapped: it goes on listening until the key is pressed again', async () => {
    const { tap, helper, overlays, heard } = setUp();
    tap.press('down', 0);
    helper.last.audio(chunk(1600));
    tap.press('up', 100);
    const hud = lastOverlay(overlays);
    assert.match(
      hud.content.kind === 'hud' ? (hud.content.detail ?? '') : '',
      /^Press ⌥Space to finish/,
    );
    for (let i = 0; i < 4; i++) helper.last.audio(chunk(1600));
    assert.equal(helper.last.finished, false);
    tap.press('down', 4000);
    await settle();
    assert.equal(helper.last.finished, true);
    tap.press('up', 4100);
    assert.equal(heard.length, 1);
    assert.equal(heard[0].ms, 500);
    // Its coming up started nothing more.
    assert.equal(helper.captures.length, 1);
  });

  test('⎋ cancels, and nothing is handed on', async () => {
    const { tap, helper, heard, hidden } = setUp();
    tap.press('down', 0);
    helper.last.audio(chunk(1600));
    tap.press('down', 500, 'speak-to-type/cancel');
    await settle();
    assert.equal(helper.last.stopped, true);
    assert.deepEqual(hidden, ['speak-to-type']);
    tap.press('up', 2000);
    await settle();
    assert.deepEqual(heard, []);
    assert.deepEqual(tap.rules?.swallow.length, 1);
  });

  test('a sound is asked for as it starts and stops listening', async () => {
    const { tap, helper, sounds } = setUp();
    tap.press('down', 0);
    assert.deepEqual(sounds, ['listen-start']);
    helper.last.audio(chunk(1600));
    tap.press('up', 2000);
    await settle();
    assert.deepEqual(sounds, ['listen-start', 'listen-stop']);
    // Cancelled, it stops too.
    tap.press('down', 3000);
    tap.press('down', 3100, 'speak-to-type/cancel');
    assert.deepEqual(sounds, [
      'listen-start',
      'listen-stop',
      'listen-start',
      'listen-stop',
    ]);
  });

  test('refused, it never started, so no sound is asked for', () => {
    const { tap, sounds } = setUp();
    tap.report?.({ kind: 'secure', on: true });
    tap.press('down', 0);
    tap.press('up', 500);
    assert.deepEqual(sounds, []);
  });

  test('too little heard is taken as a slip', async () => {
    const { tap, helper, heard } = setUp();
    tap.press('down', 0);
    helper.last.audio(chunk(1600));
    tap.press('up', 400);
    await settle();
    assert.equal(helper.last.finished, true);
    assert.deepEqual(heard, []);
  });

  test('it stops by itself at the longest it may listen', async () => {
    const { tap, helper, heard, limits } = setUp();
    tap.press('down', 0);
    for (let i = 0; i < 5; i++) helper.last.audio(chunk(1600));
    assert.equal(limits.length, 1);
    limits[0]();
    await settle();
    assert.equal(helper.last.finished, true);
    assert.equal(heard.length, 1);
    // The key's coming up, later, does nothing more.
    tap.press('up', SPEAK_MOST_MS + 1000);
    assert.equal(helper.captures.length, 1);
  });

  test('refused under Secure Input, with a note', () => {
    const { tap, helper, overlays } = setUp();
    tap.report?.({ kind: 'secure', on: true });
    tap.press('down', 0);
    assert.equal(helper.captures.length, 0);
    const note = lastOverlay(overlays);
    assert.equal(
      note.content.kind === 'hud' && note.content.title,
      'Not While a Password Is Typed',
    );
    assert.equal(note.content.kind === 'hud' && note.content.tone, 'warning');
    // Its coming up does nothing, and once Secure Input ends it listens.
    tap.press('up', 500);
    tap.report?.({ kind: 'secure', on: false });
    tap.press('down', 1000);
    assert.equal(helper.captures.length, 1);
  });

  test('Secure Input starting while it listens cancels it', async () => {
    const { tap, helper, heard, overlays } = setUp();
    tap.press('down', 0);
    for (let i = 0; i < 5; i++) helper.last.audio(chunk(1600));
    tap.report?.({ kind: 'secure', on: true });
    assert.equal(helper.last.stopped, true);
    assert.equal(
      lastOverlay(overlays).content.kind === 'hud' &&
        (lastOverlay(overlays).content as { title: string }).title,
      'Not While a Password Is Typed',
    );
    tap.press('up', 2000);
    await settle();
    assert.deepEqual(heard, []);
  });

  test('refused when the microphone isn’t allowed', async () => {
    const helper = new FakeHelper();
    helper.access_ = 'denied';
    const { tap, speak, overlays } = setUp({ helper });
    await speak.turningOn();
    assert.deepEqual(speak.status().missing, ['microphone']);
    tap.press('down', 0);
    assert.equal(helper.captures.length, 0);
    assert.equal(
      lastOverlay(overlays).content.kind === 'hud' &&
        (lastOverlay(overlays).content as { title: string }).title,
      'Microphone Not Allowed',
    );
  });

  test('a capture macOS won’t allow ends with that note', () => {
    const { tap, helper, overlays, speak } = setUp();
    tap.press('down', 0);
    helper.last.listener.onEnd(new HelperError('not-enabled', 'No'));
    assert.equal(
      (lastOverlay(overlays).content as { title: string }).title,
      'Microphone Not Allowed',
    );
    assert.deepEqual(speak.status().missing, ['microphone']);
    // And the next press says so at once, without starting the helper.
    tap.press('up', 2000);
    tap.press('down', 3000);
    assert.equal(helper.captures.length, 1);
  });

  test('a microphone that stops, or never starts, says which', () => {
    const { tap, helper, overlays } = setUp();
    tap.press('down', 0);
    helper.last.listener.onEnd(new HelperError('failed', 'No'));
    assert.equal(
      (lastOverlay(overlays).content as { title: string }).title,
      'The Microphone Didn’t Start',
    );
    tap.press('up', 2000);
    tap.press('down', 3000);
    helper.last.started();
    helper.last.listener.onEnd(new HelperError('failed', 'No'));
    assert.equal(
      (lastOverlay(overlays).content as { title: string }).title,
      'The Microphone Stopped',
    );
  });

  test('sound out of order cancels the go', async () => {
    const { tap, helper, heard } = setUp();
    tap.press('down', 0);
    const samples = Buffer.from(chunk(1600).buffer).toString('base64');
    helper.last.listener.onState({ type: 'audio', seq: 3, samples });
    helper.last.listener.onState({ type: 'audio', seq: 1, samples });
    assert.equal(helper.last.stopped, true);
    tap.press('up', 2000);
    await settle();
    assert.deepEqual(heard, []);
  });

  test('with no helper it isn’t available, and says so', () => {
    const { tap, speak, overlays } = setUp({ helper: null });
    assert.equal(speak.status().available, false);
    tap.press('down', 0);
    assert.equal(
      (lastOverlay(overlays).content as { title: string }).title,
      'Speak to Type Isn’t Available',
    );
  });

  test('a key another feature already has is refused, and said', () => {
    const tap = new FakeTap();
    const { monitor, speak, settings } = setUp({
      tap,
      settings: { on: false },
    });
    assert.ok(
      monitor.set('combo-key', {
        rules: { swallow: [{ id: 'x', key: 49, mods: ['opt'] }] },
        match: () => {},
      }).ok,
    );
    settings.on = true;
    speak.sync();
    assert.match(speak.status().problem ?? '', /used by another feature/);
    assert.deepEqual(
      tap.rules?.swallow.map((rule) => rule.id),
      ['combo-key/x'],
    );
  });

  test('turned off while it listens: nothing is heard, and the key goes back', async () => {
    const { tap, helper, settings, speak, heard } = setUp();
    tap.press('down', 0);
    for (let i = 0; i < 5; i++) helper.last.audio(chunk(1600));
    settings.on = false;
    speak.sync();
    assert.equal(helper.last.stopped, true);
    assert.equal(tap.rules, null);
    assert.equal(speak.isListening(), false);
    await settle();
    assert.deepEqual(heard, []);
  });

  test('stopping the core stops the capture and gives the key back', () => {
    const { tap, helper, speak } = setUp();
    tap.press('down', 0);
    speak.stop();
    assert.equal(helper.last.stopped, true);
    assert.equal(tap.rules, null);
  });

  test('a new key is listened for at once', () => {
    const { tap, settings, speak } = setUp();
    settings.key = 'F6';
    speak.sync();
    assert.deepEqual(tap.rules?.swallow, [
      { id: 'speak-to-type/key', key: 97 },
    ]);
  });

  test('the microphones are the helper’s inputs', async () => {
    assert.deepEqual(await setUp().speak.microphones(), [
      { uid: 'BuiltInMic', name: 'MacBook Microphone' },
    ]);
    assert.deepEqual(await setUp({ helper: null }).speak.microphones(), []);
  });
});

/** A typist that keeps what each go was given. */
class FakeTypist {
  goes: {
    heard: number[];
    done: SpeakCapture | null;
    cancelled: boolean;
  }[] = [];
  engine: string | null = 'Whisper Base';
  cancelledAll = 0;
  begin() {
    if (this.engine === null) return null;
    const go = {
      heard: [] as number[],
      done: null as SpeakCapture | null,
      cancelled: false,
    };
    this.goes.push(go);
    return {
      hear: (samples: Int16Array) => go.heard.push(samples.length),
      done: (capture: SpeakCapture) => {
        go.done = capture;
      },
      cancel: () => {
        go.cancelled = true;
      },
    };
  }
  cancelAll() {
    this.cancelledAll += 1;
  }
  engineName() {
    return this.engine;
  }
}

describe('Speak to Type hands on what it hears', () => {
  test('as it is heard, the silence of a missing line included, then all of it', async () => {
    const typist = new FakeTypist();
    const { tap, helper, speak } = setUp({ typist });
    tap.press('down', 0);
    const capture = helper.last;
    capture.audio(chunk(1600));
    // A line goes missing: its silence is handed on too, so times agree.
    capture.listener.onState({
      type: 'audio',
      seq: 2,
      samples: Buffer.from(chunk(1600).buffer).toString('base64'),
    });
    assert.deepEqual(typist.goes[0].heard, [1600, 1600, 1600]);
    tap.press('up', 1000);
    await settle();
    assert.equal(typist.goes[0].done?.samples.length, 4800);
    assert.equal(typist.goes[0].cancelled, false);
    assert.equal(speak.status().engine, 'Whisper Base');
  });

  test('with no engine to write it, nothing is heard, with a note', () => {
    const typist = new FakeTypist();
    typist.engine = null;
    const { tap, helper, overlays, speak } = setUp({ typist });
    tap.press('down', 0);
    assert.equal(helper.captures.length, 0);
    assert.equal(
      lastOverlay(overlays).content.kind === 'hud' &&
        (lastOverlay(overlays).content as { title: string }).title,
      'No Speech Engine',
    );
    assert.equal(speak.status().engine, null);
  });

  test('cancelled, or too short, nothing is typed', async () => {
    const typist = new FakeTypist();
    const { tap, helper } = setUp({ typist });
    tap.press('down', 0);
    helper.last.audio(chunk(1600));
    tap.press('down', 100, 'speak-to-type/cancel');
    assert.equal(typist.goes[0].cancelled, true);
    tap.press('up', 200);
    tap.press('down', 1000);
    helper.last.audio(chunk(1600));
    tap.press('up', 2000);
    await settle();
    assert.equal(typist.goes[1].cancelled, true);
    assert.equal(typist.goes[1].done, null);
  });

  test('turned off, or the core stopping, types nothing still being written', () => {
    const typist = new FakeTypist();
    const { settings, speak } = setUp({ typist });
    settings.on = false;
    speak.sync();
    assert.equal(typist.cancelledAll, 1);
    speak.stop();
    assert.equal(typist.cancelledAll, 2);
  });
});
