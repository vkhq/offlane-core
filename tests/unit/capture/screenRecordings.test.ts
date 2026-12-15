// SPDX-License-Identifier: GPL-3.0-or-later
// Recording the screen on a real temporary folder, with a fake helper that
// writes its parts as the real one does: starting and the refusals (Screen
// Recording, the microphone and the camera missing, macOS too old, the disk
// nearly full, another under way), Esc and cancelling, pause and resume
// joined into one file, a display unplugged, the disk filling and the
// longest length, and the core restarting half-way. Whatever happens,
// what was recorded is kept, and nothing else is left behind.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  MAX_PARTS,
  MAX_RECORDING_MS,
  RECORD_WORDS,
  RECORDING_TICK_MS,
  type RecordingState,
  SETTLE_MS,
  STOP_FREE_BYTES,
} from '../../../shared/capture/recording';
import type { Capture } from '../../../shared/capture/types';
import type {
  HelperRequests,
  RecordLine,
  RecordRequest,
} from '../../../shared/helper/protocol';
import type { ProbeStatus } from '../../../shared/launcher/permissionCheck';
import { Captures } from '../../../src/capture/captures';
import {
  type RecordClock,
  RecordError,
  ScreenRecordings,
} from '../../../src/capture/recording';
import { CAPTURE_LIST, CaptureStore } from '../../../src/capture/store';
import { HelperError, type HelperRun } from '../../../src/helper/run';
import type { WatchListener } from '../../../src/helper/watch';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'recordings-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;

const LEAVE_OUT = ['app.offlane.desktop'];
const GB = 1024 ** 3;

const tick = () => new Promise((resolve) => setImmediate(resolve));
/** Waits for `ready`, as the disk takes its own time. */
async function until(ready: () => boolean) {
  const end = Date.now() + 10_000;
  while (!ready() && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.ok(ready(), 'Waited too long.');
}

/** A clock whose time and waits the test moves on. */
function fakeClock(start = 1_800_000_000_000) {
  let now = start;
  const repeats = new Set<{ ms: number; fire: () => void }>();
  const laters = new Set<{ at: number; fire: () => void }>();
  const clock: RecordClock = {
    now: () => now,
    every: (ms, fire) => {
      const one = { ms, fire };
      repeats.add(one);
      return () => repeats.delete(one);
    },
    after: (ms, fire) => {
      const one = { at: now + ms, fire };
      laters.add(one);
      return () => laters.delete(one);
    },
  };
  return {
    clock,
    set: (to: number) => {
      now = to;
    },
    /** Moves on `ms`, firing each repeat once and the waits now due. A
     *  copy of each set is walked, as firing may change them. */
    advance: (ms: number) => {
      now += ms;
      for (const one of Array.from(repeats)) one.fire();
      for (const one of Array.from(laters)) {
        if (one.at <= now) {
          laters.delete(one);
          one.fire();
        }
      }
    },
    repeats,
    laters,
  };
}

/** What the fake helper does as it records. */
interface Recorder {
  request: RecordRequest;
  listener: WatchListener<'record-screen'>;
  parts: number;
  finished: boolean;
  told: string[];
  /** Ends by itself, as macOS stopping the stream does. */
  endsBy(why: 'screen' | 'disk' | 'failed'): void;
}

interface FakeOptions {
  pick?:
    | { kind: 'area'; display: number; rect: [number, number, number, number] }
    | { kind: 'window'; window: number }
    | null;
  holdPick?: boolean;
  permissions?: Partial<Record<'microphone' | 'camera', ProbeStatus>>;
  /** What asking the person answers. */
  answers?: Partial<Record<'microphone' | 'camera', ProbeStatus>>;
  /** The helper ends before recording, with this code. */
  fails?: 'unsupported-os' | 'not-enabled' | 'failed';
  /** It never says it records. */
  silent?: boolean;
  joinFails?: boolean;
  probe?: { width: number; height: number; seconds: number } | null;
  /** What it notes as it records, as the real one does, where it is
   *  asked to: by default nothing, as a helper that can't open the file. */
  notes?: 'on' | 'refused';
}

function fakeHelper(options: FakeOptions) {
  const asked: { command: string; request: unknown }[] = [];
  const recorders: Recorder[] = [];
  const run = (async (command, request, runOptions) => {
    asked.push({ command, request });
    switch (command) {
      case 'capture-pick': {
        if (options.holdPick) {
          return new Promise((_resolve, reject) => {
            const signal = runOptions?.signal;
            const stop = () => reject(new HelperError('cancelled', 'No.'));
            if (signal?.aborted) stop();
            signal?.addEventListener('abort', stop, { once: true });
          });
        }
        const picked = options.pick === undefined ? null : options.pick;
        if (picked?.kind === 'area') {
          return {
            picked: { ...picked, bounds: { width: 1512, height: 982 } },
          };
        }
        return { picked };
      }
      case 'permission-probe': {
        const { permission, ask } =
          request as HelperRequests['permission-probe'];
        const name = permission as 'microphone' | 'camera';
        const before = options.permissions?.[name] ?? 'granted';
        const answer = ask ? (options.answers?.[name] ?? 'denied') : null;
        return {
          process: { pid: 1, path: null, id: null, team: null },
          before,
          answer,
          ms: null,
          after: answer ?? before,
        };
      }
      case 'join-recording': {
        const { parts, out } = request as HelperRequests['join-recording'];
        if (options.joinFails) {
          writeFileSync(out, 'half');
          throw new HelperError('failed', 'No.');
        }
        writeFileSync(
          out,
          parts.map((part) => readFileSync(part, 'utf8')).join('+'),
        );
        return { seconds: 3 * parts.length };
      }
      case 'probe-media': {
        if (options.probe === null) throw new HelperError('unreadable', 'No.');
        const probe = options.probe ?? { width: 640, height: 360, seconds: 4 };
        return {
          seconds: probe.seconds,
          video: { width: probe.width, height: probe.height },
          audio: true,
        };
      }
      default:
        throw new Error(`Not asked of a recording: ${command}`);
    }
  }) as HelperRun;

  const record = (
    request: RecordRequest,
    listener: WatchListener<'record-screen'>,
  ) => {
    let ended = false;
    let finishing: Promise<void> | null = null;
    const recorder: Recorder = {
      request,
      listener,
      parts: 0,
      finished: false,
      told: [],
      endsBy: (why) => {
        if (ended) return;
        endPart();
        listener.onState({
          type: 'stopped',
          why,
          parts: recorder.parts,
          seconds: 2 * recorder.parts,
        });
        ended = true;
        listener.onEnd(new HelperError('failed', 'Stopped.'));
      },
    };
    recorders.push(recorder);
    // Part n begins at 100·n on the helper's clock and lasts two seconds,
    // in points of half the picture's pixels; a click half a second in, a
    // key typed and one with Shift alone (neither may get through), ⌘S a
    // second in where keys are noted, and a click while paused.
    const keys = !request.keys
      ? 'off'
      : options.notes === 'refused'
        ? 'refused'
        : 'on';
    const note = (line: object) => {
      if (!options.notes) return;
      writeFileSync(request.notes, `${JSON.stringify(line)}\n`, { flag: 'a' });
    };
    const endPart = () => {
      note({ t: 'end', n: recorder.parts, s: 2 });
      note({ t: 'c', at: 100 * recorder.parts + 3, x: 5, y: 5, b: 0 });
    };
    const write = () => {
      recorder.parts += 1;
      writeFileSync(
        `${request.parts}${recorder.parts}.mov`,
        `p${recorder.parts}`,
      );
      const n = recorder.parts;
      if (n === 1) note({ t: 'begin', w: 1512, h: 982, keys });
      note({ t: 'part', n, at: 100 * n });
      note({ t: 'm', at: 100 * n + 0.25, x: 10 * n, y: 20 });
      note({ t: 'c', at: 100 * n + 0.5, x: 100 * n, y: 50, b: 0 });
      note({ t: 'k', at: 100 * n + 0.6, m: [], k: 'p' });
      note({ t: 'k', at: 100 * n + 0.7, m: ['shift'], k: 'w' });
      if (keys === 'on') {
        note({ t: 'k', at: 100 * n + 1, m: ['command'], k: 's' });
      }
    };
    queueMicrotask(() => {
      if (options.fails) {
        ended = true;
        listener.onEnd(new HelperError(options.fails, 'No.'));
        return;
      }
      write();
      if (options.silent) return;
      listener.onState({
        type: 'recording',
        width: 3024,
        height: 1964,
        scale: 2,
        app: 'Notes',
        keys,
      });
    });
    return {
      send: (message: { do: 'pause' | 'resume' }) => {
        if (ended || finishing) return false;
        recorder.told.push(message.do);
        queueMicrotask(() => {
          if (message.do === 'pause') endPart();
          if (message.do === 'resume') write();
          listener.onState({
            type: message.do === 'pause' ? 'paused' : 'resumed',
          } as RecordLine);
        });
        return true;
      },
      finish: () => {
        finishing ??= (async () => {
          await tick();
          if (!ended) {
            ended = true;
            recorder.finished = true;
            endPart();
            listener.onState({
              type: 'stopped',
              why: 'asked',
              parts: recorder.parts,
              seconds: 2 * recorder.parts,
            });
          }
        })();
        return finishing;
      },
      stop: () => {
        ended = true;
      },
    };
  };
  return { run, record, asked, recorders };
}

function setUp(
  options: FakeOptions & {
    allowed?: boolean;
    free?: number | null;
    dir?: string;
    clock?: ReturnType<typeof fakeClock>;
  } = {},
) {
  const dir = options.dir ?? path.join(root, `r${dirs++}`);
  const store = new CaptureStore(dir);
  const helper = fakeHelper(options);
  const clock = options.clock ?? fakeClock();
  const states: RecordingState[] = [];
  const kept: Capture[] = [];
  let free = options.free === undefined ? 50 * GB : options.free;
  let asks = 0;
  const recordings = new ScreenRecordings({
    store,
    helper: helper.run,
    record: helper.record,
    screenRecording: () => options.allowed ?? true,
    askScreenRecording: async () => {
      asks += 1;
    },
    freeBytes: async () => free,
    leaveOut: LEAVE_OUT,
    publish: (state) => states.push(state),
    onKept: (capture) => kept.push(capture),
    clock: clock.clock,
  });
  return {
    dir,
    store,
    recordings,
    helper,
    clock,
    states,
    kept,
    asks: () => asks,
    setFree: (bytes: number | null) => {
      free = bytes;
    },
    files: () => (existsSync(dir) ? readdirSync(dir).sort() : []),
  };
}

const refusal = (reason: keyof typeof RECORD_WORDS) => (error: unknown) =>
  error instanceof RecordError && error.reason === reason;

describe('starting a recording', () => {
  test('the screen, with the person’s own choices of sound', async () => {
    const at = setUp();
    const state = await at.recordings.start('screen');
    assert.equal(state?.state, 'recording');
    const [recorder] = at.helper.recorders;
    assert.deepEqual(recorder.request.target, { kind: 'screen' });
    assert.deepEqual(recorder.request.leaveOut, LEAVE_OUT);
    assert.equal(recorder.request.systemAudio, true);
    assert.equal(recorder.request.microphone, false);
    assert.equal(recorder.request.camera, false);
    // The parts go in the capture folder, under the recording's id.
    assert.equal(path.dirname(recorder.request.parts), at.dir);
    if (state?.state !== 'recording') throw new Error('Not recording.');
    assert.equal(path.basename(recorder.request.parts), `${state.id}.part`);
    // Listed as pending before any part is written.
    const pending = await at.store.pending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].width, 3024);
    assert.equal(pending[0].app, 'Notes');
    assert.deepEqual(
      at.states.map(({ state: one }) => one),
      ['starting', 'recording'],
    );
    // Nobody asked the helper for anything else: the screen isn't picked.
    assert.deepEqual(
      at.helper.asked.map(({ command }) => command),
      [],
    );
  });

  test('an area picked, and a window clicked without its shadow', async () => {
    const area = setUp({
      pick: { kind: 'area', display: 2, rect: [10, 20, 300, 200] },
    });
    await area.recordings.start('area');
    assert.deepEqual(area.helper.recorders[0].request.target, {
      kind: 'area',
      display: 2,
      rect: [10, 20, 300, 200],
    });
    const window = setUp({ pick: { kind: 'window', window: 42 } });
    await window.recordings.start('window', { microphone: true });
    assert.deepEqual(window.helper.recorders[0].request.target, {
      kind: 'window',
      window: 42,
      shadow: false,
    });
    assert.equal(window.helper.recorders[0].request.microphone, true);
  });

  test('Esc while picking records nothing and leaves nothing', async () => {
    const at = setUp({ pick: null });
    assert.equal(await at.recordings.start('area'), null);
    assert.equal(at.helper.recorders.length, 0);
    assert.deepEqual(await at.store.pending(), []);
    assert.deepEqual(at.recordings.state(), { state: 'idle' });
    assert.deepEqual(at.states.at(-1), { state: 'idle' });
  });

  test('cancelled while picking, or as its caller goes', async () => {
    const at = setUp({ holdPick: true });
    const started = at.recordings.start('window');
    await until(() => at.helper.asked.length === 1);
    assert.equal(at.recordings.cancel(), true);
    assert.equal(await started, null);
    assert.equal(at.helper.recorders.length, 0);

    const caller = new AbortController();
    const again = at.recordings.start('area', {}, caller.signal);
    await until(() => at.helper.asked.length === 2);
    caller.abort();
    assert.equal(await again, null);
    assert.deepEqual(at.recordings.state(), { state: 'idle' });
  });

  test('without Screen Recording, nothing starts and it is asked for', async () => {
    const at = setUp({ allowed: false });
    await assert.rejects(at.recordings.start('screen'), refusal('allow'));
    assert.equal(at.asks(), 1);
    assert.equal(at.helper.recorders.length, 0);
    assert.deepEqual(at.states, []);
  });

  test('the microphone refused, or the camera never asked and then refused', async () => {
    const mic = setUp({ permissions: { microphone: 'denied' } });
    await assert.rejects(
      mic.recordings.start('screen', { microphone: true }),
      refusal('allowMicrophone'),
    );
    assert.equal(mic.helper.recorders.length, 0);
    assert.deepEqual(mic.recordings.state(), { state: 'idle' });

    const camera = setUp({
      permissions: { camera: 'not-asked' },
      answers: { camera: 'denied' },
    });
    await assert.rejects(
      camera.recordings.start('screen', { camera: true }),
      refusal('allowCamera'),
    );
    // Asked once, as the person chose the camera.
    assert.deepEqual(
      camera.helper.asked.map(({ request }) => request),
      [
        { permission: 'camera', ask: false },
        { permission: 'camera', ask: true },
      ],
    );
    assert.equal(camera.helper.recorders.length, 0);
  });

  test('a microphone never asked and then allowed records with it', async () => {
    const at = setUp({
      permissions: { microphone: 'not-asked' },
      answers: { microphone: 'granted' },
    });
    const state = await at.recordings.start('screen', { microphone: true });
    assert.equal(state?.state, 'recording');
    assert.equal(at.helper.recorders[0].request.microphone, true);
  });

  test('the disk nearly full: nothing starts', async () => {
    const at = setUp({ free: 200 * 1024 ** 2 });
    await assert.rejects(at.recordings.start('screen'), refusal('noRoom'));
    assert.equal(at.helper.recorders.length, 0);
    assert.deepEqual(await at.store.pending(), []);
  });

  test('macOS too old, or the helper failing, leaves nothing behind', async () => {
    const old = setUp({ fails: 'unsupported-os' });
    await assert.rejects(old.recordings.start('screen'), refusal('tooOld'));
    assert.deepEqual(await old.store.pending(), []);
    assert.deepEqual(
      old.files().filter((name) => name !== CAPTURE_LIST),
      [],
    );
    assert.deepEqual(old.recordings.state(), { state: 'idle' });

    const broken = setUp({ fails: 'failed' });
    await assert.rejects(broken.recordings.start('screen'), refusal('failed'));
    assert.deepEqual(broken.kept, []);
  });

  test('one at a time', async () => {
    const at = setUp();
    await at.recordings.start('screen');
    await assert.rejects(at.recordings.start('screen'), refusal('busy'));
    const busy = setUp();
    const withPicture = new ScreenRecordings({
      ...(busy.recordings as unknown as { deps: object }).deps,
      captureBusy: () => true,
    } as ConstructorParameters<typeof ScreenRecordings>[0]);
    await assert.rejects(withPicture.start('screen'), refusal('busy'));
  });

  test('cancelled while macOS gets ready: what it wrote is kept', async () => {
    const at = setUp({ silent: true });
    const started = at.recordings.start('screen');
    await until(() => at.helper.recorders.length === 1);
    await tick();
    at.recordings.cancel();
    assert.equal(await started, null);
    // The part it had begun holds something, so it isn't thrown away; the
    // size is read from the file, as macOS never said it.
    assert.equal(at.kept.length, 1);
    assert.equal(at.kept[0].width, 640);
    assert.deepEqual(await at.store.pending(), []);
    assert.deepEqual(at.recordings.state(), { state: 'idle' });
  });
});

describe('a recording under way', () => {
  test('stopped, it is kept as one file and told, with its length', async () => {
    const at = setUp();
    const started = await at.recordings.start('screen');
    if (started?.state !== 'recording') throw new Error('Not recording.');
    at.clock.advance(5_000);
    const capture = await at.recordings.stop();
    assert.ok(capture);
    assert.equal(capture.id, started.id);
    assert.equal(capture.kind, 'recording');
    assert.equal(capture.width, 3024);
    assert.equal(capture.seconds, 2);
    assert.equal(capture.app, 'Notes');
    assert.deepEqual(at.kept, [capture]);
    assert.deepEqual(at.files(), [CAPTURE_LIST, `${capture.id}.mov`].sort());
    assert.deepEqual(await at.store.pending(), []);
    const listed = await at.store.list();
    assert.equal(listed[0].file, `${capture.id}.mov`);
    assert.deepEqual(at.states.at(-1), {
      state: 'idle',
      ended: { why: 'asked', capture: capture.id },
    });
    // Its name as it leaves Offlane's folder says it is a recording.
    const named = await at.store.namedPathOf(capture.id);
    assert.match(path.basename(named ?? ''), /^Recording .+\.mov$/);
  });

  test('pause and resume: the time stands still, and the parts are joined', async () => {
    const at = setUp();
    await at.recordings.start('screen');
    at.clock.advance(4_000);
    at.recordings.pause();
    await until(() => at.recordings.state().state === 'paused');
    const paused = at.recordings.state();
    if (paused.state !== 'paused') throw new Error('Not paused.');
    assert.equal(paused.elapsed, 4_000);
    at.clock.advance(60_000);
    // Asked again while paused, nothing more is told.
    at.recordings.pause();
    at.recordings.resume();
    await until(() => at.recordings.state().state === 'recording');
    at.clock.advance(1_000);
    const going = at.recordings.state();
    if (going.state !== 'recording') throw new Error('Not recording.');
    assert.equal(going.elapsed, 4_000);
    assert.deepEqual(at.helper.recorders[0].told, ['pause', 'resume']);

    const capture = await at.recordings.stop();
    assert.ok(capture);
    // Joined, in order, by the helper; the parts are gone.
    assert.equal(
      readFileSync(path.join(at.dir, `${capture.id}.mov`), 'utf8'),
      'p1+p2',
    );
    assert.equal(capture.seconds, 6);
    assert.deepEqual(at.files(), [CAPTURE_LIST, `${capture.id}.mov`].sort());
    const join = at.helper.asked.find(
      ({ command }) => command === 'join-recording',
    );
    assert.deepEqual(join?.request, {
      parts: [1, 2].map((n) => path.join(at.dir, `${capture.id}.part${n}.mov`)),
      out: path.join(at.dir, `${capture.id}.mov`),
    });
  });

  test('parts that can’t be joined are each kept, never lost', async () => {
    const at = setUp({ joinFails: true });
    await at.recordings.start('screen');
    at.recordings.pause();
    await until(() => at.recordings.state().state === 'paused');
    at.recordings.resume();
    await until(() => at.recordings.state().state === 'recording');
    await at.recordings.stop();
    assert.equal(at.kept.length, 2);
    const contents = at.kept.map(({ id }) =>
      readFileSync(path.join(at.dir, `${id}.mov`), 'utf8'),
    );
    assert.deepEqual(contents, ['p1', 'p2']);
    // The half-written join went.
    assert.equal(at.files().length, 3);
    assert.deepEqual(await at.store.pending(), []);
  });

  test('pausing is refused once it can’t be resumed', async () => {
    const at = setUp();
    await at.recordings.start('screen');
    for (let n = 1; n < MAX_PARTS; n++) {
      at.recordings.pause();
      await until(() => at.recordings.state().state === 'paused');
      at.recordings.resume();
      await until(() => at.recordings.state().state === 'recording');
    }
    assert.throws(() => at.recordings.pause(), refusal('pauses'));
  });

  test('pause, resume and stop with nothing under way are refused', async () => {
    const at = setUp();
    assert.throws(() => at.recordings.pause(), refusal('none'));
    assert.throws(() => at.recordings.resume(), refusal('none'));
    assert.throws(() => at.recordings.toggle(), refusal('none'));
    await assert.rejects(at.recordings.stop(), refusal('none'));
  });

  test('a display unplugged ends it, and what was recorded is kept', async () => {
    const at = setUp();
    await at.recordings.start('screen');
    at.helper.recorders[0].endsBy('screen');
    await until(() => at.kept.length === 1);
    await until(() => at.recordings.state().state === 'idle');
    assert.deepEqual(at.states.at(-1), {
      state: 'idle',
      ended: {
        why: 'screen',
        capture: at.kept[0].id,
        note: RECORD_WORDS.ended.screen,
      },
    });
    assert.deepEqual(await at.store.pending(), []);
  });

  test('the disk filling: first said, then it ends and is kept', async () => {
    const at = setUp();
    await at.recordings.start('screen');
    at.setFree(800 * 1024 ** 2);
    at.clock.advance(RECORDING_TICK_MS);
    await until(() => {
      const state = at.recordings.state();
      return state.state === 'recording' && state.low === true;
    });
    at.setFree(STOP_FREE_BYTES - 1);
    at.clock.advance(RECORDING_TICK_MS);
    await until(() => at.kept.length === 1);
    const ended = at.states.at(-1);
    assert.equal(ended?.state === 'idle' && ended.ended?.why, 'disk');
    // A disk that can't be asked never ends it.
    const unknown = setUp({ free: null });
    await unknown.recordings.start('screen');
    unknown.clock.advance(RECORDING_TICK_MS);
    await tick();
    assert.equal(unknown.recordings.state().state, 'recording');
  });

  test('it ends by itself at its longest, not counting pauses', async () => {
    const at = setUp();
    await at.recordings.start('screen');
    at.recordings.pause();
    await until(() => at.recordings.state().state === 'paused');
    at.clock.advance(MAX_RECORDING_MS);
    await tick();
    assert.equal(at.recordings.state().state, 'paused');
    at.recordings.resume();
    await until(() => at.recordings.state().state === 'recording');
    at.clock.advance(MAX_RECORDING_MS);
    await until(() => at.kept.length === 1);
    const ended = at.states.at(-1);
    assert.equal(ended?.state === 'idle' && ended.ended?.why, 'long');
  });

  test('stopped twice at once, it is kept once', async () => {
    const at = setUp();
    await at.recordings.start('screen');
    const [one, two] = await Promise.all([
      at.recordings.stop(),
      at.recordings.stop().catch(() => null),
    ]);
    assert.ok(one);
    assert.ok(two === null || two.id === one.id);
    assert.equal(at.kept.length, 1);
  });

  test('a sweep while recording leaves its parts alone', async () => {
    const at = setUp();
    const captures = new Captures({
      store: at.store,
      helper: at.helper.run,
      screenRecording: () => true,
      askScreenRecording: async () => {},
      leaveOut: LEAVE_OUT,
      now: () => at.clock.clock.now(),
    });
    await at.recordings.start('screen');
    await captures.sweep();
    assert.equal(at.files().filter((name) => name.includes('.part')).length, 1);
    const capture = await at.recordings.stop();
    assert.ok(capture);
    // Kept, it is listed with the captures, but not in Screenshot Finder.
    assert.equal((await captures.list())[0].id, capture.id);
    assert.deepEqual(await captures.namedPaths(), []);
  });
});

describe('the core stopping half-way', () => {
  test('the next core keeps the recording once its parts are still', async () => {
    const clock = fakeClock();
    const first = setUp({ clock });
    await first.recordings.start('screen');
    first.recordings.pause();
    await until(() => first.recordings.state().state === 'paused');
    first.recordings.resume();
    await until(() => first.recordings.state().state === 'recording');
    // The core stops: the helper writes out its part, and nothing is kept
    // by this core.
    first.recordings.close();
    await until(() => first.helper.recorders[0].finished);
    await tick();
    assert.deepEqual(first.kept, []);
    assert.equal((await first.store.pending()).length, 1);
    await assert.rejects(first.recordings.start('screen'), refusal('busy'));

    // The next core, on the same folder: its parts were written just now,
    // so it waits for them to be still.
    const next = setUp({ dir: first.dir, clock });
    const files = next.files();
    clock.set(Date.now());
    await next.recordings.keepLeftovers();
    assert.deepEqual(next.kept, []);
    assert.equal(next.clock.laters.size, 1);
    // A sweep meanwhile leaves them alone.
    const captures = new Captures({
      store: next.store,
      helper: next.helper.run,
      screenRecording: () => true,
      askScreenRecording: async () => {},
      leaveOut: LEAVE_OUT,
      now: () => clock.clock.now(),
    });
    await captures.sweep();
    assert.deepEqual(next.files(), files);

    clock.advance(SETTLE_MS + 1000);
    await until(() => next.kept.length === 1);
    const kept = next.kept[0] as Capture;
    assert.equal(kept.width, 3024);
    assert.equal(kept.seconds, 6);
    assert.equal(
      readFileSync(path.join(next.dir, `${kept.id}.mov`), 'utf8'),
      'p1+p2',
    );
    assert.deepEqual(await next.store.pending(), []);
    assert.deepEqual(next.files(), [CAPTURE_LIST, `${kept.id}.mov`].sort());
  });

  test('one part is kept as it is; none, or empty ones, are dropped', async () => {
    const dir = path.join(root, `r${dirs++}`);
    const store = new CaptureStore(dir);
    const one = '0b6c3f1e-7a1d-4c3e-9f5a-2b8d4e6f1a2c';
    const empty = '1b6c3f1e-7a1d-4c3e-9f5a-2b8d4e6f1a2c';
    const none = '2b6c3f1e-7a1d-4c3e-9f5a-2b8d4e6f1a2c';
    const unsized = '3b6c3f1e-7a1d-4c3e-9f5a-2b8d4e6f1a2c';
    const moved = '4b6c3f1e-7a1d-4c3e-9f5a-2b8d4e6f1a2c';
    await store.setPending({
      id: one,
      at: 5,
      width: 800,
      height: 600,
      scale: 1,
    });
    await store.setPending({ id: empty, at: 6 });
    await store.setPending({ id: none, at: 7 });
    await store.setPending({ id: unsized, at: 8 });
    await store.setPending({
      id: moved,
      at: 9,
      width: 400,
      height: 300,
      scale: 2,
    });
    writeFileSync(store.partPath(one, 1), 'p1');
    writeFileSync(store.partPath(empty, 1), '');
    writeFileSync(store.partPath(unsized, 1), 'p1');
    // Its one part moved into place, and the core stopped before listing
    // it: it is whole, and kept.
    writeFileSync(path.join(dir, `${moved}.mov`), 'whole');
    const old = new Date(Date.now() - 60_000);
    for (const name of readdirSync(dir))
      utimesSync(path.join(dir, name), old, old);
    const at = setUp({ dir, probe: null });
    at.clock.set(Date.now());
    await at.recordings.keepLeftovers();
    // The one whose size was known is kept; the one macOS never sized and
    // that can't be read is no recording.
    assert.deepEqual(
      at.kept.map(({ id, width }) => [id, width]),
      [
        [one, 800],
        [moved, 400],
      ],
    );
    assert.deepEqual(await at.store.pending(), []);
    assert.deepEqual(
      at.files(),
      [CAPTURE_LIST, `${one}.mov`, `${moved}.mov`].sort(),
    );
    assert.equal(readFileSync(path.join(dir, `${moved}.mov`), 'utf8'), 'whole');
  });

  test('nothing is started once the core is stopping', async () => {
    const at = setUp();
    at.recordings.close();
    await assert.rejects(at.recordings.start('screen'), refusal('failed'));
  });
});

describe('the person’s choices', () => {
  test('kept, each field checked, and used for the next recording', async () => {
    const at = setUp();
    assert.deepEqual(await at.recordings.options(), {
      systemAudio: true,
      microphone: false,
      camera: false,
      shortcuts: false,
    });
    await at.recordings.setOptions({ systemAudio: false, camera: true });
    const store = new CaptureStore(at.dir);
    assert.deepEqual(await store.recordOptions(), {
      systemAudio: false,
      microphone: false,
      camera: true,
      shortcuts: false,
    });
    await at.recordings.start('screen');
    assert.equal(at.helper.recorders[0].request.systemAudio, false);
    assert.equal(at.helper.recorders[0].request.camera, true);
  });
});

describe('what is noted as it records', () => {
  const ids = (at: ReturnType<typeof setUp>) => at.kept.map(({ id }) => id);

  test('matched to the joined file, paused time out, and kept beside it', async () => {
    const at = setUp({ notes: 'on' });
    await at.recordings.start('screen', { shortcuts: true });
    assert.equal(at.helper.recorders[0].request.keys, true);
    assert.equal(
      at.helper.recorders[0].request.notes,
      path.join(
        at.dir,
        `${at.helper.recorders[0].request.parts.slice(at.dir.length + 1, -5)}.notes`,
      ),
    );
    at.recordings.pause();
    await until(() => at.recordings.state().state === 'paused');
    at.recordings.resume();
    await until(() => at.recordings.state().state === 'recording');
    const capture = await at.recordings.stop();
    assert.ok(capture);
    assert.equal(capture.noted, true);
    const events = await at.store.events(capture.id);
    assert.ok(events);
    assert.equal(events.keys, 'on');
    assert.equal(events.scale, 2);
    // Part two starts two seconds into the file; the click while paused
    // is dropped.
    assert.deepEqual(events.clicks, [
      [0.5, 200, 100, 0],
      [2.5, 400, 100, 0],
    ]);
    assert.deepEqual(events.shortcuts, [
      [1, ['command'], 'S'],
      [3, ['command'], 'S'],
    ]);
    assert.deepEqual(
      events.pointer.map(([t]) => t),
      [0.25, 2.25],
    );
    // Typed text never reaches the file kept.
    const kept = readFileSync(
      path.join(at.dir, `${capture.id}.events.json`),
      'utf8',
    );
    assert.doesNotMatch(kept, /"P"|"W"|"p"|"w"|shift/);
    // The notes went with the parts.
    assert.deepEqual(
      at.files(),
      [CAPTURE_LIST, `${capture.id}.events.json`, `${capture.id}.mov`].sort(),
    );
  });

  test('keys only where the person chose to show shortcuts', async () => {
    const at = setUp({ notes: 'on' });
    await at.recordings.start('screen');
    assert.equal(at.helper.recorders[0].request.keys, false);
    assert.equal((at.recordings.state() as { keys?: string }).keys, undefined);
    const capture = await at.recordings.stop();
    const events = await at.store.events(capture!.id);
    assert.equal(events?.keys, 'off');
    assert.deepEqual(events?.shortcuts, []);
    assert.equal(events?.clicks.length, 1);
  });

  test('keys macOS won’t let it hear: the rest is noted, and the bar says so', async () => {
    const at = setUp({ notes: 'refused' });
    const state = await at.recordings.start('screen', { shortcuts: true });
    assert.equal((state as { keys?: string }).keys, 'refused');
    const capture = await at.recordings.stop();
    const events = await at.store.events(capture!.id);
    assert.equal(events?.keys, 'refused');
    assert.deepEqual(events?.shortcuts, []);
    assert.equal(events?.clicks.length, 1);
  });

  test('a link put in the events’ place is refused, not followed', async () => {
    const at = setUp({ notes: 'on' });
    await at.recordings.start('screen', { shortcuts: true });
    const capture = await at.recordings.stop();
    assert.ok(capture);
    assert.ok(await at.store.events(capture.id));
    const file = path.join(at.dir, `${capture.id}.events.json`);
    const elsewhere = path.join(at.dir, 'elsewhere.json');
    renameSync(file, elsewhere);
    symlinkSync(elsewhere, file);
    assert.equal(await at.store.events(capture.id), null);
  });

  test('nothing noted: the recording is kept without', async () => {
    const at = setUp();
    await at.recordings.start('screen', { shortcuts: true });
    const capture = await at.recordings.stop();
    assert.ok(capture);
    assert.equal(capture.noted, undefined);
    assert.equal(await at.store.events(capture.id), null);
    assert.deepEqual(at.files(), [CAPTURE_LIST, `${capture.id}.mov`].sort());
  });

  test('parts kept apart each have their own', async () => {
    const at = setUp({ joinFails: true, notes: 'on' });
    await at.recordings.start('screen', { shortcuts: true });
    at.recordings.pause();
    await until(() => at.recordings.state().state === 'paused');
    at.recordings.resume();
    await until(() => at.recordings.state().state === 'recording');
    await at.recordings.stop();
    assert.equal(at.kept.length, 2);
    for (const [index, id] of ids(at).entries()) {
      const events = await at.store.events(id);
      assert.deepEqual(events?.clicks, [[0.5, 200 * (index + 1), 100, 0]]);
    }
    assert.equal(at.files().length, 5);
  });

  test('deleted with the recording, and swept with it', async () => {
    const at = setUp({ notes: 'on' });
    await at.recordings.start('screen');
    const first = await at.recordings.stop();
    await at.recordings.start('screen');
    const second = await at.recordings.stop();
    assert.ok(first && second);
    assert.ok(await at.store.remove(first.id));
    assert.deepEqual(
      at.files(),
      [CAPTURE_LIST, `${second.id}.events.json`, `${second.id}.mov`].sort(),
    );
    // Events no capture names are left over.
    writeFileSync(path.join(at.dir, `${first.id}.events.json`), '{}');
    await at.store.sweep(at.clock.clock.now(), new Set());
    assert.ok(!at.files().includes(`${first.id}.events.json`));
    assert.ok(at.files().includes(`${second.id}.events.json`));
    // Past seven days, it goes with the recording.
    await at.store.sweep(at.clock.clock.now() + 8 * 24 * 3_600_000, new Set());
    assert.deepEqual(at.files(), [CAPTURE_LIST]);
  });

  test('a sweep while recording leaves its notes alone', async () => {
    const at = setUp({ notes: 'on' });
    await at.recordings.start('screen');
    const { notes } = at.helper.recorders[0].request;
    assert.ok(existsSync(notes));
    await at.store.sweep(at.clock.clock.now(), new Set());
    assert.ok(existsSync(notes));
    await at.recordings.stop();
    assert.ok(!existsSync(notes));
  });

  test('the next core keeps them, from a recording left half-way', async () => {
    const clock = fakeClock();
    const at = setUp({ clock, notes: 'on' });
    await at.recordings.start('screen', { shortcuts: true });
    at.recordings.close();
    await until(() => at.helper.recorders[0].finished);
    const next = setUp({ dir: at.dir, clock, notes: 'on' });
    clock.set(clock.clock.now() + SETTLE_MS * 2);
    for (const name of readdirSync(at.dir)) {
      const when = new Date(clock.clock.now() - SETTLE_MS * 2);
      utimesSync(path.join(at.dir, name), when, when);
    }
    await next.recordings.keepLeftovers();
    assert.equal(next.kept.length, 1);
    const events = await next.store.events(next.kept[0].id);
    assert.deepEqual(events?.shortcuts, [[1, ['command'], 'S']]);
  });
});
