// SPDX-License-Identifier: GPL-3.0-or-later
// Speak to Type: hold a key (⌥Space unless the launcher has it) and speak,
// or tap it to start and tap it again to stop. While it listens, a HUD at
// the bottom of the screen shows how loud the microphone hears the person,
// and ⎋ cancels. What was heard is handed on to be typed.
//
// The one owner of its key's rule on the input monitor, of the capture
// under way and of its HUD. The key is taken from the app it is pressed in
// by the monitor's one tap; the microphone is heard by the Mac helper, one
// capture at a time, started as the key goes down and ended as it is let
// go. What is heard goes, as it is heard, to what writes it as words and
// types them (speakTyping.ts). The rules are pure, in
// shared/launcher/speakToType.ts. No Electron import, so the tests run it
// with a fake monitor and a fake helper.
import type {
  CaptureLine,
  MicrophoneAccess,
} from '../../../shared/helper/protocol';
import { CAPTURE_RATE } from '../../../shared/helper/protocol';
import type { InputMatch, RulesPart } from '../../../shared/input/rules';
import type { LauncherSound } from '../../../shared/launcher/effects';
import type { OverlayView } from '../../../shared/launcher/overlay';
import {
  CaptureBuffer,
  chunkDb,
  ESCAPE_KEY_CODE,
  isListening,
  listeningHud,
  meterOfDb,
  meterStep,
  refusalHud,
  SPEAK_HUD_ID,
  SPEAK_IDLE,
  SPEAK_LEAST_MS,
  SPEAK_MOST_MS,
  type SpeakAction,
  type SpeakCapture,
  type SpeakEvent,
  speakKeyOf,
  type SpeakMachine,
  type SpeakRefusal,
  speakStatus,
  speakStep,
  speakStrokeOf,
  type SpeakToTypeStatus,
} from '../../../shared/launcher/speakToType';
import {
  appHelperProgram,
  type HelperError,
  runHelper,
} from '../../helper/run';
import {
  type FinishingWatch,
  watchHelper,
  type WatchListener,
} from '../../helper/watch';
import type { InputMonitor } from '../../input/monitor';
import type { SpeakTypist, SpeakTyping } from './speakTyping';

/** A microphone the person can choose. */
export interface Microphone {
  uid: string;
  name: string;
}

/** What Speak to Type asks of the Mac helper. */
export interface SpeakHelper {
  /** Whether Offlane may use the microphone; macOS asks first, if `ask`
   *  and the person never was. */
  access(ask: boolean): Promise<MicrophoneAccess>;
  /** Hears `device` (or the default input, for null) until finished or
   *  stopped. */
  capture(
    device: string | null,
    listener: WatchListener<'capture-microphone'>,
  ): FinishingWatch;
  /** The input devices connected now. */
  microphones(): Promise<Microphone[]>;
}

/** The app's own helper. */
export const appSpeakHelper: SpeakHelper = {
  access: async (ask) => (await runHelper('microphone-access', { ask })).access,
  capture: (device, listener) =>
    watchHelper({ program: appHelperProgram }, 'capture-microphone', listener, {
      device,
    }),
  microphones: async () => {
    const state = await runHelper('audio-devices', {});
    return state.devices
      .filter((device) => device.input !== null)
      .map(({ uid, name }) => ({ uid, name }));
  },
};

/** The settings it goes by. */
export interface SpeakSettings {
  on: boolean;
  /** The key chosen, as accelerator text; null for the one it starts
   *  with. */
  key: string | null;
  /** The microphone chosen, by uid; null for the Mac's default input. */
  microphone: string | null;
  /** The launcher's own hotkey, which it never takes. */
  launcherHotkey: string;
}

export interface SpeakToTypeDeps {
  /** The one input monitor, shared with every feature that watches keys. */
  monitor: Pick<InputMonitor, 'set' | 'remove' | 'status' | 'ask'>;
  /** The helper, or null where there is none. */
  helper: () => SpeakHelper | null;
  settings: () => SpeakSettings;
  /** Whether it may listen at all: the launcher is on, and this isn't the
   *  tests' hidden mode. */
  active: () => boolean;
  /** Asks the launcher's screen for an overlay; whether it could. */
  overlay: (view: OverlayView) => boolean;
  hideOverlay: (id: string) => void;
  /** Plays a sound as it starts and stops listening, if the person wants
   *  them. */
  sound?: (sound: LauncherSound) => void;
  /** What was heard, once the key is let go. */
  heard?: (capture: SpeakCapture) => void;
  /** What writes what is heard as words, and types them: given the sound
   *  as it comes, so most is written by the time the key is let go.
   *  Without it, nothing is typed. */
  typist?: Pick<SpeakTypist, 'begin' | 'cancelAll' | 'engineName'>;
  /** Calls `fn` after `ms`; what it gives back cancels it. */
  later?: (fn: () => void, ms: number) => () => void;
  now?: () => number;
  log?: (message: string) => void;
}

/** Its name on the input monitor. */
export const SPEAK_OWNER = 'speak-to-type';
/** The HUD is drawn again at most this often. */
export const HUD_EVERY_MS = 80;

const wait = (fn: () => void, ms: number) => {
  const timer = setTimeout(fn, ms);
  // A wait alone doesn't keep the core running.
  timer.unref();
  return () => clearTimeout(timer);
};

/** Samples from base64, as the helper sends them: 16-bit, little-endian,
 *  as every Mac and these tests' machines are. Copied, so they line up. */
export function samplesOf(base64: string): Int16Array {
  const bytes = Uint8Array.from(Buffer.from(base64, 'base64'));
  return new Int16Array(bytes.buffer, 0, bytes.length >> 1);
}

/** A go under way. */
interface Listening {
  /** Which go this is: what an earlier one says late is ignored. */
  go: number;
  watch: FinishingWatch;
  buffer: CaptureBuffer;
  app: string;
  at: number;
  device: string | null;
  key: string;
  level: number;
  levelAt: number;
  hudAt: number;
  /** Cancels the wait for it to have listened as long as it may. */
  cancelLimit: () => void;
  /** Where what is heard goes to be typed; null without a typist. */
  typing: SpeakTyping | null;
}

export class SpeakToType {
  private machine: SpeakMachine = SPEAK_IDLE;
  private listening: Listening | null = null;
  private go = 0;
  private secure = false;
  /** Whether the microphone is allowed, as last asked; null until then. */
  private microphone: MicrophoneAccess | null = null;
  /** The rules last given to the monitor, so the same aren't given again;
   *  null while none are. */
  private given: string | null = null;
  /** The monitor refused the key: another feature has it. */
  private taken = false;
  /** The goes being finished: their helpers are writing what they still
   *  held. */
  private readonly finishing = new Set<Listening>();

  constructor(private readonly deps: SpeakToTypeDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private log(message: string): void {
    (this.deps.log ?? console.warn)(`[speak] ${message}`);
  }

  /** The key it listens for now. */
  private key(): string {
    const settings = this.deps.settings();
    return speakKeyOf(settings.key, settings.launcherHotkey);
  }

  /** Whether the key may be listened for: on, allowed to, and not the
   *  launcher's. */
  private wanted(): boolean {
    const settings = this.deps.settings();
    if (!settings.on || !this.deps.active()) return false;
    return this.key() !== settings.launcherHotkey;
  }

  /**
   * Gives the monitor its rules, or takes them away, as the settings and
   * the launcher now are: after any change to either. Turning it off
   * cancels what is being heard.
   */
  sync(): void {
    if (!this.wanted()) {
      this.release();
      this.cancel(null);
      // Nor is anything still being written typed.
      this.deps.typist?.cancelAll();
      return;
    }
    const stroke = speakStrokeOf(this.key());
    if (!stroke) {
      this.release();
      return;
    }
    const key = { id: 'key', key: stroke.key, mods: stroke.mods };
    const rules: RulesPart = {
      swallow: this.listening
        ? [key, { id: 'cancel', key: ESCAPE_KEY_CODE }]
        : [key],
    };
    const text = JSON.stringify(rules);
    if (text === this.given) return;
    const feature = {
      rules,
      match: (match: InputMatch) => this.matched(match),
      secureInput: (on: boolean) => this.secureChanged(on),
    };
    let set = this.deps.monitor.set(SPEAK_OWNER, feature);
    if (!set.ok && this.listening) {
      // ⎋ is another feature's: the key alone is listened for, and ⎋ goes
      // on to the app.
      set = this.deps.monitor.set(SPEAK_OWNER, {
        ...feature,
        rules: { swallow: [key] },
      });
    }
    if (!set.ok) {
      this.log(`The key was refused: ${set.error}`);
      this.taken = true;
      this.release();
      this.cancel(null);
      return;
    }
    this.taken = false;
    this.given = text;
  }

  private release(): void {
    if (this.given === null) return;
    this.given = null;
    this.deps.monitor.remove(SPEAK_OWNER);
  }

  /**
   * The person turned it on: macOS asks for what it needs that hasn't
   * been asked for, and only now. Input Monitoring and Accessibility are
   * asked at once; the microphone once that is done.
   */
  async turningOn(): Promise<void> {
    const status = this.deps.monitor.status();
    if (!status.access.listen) this.deps.monitor.ask('listen');
    if (!status.access.post) this.deps.monitor.ask('post');
    await this.askMicrophone(true);
  }

  /** Asks whether the microphone is allowed again, as Settings shows. */
  async refresh(): Promise<void> {
    await this.askMicrophone(false);
  }

  private async askMicrophone(ask: boolean): Promise<void> {
    const helper = this.deps.helper();
    if (!helper) return;
    try {
      this.microphone = await helper.access(ask);
    } catch (error) {
      this.log(`The microphone couldn’t be asked about: ${describe(error)}`);
    }
  }

  status(): SpeakToTypeStatus {
    const monitor = this.deps.monitor.status();
    return speakStatus({
      tap: monitor.available,
      helper: this.deps.helper() !== null,
      access: monitor.access,
      microphone: this.microphone,
      key: this.key(),
      launcherHotkey: this.deps.settings().launcherHotkey,
      taken: this.taken,
      engine: this.deps.typist?.engineName() ?? null,
    });
  }

  /** The microphones the person can choose from. */
  async microphones(): Promise<Microphone[]> {
    const helper = this.deps.helper();
    return helper ? helper.microphones() : [];
  }

  /** Whether it is listening now. */
  isListening(): boolean {
    return this.listening !== null;
  }

  /** The core is stopping: nothing is heard, and the key goes back. */
  stop(): void {
    this.release();
    this.cancel(null);
    this.deps.typist?.cancelAll();
  }

  private matched(match: InputMatch): void {
    if (match.id === 'cancel') {
      if (match.kind === 'down') this.step({ type: 'cancel' }, match);
      return;
    }
    if (match.id !== 'key') return;
    if (match.kind === 'down') this.step({ type: 'down', at: match.at }, match);
    else if (match.kind === 'up')
      this.step({ type: 'up', at: match.at }, match);
  }

  private step(event: SpeakEvent, match: InputMatch | null): void {
    const next = speakStep(this.machine, event);
    this.machine = next.machine;
    this.act(next.action, match);
  }

  private act(action: SpeakAction, match: InputMatch | null): void {
    switch (action) {
      case 'start':
        // A capture left from a press whose coming up was missed goes.
        if (this.listening) this.cancel(null);
        this.start(match);
        return;
      case 'finish':
        void this.finish();
        return;
      case 'cancel':
        this.cancel(null);
        return;
      case 'none':
        // Let go after a tap: it goes on listening, as the HUD says.
        if (this.listening && this.machine.phase === 'latched') this.draw(true);
        return;
    }
  }

  /** Refuses to listen, with a note, and forgets the press. */
  private refuse(why: SpeakRefusal): void {
    this.machine =
      this.machine.phase === 'held' ? { phase: 'closing' } : SPEAK_IDLE;
    this.deps.overlay(refusalHud(why));
  }

  private start(match: InputMatch | null): void {
    // Nothing typed is heard while a password is: the monitor says so.
    if (this.secure) return this.refuse('secure-input');
    const helper = this.deps.helper();
    if (!helper) return this.refuse('not-available');
    if (this.microphone !== null && this.microphone !== 'allowed') {
      return this.refuse('microphone-not-allowed');
    }
    // Nothing is heard that nothing could write.
    let typing: SpeakTyping | null = null;
    if (this.deps.typist) {
      typing = this.deps.typist.begin();
      if (!typing) return this.refuse('no-engine');
    }
    const go = ++this.go;
    const buffer = new CaptureBuffer(undefined, (samples) => {
      try {
        typing?.hear(samples);
      } catch (error) {
        this.log(`What was heard couldn’t be handed on: ${describe(error)}`);
      }
    });
    const at = match?.at ?? this.now();
    let watch: FinishingWatch;
    try {
      watch = helper.capture(this.deps.settings().microphone, {
        onState: (line) => this.heardLine(go, line),
        onEnd: (error) => this.ended(go, error),
      });
    } catch (error) {
      this.log(`The microphone couldn’t start: ${describe(error)}`);
      typing?.cancel();
      return this.refuse('microphone-failed');
    }
    this.listening = {
      go,
      watch,
      buffer,
      app: match?.app ?? '',
      at,
      device: null,
      key: this.key(),
      level: 0,
      levelAt: this.now(),
      hudAt: 0,
      cancelLimit: (this.deps.later ?? wait)(() => {
        if (this.listening?.go === go) this.step({ type: 'full' }, null);
      }, SPEAK_MOST_MS),
      typing,
    };
    // ⎋ now cancels.
    this.sync();
    this.draw(true);
    this.play('listen-start');
  }

  private play(sound: LauncherSound): void {
    try {
      this.deps.sound?.(sound);
    } catch (error) {
      this.log(`The sound couldn’t be played: ${describe(error)}`);
    }
  }

  private heardLine(go: number, line: CaptureLine): void {
    const listening = this.listening?.go === go ? this.listening : null;
    // Lines written after a finish still count: they are its last words.
    const finishing =
      [...this.finishing].find((each) => each.go === go) ?? null;
    const into = listening ?? finishing;
    if (!into) return;
    if (line.type === 'started') {
      into.device = line.device;
      // It heard: macOS allows it.
      this.microphone = 'allowed';
      return;
    }
    const kept = into.buffer.push(line.seq, samplesOf(line.samples));
    if (kept === 'refused') {
      this.log('The microphone sent sound out of order');
      if (listening) {
        this.machine = SPEAK_IDLE;
        this.cancel('microphone-stopped');
      }
      return;
    }
    if (!listening) return;
    const now = this.now();
    const latest = listening.buffer.latest();
    const heard = latest ? meterOfDb(chunkDb(latest)) : 0;
    listening.level = meterStep(
      listening.level,
      heard,
      now - listening.levelAt,
    );
    listening.levelAt = now;
    if (kept === 'full') this.step({ type: 'full' }, null);
    else this.draw(false);
  }

  private ended(go: number, error: HelperError): void {
    if (this.listening?.go !== go) return;
    this.log(`The microphone ended: ${error.message}`);
    if (error.code === 'not-enabled') this.microphone = 'denied';
    const started = this.listening.device !== null;
    this.machine =
      this.machine.phase === 'held' ? { phase: 'closing' } : SPEAK_IDLE;
    this.cancel(
      error.code === 'not-enabled'
        ? 'microphone-not-allowed'
        : started
          ? 'microphone-stopped'
          : 'microphone-failed',
    );
  }

  /** Draws the HUD, at most every HUD_EVERY_MS unless `now`. */
  private draw(now: boolean): void {
    const listening = this.listening;
    if (!listening || !isListening(this.machine)) return;
    const at = this.now();
    if (!now && at - listening.hudAt < HUD_EVERY_MS) return;
    listening.hudAt = at;
    this.deps.overlay(
      listeningHud(
        this.machine.phase === 'held' ? 'held' : 'latched',
        listening.key,
        listening.level,
      ),
    );
  }

  /** Stops listening, keeps what the helper still held, and hands it on,
   *  unless too little was heard. */
  private async finish(): Promise<void> {
    const listening = this.listening;
    if (!listening) return;
    this.listening = null;
    this.finishing.add(listening);
    listening.cancelLimit();
    this.deps.hideOverlay(SPEAK_HUD_ID);
    this.play('listen-stop');
    // ⎋ goes back to the app.
    this.sync();
    await listening.watch.finish();
    this.finishing.delete(listening);
    const { buffer, typing } = listening;
    if (buffer.ms < SPEAK_LEAST_MS) {
      typing?.cancel();
      return;
    }
    const capture: SpeakCapture = {
      samples: buffer.take(),
      rate: CAPTURE_RATE,
      ms: buffer.ms,
      app: listening.app,
      device: listening.device,
      at: listening.at,
    };
    for (const handOn of [this.deps.heard, typing?.done.bind(typing)]) {
      try {
        handOn?.(capture);
      } catch (error) {
        this.log(`What was heard couldn’t be handed on: ${describe(error)}`);
      }
    }
  }

  /** Stops listening and lets go of what was heard, with a note if `why`;
   *  the HUD goes either way. */
  private cancel(why: SpeakRefusal | null): void {
    const listening = this.listening;
    if (this.machine.phase === 'latched') this.machine = SPEAK_IDLE;
    if (!listening) return;
    this.listening = null;
    listening.cancelLimit();
    listening.watch.stop();
    listening.typing?.cancel();
    if (why) this.deps.overlay(refusalHud(why));
    else this.deps.hideOverlay(SPEAK_HUD_ID);
    this.play('listen-stop');
    // ⎋ goes back to the app, if it is still listened for at all.
    if (this.given !== null) this.sync();
  }

  private secureChanged(on: boolean): void {
    this.secure = on;
    // A password field came forward while it listened: nothing more is
    // heard, and nothing heard is typed into it.
    if (on && this.listening) {
      this.machine =
        this.machine.phase === 'held' ? { phase: 'closing' } : SPEAK_IDLE;
      this.cancel('secure-input');
    }
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
