// SPDX-License-Identifier: GPL-3.0-or-later
// Sound: Next Output moves sound to the next of the outputs chosen, with a
// note at the bottom of the screen. Once headphones go, the speakers sound
// goes to are set to the volume chosen. Mute All Microphones mutes every
// input, any connected later too, with a note and a red sign in the menu
// bar, until it is unmuted, which puts every device back as it was.
//
// The one owner of what is kept of all three, and of the helper's watch on
// the devices, which runs only while one of them needs it and the launcher
// is on. Every change to the devices goes through one queue, so a command
// and the watch never change them at once. The rules are in
// shared/launcher/sound.ts; the Mac helper, passed in, lists the devices
// and changes them. No Electron import.
import type { AudioChange, AudioState } from '../../../shared/helper/protocol';
import type { OverlayView } from '../../../shared/launcher/overlay';
import {
  afterHeadphones,
  type KeptOutput,
  type LastOutput,
  micsOverlay,
  muteAll,
  nextOutput,
  outputOverlay,
  outputsOf,
  readSound,
  SOUND_OUTPUTS_COMMAND,
  type SoundKept,
  speakerChange,
  SPEAKER_VOLUME_TITLES,
  SPEAKER_VOLUMES,
  type SpeakerVolume,
  unmuteAll,
} from '../../../shared/launcher/sound';
import type { RunDone, RunResult } from '../../../shared/launcher/types';
import type { FormField, FormResult } from '../../../shared/launcher/views';
import {
  appHelperProgram,
  type HelperError,
  runHelper,
} from '../../helper/run';
import {
  type HelperWatch,
  watchHelper,
  type WatchListener,
} from '../../helper/watch';
import type { Views } from '../views';

/** What Sound asks of the Mac helper. */
export interface SoundHelper {
  devices(): Promise<AudioState>;
  /** Makes each change, then `output` the default output. */
  set(
    changes: AudioChange[],
    output?: string,
  ): Promise<{ state: AudioState; failed: string[] }>;
  /** Watches the devices until stopped. */
  watch(listener: WatchListener): HelperWatch;
}

/** The app's own helper. */
export const appSoundHelper: SoundHelper = {
  devices: () => runHelper('audio-devices', {}),
  set: (changes, output) =>
    runHelper(
      'audio-set',
      output === undefined ? { changes } : { changes, output },
    ),
  watch: (listener) =>
    watchHelper({ program: appHelperProgram }, 'watch-audio', listener),
};

export interface SoundDeps {
  /** The helper, or null where there is none. */
  helper: () => SoundHelper | null;
  kept: () => SoundKept;
  keep: (kept: SoundKept) => void;
  /** Asks the launcher's screen for an overlay; whether it could. */
  overlay: (view: OverlayView) => boolean;
  hidePanel: () => Promise<void>;
  /** The panel's views: outputs are chosen in a form. */
  views: Pick<Views, 'pushForm'>;
  /** Whether the microphones are muted has changed: the menu bar says
   *  so. */
  changed: () => void;
  /** The tests' hidden mode: no device is ever watched or changed. */
  hidden: boolean;
  /** Calls `fn` after `ms`; what it gives back cancels it. */
  later?: (fn: () => void, ms: number) => () => void;
  now?: () => number;
}

/** How long a watch that ended waits before it is started again, at
 *  first and at most: each that ends soon after starting doubles it. */
export const WATCH_RETRY_MS = 2000;
export const WATCH_RETRY_MOST_MS = 5 * 60_000;
/** A watch that ran this long ended by chance: the next wait is short. */
const WATCH_HEALTHY_MS = 60_000;

/** The form's fields for outputs start so, before the uid. */
const OUTPUT_FIELD = 'output:';
const LEAVE = 'leave';

const wait = (fn: () => void, ms: number) => {
  const timer = setTimeout(fn, ms);
  // A wait alone doesn't keep the core running.
  timer.unref();
  return () => clearTimeout(timer);
};

const note = (toast: string): RunDone => ({ kind: 'done', hide: false, toast });

const notHere = 'Sound devices can’t be changed on this Mac';

export class Sound {
  /** Whether it may watch: the launcher is on. */
  private on = false;
  private watch: HelperWatch | null = null;
  /** Cancels the wait before a watch is started again. */
  private retry: (() => void) | null = null;
  private retryMs = WATCH_RETRY_MS;
  private watchStarted = 0;
  /** The output sound went to, as last told by the watch. */
  private lastOutput: LastOutput | null = null;
  /** Every change to the devices, one after another. */
  private queue: Promise<unknown> = Promise.resolve();
  /** The devices last told by the watch, not yet acted on; one is enough,
   *  as each tells all there is. */
  private latest: AudioState | null = null;

  constructor(private readonly deps: SoundDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private helper(): SoundHelper | null {
    return this.deps.hidden ? null : this.deps.helper();
  }

  /** Runs `work` once every change before it is done. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Whether the microphones are muted, for the menu bar. */
  micsMuted(): boolean {
    return this.deps.kept().micsMuted;
  }

  /** The launcher turned on: the devices are watched, if anything needs
   *  it. */
  start(): void {
    this.on = true;
    this.sync();
  }

  /** The core stops: nothing is watched. What is kept stays, so the
   *  microphones are still muted when it starts again. */
  stop(): void {
    this.on = false;
    this.sync();
  }

  /** What is kept changed: the watch follows it. */
  sync(): void {
    const kept = this.deps.kept();
    const want =
      this.on &&
      !this.deps.hidden &&
      (kept.micsMuted || kept.saved.length > 0 || kept.speakerVolume !== null);
    if (!want) {
      this.retry?.();
      this.retry = null;
      this.retryMs = WATCH_RETRY_MS;
      const watch = this.watch;
      this.watch = null;
      this.lastOutput = null;
      this.latest = null;
      watch?.stop();
      return;
    }
    if (this.watch || this.retry) return;
    const helper = this.helper();
    if (!helper) return;
    this.watchStarted = this.now();
    // Only the watch under way is listened to: one stopped, or replaced,
    // may still say something as it goes.
    let mine: HelperWatch | null = null;
    const watch = helper.watch({
      onState: (state) => {
        if (mine && this.watch === mine) this.told(state);
      },
      onEnd: (error) => {
        if (mine && this.watch === mine) this.ended(error);
      },
    });
    mine = watch;
    this.watch = watch;
  }

  /** A watch ended by itself: it is started again a little later, waiting
   *  longer each time one ends soon after starting. */
  private ended(error: HelperError): void {
    this.watch = null;
    this.lastOutput = null;
    console.warn('[launcher] The sound devices are no longer watched:', error);
    if (error.code === 'unsupported-os') return;
    if (this.now() - this.watchStarted >= WATCH_HEALTHY_MS) {
      this.retryMs = WATCH_RETRY_MS;
    }
    const ms = this.retryMs;
    this.retryMs = Math.min(this.retryMs * 2, WATCH_RETRY_MOST_MS);
    this.retry = (this.deps.later ?? wait)(() => {
      this.retry = null;
      this.sync();
    }, ms);
  }

  /** The watch told of the devices: what is kept is put into effect. */
  private told(state: AudioState): void {
    const waiting = this.latest !== null;
    this.latest = state;
    if (waiting) return;
    this.serial(async () => {
      const latest = this.latest;
      this.latest = null;
      if (latest) await this.enforce(latest);
    }).catch((error) =>
      console.warn('[launcher] The sound devices couldn’t be changed:', error),
    );
  }

  /** Mutes any microphone that isn't, while they are to be; puts back any
   *  that wasn't connected when they were unmuted; and sets the speakers
   *  once headphones go. */
  private async enforce(state: AudioState): Promise<void> {
    const helper = this.helper();
    if (!helper || !this.watch) return;
    const kept = this.deps.kept();
    const changes: AudioChange[] = [];
    if (kept.micsMuted) {
      const muting = muteAll(state, kept.saved);
      if (muting.saved.length !== kept.saved.length) {
        this.deps.keep({ ...kept, saved: muting.saved });
      }
      changes.push(...muting.changes);
    } else if (kept.saved.length > 0) {
      const { changes: back, left } = unmuteAll(state, kept.saved);
      if (back.length > 0) this.deps.keep({ ...kept, saved: left });
      changes.push(...back);
    }
    const after = afterHeadphones(this.lastOutput, state);
    this.lastOutput = after.last;
    if (after.speakers && kept.speakerVolume !== null) {
      changes.push(speakerChange(after.speakers, kept.speakerVolume));
    }
    if (changes.length === 0) return;
    const { failed } = await helper.set(changes);
    this.keepFailed(failed, kept.saved);
    // Putting them back is done: nothing more needs watching for it.
    this.sync();
  }

  /** Those whose putting back failed are kept, to be tried again. */
  private keepFailed(failed: readonly string[], before: SoundKept['saved']) {
    const kept = this.deps.kept();
    if (kept.micsMuted || failed.length === 0) return;
    const again = before.filter(
      ({ uid }) =>
        failed.includes(uid) && !kept.saved.some((one) => one.uid === uid),
    );
    if (again.length > 0) {
      this.deps.keep({ ...kept, saved: [...kept.saved, ...again] });
    }
  }

  /** Next Output: sound goes to the next output chosen, and a note says
   *  which. */
  async next(): Promise<RunResult> {
    const helper = this.helper();
    if (!helper) throw new Error(notHere);
    return this.serial(async () => {
      const state = await helper.devices();
      const { cycle } = this.deps.kept();
      const target = nextOutput(cycle, state);
      if (!target) {
        throw new Error(
          cycle.length > 0
            ? 'None of the outputs chosen is connected'
            : 'There’s no sound output to switch to',
        );
      }
      if (target.uid !== state.output) {
        const { failed } = await helper.set([], target.uid);
        if (failed.includes(target.uid)) {
          throw new Error('macOS didn’t switch the sound output');
        }
      }
      await this.deps.hidePanel();
      this.deps.overlay(outputOverlay(target.name));
      return { kind: 'done', hide: true };
    });
  }

  /** Mute All Microphones, run as a hotkey would: unmutes them if they
   *  are muted. */
  toggle(): Promise<RunResult> {
    return this.deps.kept().micsMuted ? this.unmute() : this.mute();
  }

  /** Mutes every microphone, and any connected later, until unmuted. */
  async mute(): Promise<RunResult> {
    const helper = this.helper();
    if (!helper) throw new Error(notHere);
    return this.serial(async () => {
      const state = await helper.devices();
      const kept = this.deps.kept();
      const { changes, saved, cannot } = muteAll(state, kept.saved);
      // Kept before anything changes, so whatever happens next, each is
      // put back as it was.
      this.deps.keep({ ...kept, micsMuted: true, saved });
      this.deps.changed();
      this.sync();
      const failed =
        changes.length > 0 ? (await helper.set(changes)).failed : [];
      const named = [
        ...cannot,
        ...saved
          .filter(({ uid }) => failed.includes(uid))
          .map(({ name }) => name),
      ];
      await this.deps.hidePanel();
      this.deps.overlay(micsOverlay(true, named));
      return { kind: 'done', hide: true };
    });
  }

  /** Puts every microphone back as it was before it was muted. */
  async unmute(): Promise<RunResult> {
    if (!this.deps.kept().micsMuted) {
      return note('The microphones aren’t muted');
    }
    const helper = this.helper();
    if (!helper) throw new Error(notHere);
    return this.serial(async () => {
      await this.putBack(helper);
      await this.deps.hidePanel();
      this.deps.overlay(micsOverlay(false));
      return { kind: 'done', hide: true };
    });
  }

  /** Unmutes, keeping what couldn't be put back yet for later. */
  private async putBack(helper: SoundHelper): Promise<void> {
    const state = await helper.devices();
    const kept = this.deps.kept();
    const { changes, left } = unmuteAll(state, kept.saved);
    this.deps.keep({ ...kept, micsMuted: false, saved: left });
    this.deps.changed();
    if (changes.length > 0) {
      const { failed } = await helper.set(changes);
      this.keepFailed(failed, kept.saved);
    }
    this.sync();
  }

  /**
   * Before the launcher is turned off or reset: the microphones are put
   * back as they were, as no menu bar sign would say they are muted. Where
   * the helper can't be asked, what to put back is kept for when it can.
   * Never fails.
   */
  async release(): Promise<void> {
    const kept = this.deps.kept();
    const helper = this.helper();
    if (!helper || (!kept.micsMuted && kept.saved.length === 0)) return;
    await this.serial(() => this.putBack(helper)).catch((error) =>
      console.warn('[launcher] The microphones couldn’t be put back:', error),
    );
  }

  /** Sound Outputs: which outputs Next Output goes through, and the
   *  speakers' volume once headphones go. */
  async form(): Promise<RunResult> {
    const helper = this.helper();
    if (!helper) return note(notHere);
    const state = await helper.devices();
    const kept = this.deps.kept();
    const choices: KeptOutput[] = [...kept.cycle];
    const connected = outputsOf(state).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const { uid, name } of connected) {
      if (!choices.some((one) => one.uid === uid)) choices.push({ uid, name });
    }
    if (choices.length === 0) return note('There are no sound outputs');
    const ticked = new Set(kept.cycle.map(({ uid }) => uid));
    const fields: FormField[] = [
      {
        id: 'speakers',
        kind: 'dropdown',
        label: 'When Headphones Disconnect',
        value: kept.speakerVolume === null ? LEAVE : String(kept.speakerVolume),
        options: [
          { value: LEAVE, label: 'Leave the Volume' },
          ...SPEAKER_VOLUMES.map((percent) => ({
            value: String(percent),
            label: `Set Speakers to ${SPEAKER_VOLUME_TITLES[percent]}`,
          })),
        ],
        hint: 'Next Output goes through the ticked outputs in this order, or through every output with none ticked.',
      },
      ...choices.map(
        ({ uid, name }): FormField => ({
          id: `${OUTPUT_FIELD}${uid}`,
          kind: 'checkbox',
          label: connected.some((one) => one.uid === uid)
            ? name
            : `${name} (Not Connected)`,
          value: ticked.has(uid),
        }),
      ),
    ];
    return this.deps.views.pushForm(
      {
        type: 'form',
        title: SOUND_OUTPUTS_COMMAND.title,
        submit: 'Save',
        fields,
      },
      (values): FormResult => {
        const now = this.deps.kept();
        const speakers = Number(values.speakers);
        // Read as what is kept on disk is, so only what is sound is kept.
        const chosen = readSound({
          ...now,
          cycle: choices.filter(
            ({ uid }) => values[`${OUTPUT_FIELD}${uid}`] === true,
          ),
          speakerVolume:
            values.speakers === LEAVE ? null : (speakers as SpeakerVolume),
        });
        this.deps.keep(chosen);
        this.sync();
        return { kind: 'done', hide: false, pop: true, toast: said(chosen) };
      },
    );
  }
}

/** What saving the form says. */
function said({ cycle, speakerVolume }: SoundKept): string {
  const outputs =
    cycle.length === 0
      ? 'Next Output goes through every output'
      : cycle.length === 1
        ? `Next Output goes to ${cycle[0].name}`
        : `Next Output goes through ${cycle.length} outputs`;
  return speakerVolume === null
    ? outputs
    : `${outputs}; speakers go to ${SPEAKER_VOLUME_TITLES[speakerVolume]} when headphones disconnect`;
}
