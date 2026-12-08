// SPDX-License-Identifier: GPL-3.0-or-later
// Sound: which output comes next as devices come and go, that muting and
// unmuting put every microphone back exactly as it was, the speakers once
// headphones go, and the watch's life. The Mac helper is a fake that keeps
// devices in memory: nothing real is listed or changed.
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import type {
  AudioChange,
  AudioDevice,
  AudioState,
} from '../../shared/helper/protocol';
import { APP_COMMANDS, checkItemId } from '../../shared/launcher/commands';
import { overlayOf, type OverlayView } from '../../shared/launcher/overlay';
import {
  afterHeadphones,
  micsOverlay,
  MUTE_MICS_COMMAND,
  muteAll,
  NEXT_OUTPUT_COMMAND,
  nextOutput,
  outputOverlay,
  readSound,
  SOUND_OFF,
  SOUND_OUTPUTS_COMMAND,
  type SoundKept,
  UNMUTE_MICS_COMMAND,
  unmuteAll,
} from '../../shared/launcher/sound';
import type { RunDone } from '../../shared/launcher/types';
import type { FormValues, FormView } from '../../shared/launcher/views';
import { HelperError } from '../../src/helper/run';
import type { WatchListener } from '../../src/helper/watch';
import {
  Sound,
  type SoundHelper,
  WATCH_RETRY_MS,
} from '../../src/launcher/features/sound';
import { LauncherStore } from '../../src/launcher/store';
import type { SubmitForm } from '../../src/launcher/views';

const device = (uid: string, more: Partial<AudioDevice> = {}): AudioDevice => ({
  uid,
  name: uid,
  transport: 'usb',
  headphones: false,
  input: null,
  output: null,
  ...more,
});

const SPEAKERS = device('speakers', {
  name: 'Speakers',
  transport: 'built-in',
  output: { muted: false, volume: 0.7 },
});
const HEADPHONES = device('headphones', {
  name: 'Headphones',
  transport: 'bluetooth',
  headphones: true,
  input: { muted: false, volume: 0.9 },
  output: { muted: false, volume: 0.3 },
});
const DISPLAY = device('display', {
  name: 'Display',
  transport: 'hdmi',
  output: { muted: null, volume: null },
});
/** A microphone with a mute. */
const MIC = device('mic', {
  name: 'Mac Microphone',
  transport: 'built-in',
  input: { muted: false, volume: 0.6 },
});
/** One with only a volume. */
const USB_MIC = device('usb-mic', {
  name: 'USB Microphone',
  input: { muted: null, volume: 0.8 },
});
/** One with neither. */
const FIXED_MIC = device('fixed-mic', {
  name: 'Fixed Microphone',
  input: { muted: null, volume: null },
});

const stateOf = (
  devices: AudioDevice[],
  output: string | null = null,
  input: string | null = null,
): AudioState => ({ devices: structuredClone(devices), output, input });

/** The devices once `changes` are made, as macOS would make them. */
function apply(state: AudioState, changes: readonly AudioChange[]): AudioState {
  const next = structuredClone(state);
  for (const change of changes) {
    const side = next.devices.find(({ uid }) => uid === change.uid)?.[
      change.side
    ];
    if (!side) continue;
    if (change.muted !== undefined) side.muted = change.muted;
    if (change.volume !== undefined) side.volume = change.volume;
  }
  return next;
}

const kept = (more: Partial<SoundKept> = {}): SoundKept => ({
  ...SOUND_OFF,
  cycle: [],
  saved: [],
  ...more,
});

describe('what is kept, made safe', () => {
  test('outputs, a volume it offers, and how each input was', () => {
    const sound = {
      cycle: [{ uid: 'a', name: 'A' }],
      speakerVolume: 25,
      micsMuted: true,
      saved: [
        { uid: 'm', name: 'M', how: 'mute', muted: false },
        { uid: 'v', name: 'V', how: 'volume', volume: 0.4 },
      ],
    };
    assert.deepEqual(readSound(sound), sound);
  });

  test('anything unsound is dropped, and each uid kept once', () => {
    assert.deepEqual(readSound(null), SOUND_OFF);
    assert.deepEqual(
      readSound({
        cycle: [
          { uid: 'a', name: 'A' },
          { uid: 'a', name: 'Again' },
          { uid: '' },
        ],
        speakerVolume: 33,
        micsMuted: 'yes',
        saved: [
          { uid: 'm', name: 'M', how: 'mute', muted: 'no' },
          { uid: 'v', name: 'V', how: 'volume', volume: 2 },
          { uid: 'x', name: 'X', how: 'loud' },
          { uid: 'w', name: 'W', how: 'volume', volume: 0 },
        ],
      }),
      {
        cycle: [{ uid: 'a', name: 'A' }],
        speakerVolume: null,
        micsMuted: false,
        saved: [{ uid: 'w', name: 'W', how: 'volume', volume: 0 }],
      },
    );
  });
});

describe('Next Output’s order', () => {
  const cycle = [
    { uid: 'headphones', name: 'Headphones' },
    { uid: 'speakers', name: 'Speakers' },
    { uid: 'display', name: 'Display' },
  ];
  const all = [SPEAKERS, HEADPHONES, DISPLAY, MIC];

  test('the one after the default, in the order chosen, round again', () => {
    assert.equal(
      nextOutput(cycle, stateOf(all, 'headphones'))?.uid,
      'speakers',
    );
    assert.equal(nextOutput(cycle, stateOf(all, 'speakers'))?.uid, 'display');
    assert.equal(nextOutput(cycle, stateOf(all, 'display'))?.uid, 'headphones');
  });

  test('one not connected is passed over, and back in its place once it is', () => {
    const without = [SPEAKERS, DISPLAY];
    assert.equal(
      nextOutput(cycle, stateOf(without, 'display'))?.uid,
      'speakers',
    );
    assert.equal(
      nextOutput(cycle, stateOf(without, 'speakers'))?.uid,
      'display',
    );
    assert.equal(nextOutput(cycle, stateOf(all, 'display'))?.uid, 'headphones');
  });

  test('from an output not chosen, or none, the first chosen that is connected', () => {
    const other = device('other', { output: { muted: false, volume: 1 } });
    assert.equal(
      nextOutput(cycle, stateOf([...all, other], 'other'))?.uid,
      'headphones',
    );
    assert.equal(nextOutput(cycle, stateOf([DISPLAY], null))?.uid, 'display');
  });

  test('with only one connected, that one; with none, nothing', () => {
    assert.equal(
      nextOutput(cycle, stateOf([SPEAKERS], 'speakers'))?.uid,
      'speakers',
    );
    assert.equal(nextOutput(cycle, stateOf([MIC], null)), null);
  });

  test('with none chosen, every output, by name; never a microphone', () => {
    assert.equal(nextOutput([], stateOf(all, 'display'))?.uid, 'headphones');
    assert.equal(nextOutput([], stateOf(all, 'headphones'))?.uid, 'speakers');
    assert.equal(nextOutput([], stateOf(all, 'speakers'))?.uid, 'display');
    assert.equal(nextOutput([], stateOf([MIC], null)), null);
  });
});

describe('muting and unmuting', () => {
  test('by the mute where there is one, else by the volume', () => {
    const muting = muteAll(stateOf([MIC, USB_MIC, SPEAKERS]), []);
    assert.deepEqual(muting.changes, [
      { uid: 'mic', side: 'input', muted: true },
      { uid: 'usb-mic', side: 'input', volume: 0 },
    ]);
    assert.deepEqual(muting.saved, [
      { uid: 'mic', name: 'Mac Microphone', how: 'mute', muted: false },
      { uid: 'usb-mic', name: 'USB Microphone', how: 'volume', volume: 0.8 },
    ]);
    assert.deepEqual(muting.cannot, []);
  });

  test('one that can be neither is named, and nothing is kept of it', () => {
    const muting = muteAll(stateOf([MIC, FIXED_MIC]), []);
    assert.deepEqual(muting.cannot, ['Fixed Microphone']);
    assert.deepEqual(
      muting.saved.map(({ uid }) => uid),
      ['mic'],
    );
  });

  test('every device ends exactly as it was', () => {
    const quiet = device('quiet', {
      name: 'Quiet',
      input: { muted: true, volume: 0.2 },
    });
    const before = stateOf([MIC, USB_MIC, quiet, HEADPHONES, SPEAKERS]);
    const muting = muteAll(before, []);
    const muted = apply(before, muting.changes);
    for (const one of muted.devices) {
      if (!one.input) continue;
      assert.ok(one.input.muted === true || one.input.volume === 0, one.uid);
    }
    const { changes, left } = unmuteAll(muted, muting.saved);
    assert.deepEqual(left, []);
    assert.deepEqual(apply(muted, changes), before);
  });

  test('one muted already stays muted once unmuted', () => {
    const quiet = device('quiet', { input: { muted: true, volume: 1 } });
    const muting = muteAll(stateOf([quiet]), []);
    assert.deepEqual(muting.changes, []);
    assert.deepEqual(unmuteAll(stateOf([quiet]), muting.saved).changes, [
      { uid: 'quiet', side: 'input', muted: true },
    ]);
  });

  test('unmuted behind its back, it is muted again; what is put back stays the first', () => {
    const first = muteAll(stateOf([USB_MIC]), []);
    const turnedUp = stateOf([
      device('usb-mic', {
        name: 'USB Microphone',
        input: { muted: null, volume: 0.5 },
      }),
    ]);
    const again = muteAll(turnedUp, first.saved);
    assert.deepEqual(again.changes, [
      { uid: 'usb-mic', side: 'input', volume: 0 },
    ]);
    assert.deepEqual(again.saved, first.saved);
  });

  test('muting what is muted already changes nothing', () => {
    const before = stateOf([MIC, USB_MIC]);
    const muting = muteAll(before, []);
    const muted = apply(before, muting.changes);
    assert.deepEqual(muteAll(muted, muting.saved).changes, []);
  });

  test('one not connected while unmuting is left, to be put back when it is', () => {
    const muting = muteAll(stateOf([MIC, USB_MIC]), []);
    const { changes, left } = unmuteAll(stateOf([MIC]), muting.saved);
    assert.deepEqual(changes, [{ uid: 'mic', side: 'input', muted: false }]);
    assert.deepEqual(left, [
      { uid: 'usb-mic', name: 'USB Microphone', how: 'volume', volume: 0.8 },
    ]);
    assert.deepEqual(unmuteAll(stateOf([USB_MIC]), left).changes, [
      { uid: 'usb-mic', side: 'input', volume: 0.8 },
    ]);
  });
});

describe('headphones going', () => {
  const onHeadphones = stateOf([SPEAKERS, HEADPHONES], 'headphones');
  const onSpeakers = stateOf([SPEAKERS], 'speakers');
  const wasOn = { uid: 'headphones', headphones: true };

  test('disconnected, the speakers sound goes to now', () => {
    const after = afterHeadphones(wasOn, onSpeakers);
    assert.equal(after.speakers?.uid, 'speakers');
    assert.deepEqual(after.last, { uid: 'speakers', headphones: false });
  });

  test('unplugged from the Mac’s own socket: the same device, no longer headphones', () => {
    const plugged = device('built-in', {
      transport: 'built-in',
      headphones: true,
      output: { muted: false, volume: 0.2 },
    });
    const was = afterHeadphones(null, stateOf([plugged], 'built-in')).last;
    const unplugged = { ...plugged, headphones: false };
    assert.equal(
      afterHeadphones(was, stateOf([unplugged], 'built-in')).speakers?.uid,
      'built-in',
    );
  });

  test('moved away from headphones still connected, as Next Output does, nothing', () => {
    assert.equal(
      afterHeadphones(wasOn, stateOf([SPEAKERS, HEADPHONES], 'speakers'))
        .speakers,
      null,
    );
  });

  test('never when it isn’t known where sound went before, or it wasn’t headphones', () => {
    assert.equal(afterHeadphones(null, onSpeakers).speakers, null);
    assert.equal(
      afterHeadphones({ uid: 'display', headphones: false }, onSpeakers)
        .speakers,
      null,
    );
  });

  test('to other headphones, nothing', () => {
    const other = device('other', {
      headphones: true,
      output: { muted: false, volume: 1 },
    });
    assert.equal(
      afterHeadphones(wasOn, stateOf([other], 'other')).speakers,
      null,
    );
  });

  test('a moment with no output in between is remembered across', () => {
    const between = afterHeadphones(
      afterHeadphones(null, onHeadphones).last,
      stateOf([SPEAKERS], null),
    );
    assert.deepEqual(between.last, wasOn);
    assert.equal(between.speakers, null);
    assert.equal(
      afterHeadphones(between.last, onSpeakers).speakers?.uid,
      'speakers',
    );
  });
});

describe('the overlays', () => {
  test('each is one a screen would show, near the bottom, and clicks go through', () => {
    for (const view of [
      outputOverlay('Speakers'),
      micsOverlay(true),
      micsOverlay(true, ['Fixed Microphone']),
      micsOverlay(true, ['A', 'B']),
      micsOverlay(false),
    ]) {
      assert.deepEqual(overlayOf(view), view);
      assert.deepEqual(view.place, { at: 'bottom' });
      assert.equal(view.clickThrough, true);
    }
    assert.deepEqual(micsOverlay(true, ['Fixed Microphone']).content, {
      kind: 'hud',
      title: 'Microphones Muted',
      detail: 'Fixed Microphone can’t be muted',
      tone: 'warning',
    });
  });
});

/** A fake helper: devices in memory, changed as asked, and watches that
 *  the test tells of changes. */
function fakeHelper(start: AudioState, refuse: string[] = []) {
  const state = { now: structuredClone(start) };
  const sets: { changes: AudioChange[]; output?: string }[] = [];
  const watches: { listener: WatchListener; stopped: boolean }[] = [];
  const helper: SoundHelper = {
    devices: async () => structuredClone(state.now),
    set: async (changes, output) => {
      sets.push(output === undefined ? { changes } : { changes, output });
      const failed = changes
        .filter(({ uid }) => refuse.includes(uid))
        .map(({ uid }) => uid);
      state.now = apply(
        state.now,
        changes.filter(({ uid }) => !refuse.includes(uid)),
      );
      if (output !== undefined) {
        if (refuse.includes(output)) failed.push(output);
        else state.now.output = output;
      }
      return { state: structuredClone(state.now), failed };
    },
    watch: (listener) => {
      const watch = { listener, stopped: false };
      watches.push(watch);
      return { stop: () => (watch.stopped = true) };
    },
  };
  /** The devices change, as macOS changes them, and the watch says so. */
  const become = async (next: AudioState) => {
    state.now = structuredClone(next);
    const live = watches.filter(({ stopped }) => !stopped);
    for (const { listener } of live) listener.onState(structuredClone(next));
    await settle();
  };
  const live = () => watches.filter(({ stopped }) => !stopped);
  return { helper, state, sets, watches, become, live };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

function harness(
  start: AudioState,
  options: {
    kept?: SoundKept;
    refuse?: string[];
    helper?: boolean;
    hidden?: boolean;
  } = {},
) {
  const fake = fakeHelper(start, options.refuse);
  const box = {
    kept: options.kept ?? kept(),
    overlays: [] as OverlayView[],
    hidden: 0,
    changed: 0,
    form: null as { view: FormView; submit: SubmitForm } | null,
    timers: [] as { fn: () => void; ms: number; cancelled: boolean }[],
    now: 0,
  };
  const sound = new Sound({
    helper: () => (options.helper === false ? null : fake.helper),
    kept: () => box.kept,
    keep: (next) => (box.kept = readSound(next)),
    overlay: (view) => (box.overlays.push(view), true),
    hidePanel: async () => {
      box.hidden++;
    },
    views: {
      pushForm: (view, submit) => {
        box.form = { view, submit };
        return { kind: 'push', viewId: 'v1', view };
      },
    },
    changed: () => box.changed++,
    hidden: options.hidden ?? false,
    later: (fn, ms) => {
      const timer = { fn, ms, cancelled: false };
      box.timers.push(timer);
      return () => (timer.cancelled = true);
    },
    now: () => box.now,
  });
  const submit = async (values: FormValues) =>
    (await box.form!.submit(values)) as RunDone;
  return { sound, box, fake, submit };
}

describe('Next Output', () => {
  test('sound goes to the next output, the panel hides, and a note says which', async () => {
    const { sound, box, fake } = harness(
      stateOf([SPEAKERS, HEADPHONES], 'speakers'),
      {
        kept: kept({
          cycle: [
            { uid: 'speakers', name: 'Speakers' },
            { uid: 'headphones', name: 'Headphones' },
          ],
        }),
      },
    );
    assert.deepEqual(await sound.next(), { kind: 'done', hide: true });
    assert.equal(fake.state.now.output, 'headphones');
    assert.deepEqual(fake.sets, [{ changes: [], output: 'headphones' }]);
    assert.equal(box.hidden, 1);
    assert.deepEqual(box.overlays, [outputOverlay('Headphones')]);
  });

  test('with only the default connected, it is said and nothing is changed', async () => {
    const { sound, box, fake } = harness(stateOf([SPEAKERS], 'speakers'));
    await sound.next();
    assert.deepEqual(fake.sets, []);
    assert.deepEqual(box.overlays, [outputOverlay('Speakers')]);
  });

  test('refused, with nothing changed, when none chosen is connected', async () => {
    const { sound, box, fake } = harness(stateOf([SPEAKERS], 'speakers'), {
      kept: kept({ cycle: [{ uid: 'headphones', name: 'Headphones' }] }),
    });
    await assert.rejects(
      sound.next(),
      /None of the outputs chosen is connected/,
    );
    assert.deepEqual(fake.sets, []);
    assert.deepEqual(box.overlays, []);
    const none = harness(stateOf([MIC], null));
    await assert.rejects(none.sound.next(), /no sound output to switch to/);
  });

  test('refused where macOS didn’t switch, and where there is no helper', async () => {
    const refused = harness(stateOf([SPEAKERS, HEADPHONES], 'speakers'), {
      refuse: ['headphones'],
    });
    await assert.rejects(refused.sound.next(), /didn’t switch/);
    assert.deepEqual(refused.box.overlays, []);
    const missing = harness(stateOf([SPEAKERS]), { helper: false });
    await assert.rejects(missing.sound.next(), /can’t be changed on this Mac/);
    const hidden = harness(stateOf([SPEAKERS]), { hidden: true });
    await assert.rejects(hidden.sound.next(), /can’t be changed on this Mac/);
  });
});

describe('Mute All Microphones', () => {
  const devices = [SPEAKERS, MIC, USB_MIC, HEADPHONES];

  test('mutes every microphone, keeps how each was first, and says so', async () => {
    const { sound, box, fake } = harness(stateOf(devices, 'speakers', 'mic'));
    sound.start();
    assert.deepEqual(await sound.mute(), { kind: 'done', hide: true });
    assert.equal(box.kept.micsMuted, true);
    assert.equal(box.kept.saved.length, 3);
    assert.equal(sound.micsMuted(), true);
    assert.equal(box.changed, 1);
    for (const one of fake.state.now.devices) {
      if (one.input)
        assert.ok(one.input.muted === true || one.input.volume === 0);
    }
    // Outputs are never touched.
    assert.deepEqual(
      fake.state.now.devices.find(({ uid }) => uid === 'speakers'),
      SPEAKERS,
    );
    assert.deepEqual(box.overlays, [micsOverlay(true)]);
    assert.equal(fake.live().length, 1);
  });

  test('unmuting puts every device back exactly as it was, and the watch ends', async () => {
    const before = stateOf(devices, 'speakers', 'mic');
    const { sound, box, fake } = harness(before);
    sound.start();
    await sound.mute();
    await sound.unmute();
    assert.deepEqual(fake.state.now, before);
    assert.deepEqual(box.kept, kept());
    assert.equal(sound.micsMuted(), false);
    assert.equal(box.changed, 2);
    assert.deepEqual(box.overlays.at(-1), micsOverlay(false));
    assert.equal(fake.live().length, 0);
  });

  test('run again it unmutes: a hotkey is a switch', async () => {
    const before = stateOf(devices);
    const { sound, fake } = harness(before);
    await sound.toggle();
    assert.equal(sound.micsMuted(), true);
    await sound.toggle();
    assert.equal(sound.micsMuted(), false);
    assert.deepEqual(fake.state.now, before);
  });

  test('a microphone connected later is muted too, and put back with the rest', async () => {
    const { sound, box, fake } = harness(stateOf([MIC]));
    sound.start();
    await sound.mute();
    await fake.become(stateOf([fake.state.now.devices[0], USB_MIC]));
    assert.equal(
      fake.state.now.devices.find(({ uid }) => uid === 'usb-mic')?.input
        ?.volume,
      0,
    );
    assert.equal(box.kept.saved.length, 2);
    await sound.unmute();
    assert.deepEqual(fake.state.now, stateOf([MIC, USB_MIC]));
  });

  test('one unmuted behind its back is muted again', async () => {
    const { sound, fake } = harness(stateOf([MIC]));
    sound.start();
    await sound.mute();
    await fake.become(stateOf([MIC]));
    assert.equal(fake.state.now.devices[0].input?.muted, true);
  });

  test('one gone while unmuting is put back once it is connected again', async () => {
    const { sound, box, fake } = harness(stateOf([MIC, USB_MIC]));
    sound.start();
    await sound.mute();
    const mutedUsb = fake.state.now.devices[1];
    await fake.become(stateOf([fake.state.now.devices[0]]));
    await sound.unmute();
    assert.deepEqual(
      box.kept.saved.map(({ uid }) => uid),
      ['usb-mic'],
    );
    // Watched still, for it alone.
    assert.equal(fake.live().length, 1);
    await fake.become(stateOf([MIC, mutedUsb]));
    assert.deepEqual(fake.state.now, stateOf([MIC, USB_MIC]));
    assert.deepEqual(box.kept.saved, []);
    assert.equal(fake.live().length, 0);
  });

  test('one that can’t be muted is named in the note', async () => {
    const { sound, box } = harness(stateOf([MIC, FIXED_MIC]));
    await sound.mute();
    assert.deepEqual(box.overlays, [micsOverlay(true, ['Fixed Microphone'])]);
  });

  test('one macOS didn’t mute is named; one it didn’t put back is kept to try again', async () => {
    const muting = harness(stateOf([MIC, USB_MIC]), { refuse: ['usb-mic'] });
    await muting.sound.mute();
    assert.deepEqual(muting.box.overlays, [
      micsOverlay(true, ['USB Microphone']),
    ]);

    const back = harness(stateOf([MIC]), {
      kept: kept({
        micsMuted: true,
        saved: [
          { uid: 'mic', name: 'Mac Microphone', how: 'mute', muted: false },
        ],
      }),
      refuse: ['mic'],
    });
    await back.sound.unmute();
    assert.equal(back.box.kept.micsMuted, false);
    assert.deepEqual(
      back.box.kept.saved.map(({ uid }) => uid),
      ['mic'],
    );
  });

  test('unmuting when they aren’t muted says so and changes nothing', async () => {
    const { sound, fake } = harness(stateOf([MIC]));
    assert.deepEqual(await sound.unmute(), {
      kind: 'done',
      hide: false,
      toast: 'The microphones aren’t muted',
    });
    assert.deepEqual(fake.sets, []);
  });

  test('refused where there is no helper; nothing is kept', async () => {
    const { sound, box } = harness(stateOf([MIC]), { helper: false });
    await assert.rejects(sound.mute(), /can’t be changed on this Mac/);
    assert.deepEqual(box.kept, kept());
  });
});

describe('the speakers once headphones go', () => {
  const onHeadphones = stateOf([SPEAKERS, HEADPHONES], 'headphones');
  const onSpeakers = stateOf([SPEAKERS], 'speakers');

  test('are set to the volume chosen', async () => {
    const { sound, fake } = harness(onHeadphones, {
      kept: kept({ speakerVolume: 10 }),
    });
    sound.start();
    await fake.become(onHeadphones);
    await fake.become(onSpeakers);
    assert.deepEqual(fake.sets, [
      { changes: [{ uid: 'speakers', side: 'output', volume: 0.1 }] },
    ]);
    // Once; the speakers changing after that are the person's.
    await fake.become(fake.state.now);
    assert.equal(fake.sets.length, 1);
  });

  test('not when Next Output moves sound away from headphones still connected', async () => {
    const { sound, fake } = harness(onHeadphones, {
      kept: kept({ speakerVolume: 10 }),
    });
    sound.start();
    await fake.become(onHeadphones);
    await sound.next();
    await fake.become(fake.state.now);
    assert.deepEqual(fake.sets, [{ changes: [], output: 'speakers' }]);
  });

  test('not when sound was on the speakers already, nor before the first look', async () => {
    const { sound, fake } = harness(onSpeakers, {
      kept: kept({ speakerVolume: 0 }),
    });
    sound.start();
    await fake.become(onSpeakers);
    await fake.become(onSpeakers);
    assert.deepEqual(fake.sets, []);
  });

  test('left alone, with nothing watched, unless a volume is chosen', async () => {
    const { sound, fake } = harness(onHeadphones);
    sound.start();
    assert.equal(fake.watches.length, 0);
  });
});

describe('the watch', () => {
  test('runs only while something needs it and the launcher is on', async () => {
    const { sound, box, fake } = harness(stateOf([MIC]));
    sound.start();
    assert.equal(fake.watches.length, 0);
    box.kept = kept({ speakerVolume: 25 });
    sound.sync();
    assert.equal(fake.live().length, 1);
    sound.stop();
    assert.equal(fake.live().length, 0);
    sound.sync();
    assert.equal(fake.live().length, 0);
  });

  test('stopping the core keeps the microphones muted, and the watch picks up again', async () => {
    const { sound, box, fake } = harness(stateOf([MIC]));
    sound.start();
    await sound.mute();
    sound.stop();
    assert.equal(fake.live().length, 0);
    assert.equal(box.kept.micsMuted, true);
    assert.equal(fake.state.now.devices[0].input?.muted, true);
    sound.start();
    assert.equal(fake.live().length, 1);
  });

  test('one that ends is started again, later each time it ends soon', async () => {
    const { sound, box, fake } = harness(stateOf([MIC]), {
      kept: kept({ speakerVolume: 25 }),
    });
    sound.start();
    const crashed = new HelperError(
      'failed',
      'The Mac helper stopped unexpectedly.',
    );
    fake.watches[0].listener.onEnd(crashed);
    assert.equal(box.timers.length, 1);
    assert.equal(box.timers[0].ms, WATCH_RETRY_MS);
    box.timers[0].fn();
    assert.equal(fake.watches.length, 2);
    fake.watches[1].listener.onEnd(crashed);
    assert.equal(box.timers[1].ms, WATCH_RETRY_MS * 2);
    box.timers[1].fn();
    // One that ran a good while starts the waits afresh.
    box.now += 120_000;
    fake.watches[2].listener.onEnd(crashed);
    assert.equal(box.timers[2].ms, WATCH_RETRY_MS);
    // Turned off meanwhile, nothing is started again.
    sound.stop();
    assert.equal(box.timers[2].cancelled, true);
  });

  test('never started again where there is no helper', () => {
    const { sound, box, fake } = harness(stateOf([MIC]), {
      kept: kept({ speakerVolume: 25 }),
    });
    sound.start();
    fake.watches[0].listener.onEnd(
      new HelperError('unsupported-os', 'The Mac helper isn’t available here.'),
    );
    assert.equal(box.timers.length, 0);
  });

  test('a watch stopped or replaced is no longer listened to', async () => {
    const { sound, fake } = harness(stateOf([MIC]), {
      kept: kept({ micsMuted: true }),
    });
    sound.start();
    const old = fake.watches[0];
    sound.stop();
    old.listener.onState(stateOf([MIC]));
    await settle();
    assert.deepEqual(fake.sets, []);
  });

  test('in the tests’ hidden mode nothing is watched or changed', async () => {
    const { sound, fake } = harness(stateOf([MIC]), {
      hidden: true,
      kept: kept({ micsMuted: true, speakerVolume: 10 }),
    });
    sound.start();
    await sound.release();
    assert.equal(fake.watches.length, 0);
    assert.deepEqual(fake.sets, []);
  });
});

describe('turning the launcher off, or resetting it', () => {
  test('puts every microphone back as it was', async () => {
    const before = stateOf([MIC, USB_MIC]);
    const { sound, box, fake } = harness(before);
    sound.start();
    await sound.mute();
    sound.stop();
    await sound.release();
    assert.deepEqual(fake.state.now, before);
    assert.equal(box.kept.micsMuted, false);
    assert.equal(fake.live().length, 0);
  });

  test('without a helper, what to put back is kept for when there is one', async () => {
    const saved = [
      {
        uid: 'mic',
        name: 'Mac Microphone',
        how: 'mute' as const,
        muted: false,
      },
    ];
    const { sound, box } = harness(stateOf([MIC]), {
      helper: false,
      kept: kept({ micsMuted: true, saved }),
    });
    await sound.release();
    assert.deepEqual(box.kept.saved, saved);
  });
});

describe('Sound Outputs, in a form', () => {
  test('those chosen first, in order, then the rest connected by name', async () => {
    const { sound, box } = harness(
      stateOf([SPEAKERS, HEADPHONES, DISPLAY, MIC]),
      {
        kept: kept({
          cycle: [
            { uid: 'display', name: 'Display' },
            { uid: 'gone', name: 'Old Speakers' },
          ],
          speakerVolume: 25,
        }),
      },
    );
    const result = await sound.form();
    assert.equal(result.kind, 'push');
    assert.deepEqual(
      box.form!.view.fields.map((field) => [
        field.id,
        field.label,
        field.value,
      ]),
      [
        ['speakers', 'When Headphones Disconnect', '25'],
        ['output:display', 'Display', true],
        ['output:gone', 'Old Speakers (Not Connected)', true],
        ['output:headphones', 'Headphones', false],
        ['output:speakers', 'Speakers', false],
      ],
    );
  });

  test('saving keeps the choice and starts the watch for the speakers', async () => {
    const { sound, box, fake, submit } = harness(
      stateOf([SPEAKERS, HEADPHONES]),
    );
    sound.start();
    await sound.form();
    const done = await submit({
      speakers: '10',
      'output:headphones': true,
      'output:speakers': true,
    });
    assert.deepEqual(box.kept.cycle, [
      { uid: 'headphones', name: 'Headphones' },
      { uid: 'speakers', name: 'Speakers' },
    ]);
    assert.equal(box.kept.speakerVolume, 10);
    assert.equal(
      done.toast,
      'Next Output goes through 2 outputs; speakers go to 10% when headphones disconnect',
    );
    assert.equal(fake.live().length, 1);
    await sound.form();
    await submit({ speakers: 'leave' });
    assert.equal(box.kept.speakerVolume, null);
    assert.equal(fake.live().length, 0);
  });

  test('refused where there is no helper, or no output', async () => {
    const missing = harness(stateOf([SPEAKERS]), { helper: false });
    assert.deepEqual(await missing.sound.form(), {
      kind: 'done',
      hide: false,
      toast: 'Sound devices can’t be changed on this Mac',
    });
    const none = harness(stateOf([MIC]));
    assert.deepEqual(await none.sound.form(), {
      kind: 'done',
      hide: false,
      toast: 'There are no sound outputs',
    });
  });
});

describe('what Sound keeps in the launcher’s file', () => {
  async function folder() {
    return realpath(await mkdtemp(path.join(os.tmpdir(), 'olc-sound-')));
  }
  const muted = kept({
    cycle: [{ uid: 'speakers', name: 'Speakers' }],
    speakerVolume: 25,
    micsMuted: true,
    saved: [{ uid: 'mic', name: 'Mac Microphone', how: 'mute', muted: false }],
  });

  test('is kept across a restart, so muted microphones can be put back', async () => {
    const dir = await folder();
    try {
      const file = path.join(dir, 'launcher.json');
      const store = new LauncherStore(file);
      assert.deepEqual(store.sound(), SOUND_OFF);
      store.saveSound(muted);
      assert.deepEqual(new LauncherStore(file).sound(), muted);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('a reset forgets it; a backup neither carries nor replaces it', async () => {
    const dir = await folder();
    try {
      const store = new LauncherStore(path.join(dir, 'launcher.json'));
      store.saveSound(muted);
      assert.ok(!('sound' in store.backup()));
      store.restore(
        { ...store.backup(), sound: kept({ micsMuted: false }) },
        false,
      );
      assert.deepEqual(store.sound(), muted);
      store.reset();
      assert.deepEqual(store.sound(), SOUND_OFF);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('the commands', () => {
  test('are listed, and pass as commands', () => {
    for (const command of [
      NEXT_OUTPUT_COMMAND,
      SOUND_OUTPUTS_COMMAND,
      MUTE_MICS_COMMAND,
      UNMUTE_MICS_COMMAND,
    ]) {
      assert.ok(
        APP_COMMANDS.some(({ id }) => id === command.id),
        command.id,
      );
      assert.equal(
        checkItemId(command.id, new Set(), { has: () => false })?.kind,
        'command',
      );
    }
  });
});
