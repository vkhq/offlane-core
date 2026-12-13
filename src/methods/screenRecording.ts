// SPDX-License-Identifier: GPL-3.0-or-later
// Recordings of the screen as methods: starting one, pausing, resuming and
// stopping it, its state for the bar a face draws, and the person's choices
// of sound. Every one needs `launcher`, which only Offlane's own app holds
// and no grant ever may: a recording is of the person's screen, and may hold
// what their microphone and camera took. A recording is answered by its id,
// never its file; once stopped, it comes back with the effects that take it
// to What's Next?, which hold its path and so only reach the app's own
// process. Every argument is untrusted and checked here for its shape.
//
// Closing the connection cancels a start under way, never a recording: once
// macOS records, only the person stops it.
//
// No Electron import.
import {
  isRecordTarget,
  type RecordOptions,
} from '../../shared/capture/recording';
import type { Capture } from '../../shared/capture/types';
import type { Effect } from '../../shared/launcher/effects';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { ScreenRecordings } from '../capture/recording';

export type ScreenRecordingMethodsDeps = {
  recordings: Pick<
    ScreenRecordings,
    | 'start'
    | 'cancel'
    | 'pause'
    | 'resume'
    | 'stop'
    | 'state'
    | 'options'
    | 'setOptions'
  >;
  /** What the face does to take a recording kept to What's Next?: none
   *  where the launcher is off. */
  whatsNext: (capture: Capture) => Promise<Effect[]>;
};

/** A params object's fields; anything else is refused, so a caller can't
 *  hide data in a call. */
function fields(raw: unknown, names: readonly string[]) {
  const given = raw ?? {};
  if (typeof given !== 'object' || Array.isArray(given)) {
    throw new Error('Invalid request');
  }
  if (Object.keys(given).some((key) => !names.includes(key))) {
    throw new Error('Invalid request');
  }
  return given as Record<string, unknown>;
}

const SOUND = ['systemAudio', 'microphone', 'camera'] as const;

/** The choices of sound given, each a boolean where given at all. */
function soundOf(given: Record<string, unknown>): Partial<RecordOptions> {
  const sound: Partial<RecordOptions> = {};
  for (const name of SOUND) {
    const value = given[name];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') throw new Error('Invalid request');
    sound[name] = value;
  }
  return sound;
}

export function screenRecordingMethods(
  deps: ScreenRecordingMethodsDeps,
): Method<unknown, unknown>[] {
  const { recordings, whatsNext } = deps;
  const methods = [
    // Starts recording: the person picks an area or a window first, where
    // that is what was asked. Answers once macOS records, or with a null
    // state where they pressed Esc or it was cancelled.
    defineMethod({
      name: 'capture.record.start',
      scope: 'launcher',
      params: (raw) => {
        const given = fields(raw, ['target', ...SOUND]);
        if (!isRecordTarget(given.target)) throw new Error('Invalid request');
        return { target: given.target, sound: soundOf(given) };
      },
      run: async (ctx, { target, sound }) => ({
        state: await recordings.start(target, sound, ctx.signal),
      }),
    }),
    // Ends a start under way, from whichever caller began it.
    defineMethod({
      name: 'capture.record.cancel',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: () => ({ cancelled: recordings.cancel() }),
    }),
    defineMethod({
      name: 'capture.record.pause',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: () => ({ state: recordings.pause() }),
    }),
    defineMethod({
      name: 'capture.record.resume',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: () => ({ state: recordings.resume() }),
    }),
    // Stops and keeps it: the capture, without its file, and what the
    // face then does to show it in What's Next?.
    defineMethod({
      name: 'capture.record.stop',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: async () => {
        const capture = await recordings.stop();
        const effects = capture
          ? await whatsNext(capture).catch(() => [] as Effect[])
          : [];
        return { capture, effects };
      },
    }),
    // The state the bar is drawn from, as RECORDING_TOPIC tells it.
    defineMethod({
      name: 'capture.record.state',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: () => ({ state: recordings.state() }),
    }),
    defineMethod({
      name: 'capture.record.options',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: async () => ({ options: await recordings.options() }),
    }),
    defineMethod({
      name: 'capture.record.setOptions',
      scope: 'launcher',
      params: (raw) => soundOf(fields(raw, SOUND)),
      run: async (_ctx, change) => ({
        options: await recordings.setOptions(change),
      }),
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

export function addScreenRecordingMethods(
  registry: Registry,
  deps: ScreenRecordingMethodsDeps,
): void {
  for (const method of screenRecordingMethods(deps)) registry.add(method);
}
