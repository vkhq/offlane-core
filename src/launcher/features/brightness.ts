// SPDX-License-Identifier: GPL-3.0-or-later
// External Display Brightness, once the person has turned it on in Settings
// › Launcher: each external display's brightness, and its contrast where it
// offers one, read and set over DDC/CI for the sliders in the menu bar's
// menu, and stepped on the display under the pointer by Brighten Display
// and Dim Display. The one owner of what was read from the displays and
// what is still to be sent to them. The messages and the maths are in
// shared/launcher/brightness.ts; the native part only carries bytes to and
// from a display, through calls Apple doesn't document. Where they aren't
// there it can't be turned on, and says so. No Electron import, so unit
// tests can load it with a fake native part.
import {
  BRIGHTNESS_OFF,
  type BrightnessLine,
  brightnessNote,
  type BrightnessStatus,
  brightnessStatus,
  CANT_REACH_DISPLAYS,
  displayAt,
  type ExternalDisplay,
  fromPercent,
  getVcpPacket,
  readExternalDisplays,
  readPoint,
  readVcpReply,
  setVcpPacket,
  stepValue,
  toPercent,
  VCP_BRIGHTNESS,
  VCP_CONTRAST,
  VCP_READ_LENGTH,
  type VcpCode,
  type VcpValue,
} from '../../../shared/launcher/brightness';
import type { RunDone } from '../../../shared/launcher/types';
import type { LauncherNative } from '../../native/launcher';

type Native = Pick<
  LauncherNative,
  'ddcReady' | 'externalDisplays' | 'ddcRead' | 'ddcWrite' | 'pointerLocation'
>;

/** How long a display is given between one message and the next: DDC/CI
 *  asks for at least this, and a display sent them faster drops some. */
export const DDC_GAP_MS = 50;
/** How long what was read from a display is trusted: the person may have
 *  changed it with the display's own buttons meanwhile. */
export const READ_FRESH_MS = 30_000;
/** How many times a display is asked for its brightness before it is
 *  taken not to answer, and for its contrast, which many don't have. */
export const BRIGHTNESS_TRIES = 3;
export const CONTRAST_TRIES = 2;

export interface BrightnessDeps {
  native: () => Native | null;
  /** Whether the person has turned it on. */
  on: () => boolean;
  /** The tests' hidden mode: no display is read or set. */
  hidden: boolean;
  /** Milliseconds since 1970: a test's own clock. */
  now?: () => number;
  /** Waits `ms`: a test's own clock. */
  pause?: (ms: number) => Promise<void>;
}

/** What is known of one display: each setting as it last read or was set,
 *  null where it didn't answer, and when it was read. */
interface Known {
  brightness: VcpValue | null;
  contrast: VcpValue | null;
  at: number;
}

const note = (toast: string): RunDone => ({ kind: 'done', hide: false, toast });

const FIELD = {
  [VCP_BRIGHTNESS]: 'brightness',
  [VCP_CONTRAST]: 'contrast',
} as const;

export class DisplayBrightness {
  private known = new Map<string, Known>();
  /** Reads under way, by display: a second ask waits for the first. */
  private reading = new Map<string, Promise<Known>>();
  /** The values still to be sent, by display and setting: a slider dragged
   *  sends only where it ended up, not every place it passed. */
  private wanted = new Map<string, number>();
  /** Every message to a display waits for the one before, and a moment
   *  more. Never rejects. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Counts each time all of it is forgotten: what was under way then
   *  isn't kept or sent. */
  private round = 0;

  constructor(private readonly deps: BrightnessDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private pause(ms: number): Promise<void> {
    return this.deps.pause
      ? this.deps.pause(ms)
      : new Promise((done) => setTimeout(done, ms));
  }

  /** The native part, if it has every call this needs and the private ones
   *  that reach a display were found on this Mac. */
  private native(): Required<Native> | null {
    if (this.deps.hidden) return null;
    const native = this.deps.native();
    if (
      !native?.ddcReady ||
      !native.externalDisplays ||
      !native.ddcRead ||
      !native.ddcWrite ||
      !native.pointerLocation
    ) {
      return null;
    }
    try {
      return native.ddcReady() === true ? (native as Required<Native>) : null;
    } catch {
      return null;
    }
  }

  /** How it stands, for its row in Settings. */
  status(): BrightnessStatus {
    return brightnessStatus(this.deps.on(), this.native() !== null);
  }

  /** About to be turned on: refused where this Mac can't reach its
   *  displays. Nothing needs asking for. */
  turningOn(): void {
    if (!this.native()) throw new Error(CANT_REACH_DISPLAYS);
  }

  /** Whether the menu bar's menu has a line for each display: only while
   *  it is on and can work. */
  shown(): boolean {
    return this.deps.on() && this.native() !== null;
  }

  /** Turned off, reset or stopping: nothing read is kept, and nothing
   *  still to be sent is sent. What a display was set to stays, as the
   *  person set it. */
  forget(): void {
    this.round++;
    this.known.clear();
    this.reading.clear();
    this.wanted.clear();
  }

  /** Runs `job` once every message before it is done, then gives the
   *  display a moment before the next. */
  private serial<T>(job: () => Promise<T>): Promise<T> {
    const turn = this.queue.then(job);
    const rest = () => this.pause(DDC_GAP_MS);
    this.queue = turn.then(rest, rest);
    return turn;
  }

  private displays(native: Required<Native>): ExternalDisplay[] {
    try {
      return readExternalDisplays(native.externalDisplays());
    } catch (error) {
      console.warn('[launcher] The displays couldn’t be listed:', error);
      return [];
    }
  }

  /** One setting, asked of a display up to `tries` times; null if it never
   *  answered soundly. */
  private async ask(
    native: Required<Native>,
    id: string,
    code: VcpCode,
    tries: number,
  ): Promise<VcpValue | null> {
    for (let tried = 0; tried < tries; tried++) {
      if (tried > 0) await this.pause(DDC_GAP_MS);
      try {
        const read = await native.ddcRead(
          id,
          getVcpPacket(code),
          VCP_READ_LENGTH,
        );
        const value = readVcpReply(read, code);
        if (value) return value;
      } catch (error) {
        console.warn('[launcher] A display couldn’t be read:', error);
      }
    }
    return null;
  }

  /** What is known of a display, read again once it is no longer fresh. */
  private knownOf(native: Required<Native>, id: string): Promise<Known> {
    const had = this.known.get(id);
    if (had && this.now() - had.at < READ_FRESH_MS) return Promise.resolve(had);
    const under = this.reading.get(id);
    if (under) return under;
    const round = this.round;
    const read = this.serial(async () => {
      const brightness = await this.ask(
        native,
        id,
        VCP_BRIGHTNESS,
        BRIGHTNESS_TRIES,
      );
      // One that has no brightness to give isn't asked for more.
      let contrast: VcpValue | null = null;
      if (brightness) {
        await this.pause(DDC_GAP_MS);
        contrast = await this.ask(native, id, VCP_CONTRAST, CONTRAST_TRIES);
      }
      return { brightness, contrast, at: this.now() };
    }).then((known) => {
      if (round !== this.round) return known;
      this.reading.delete(id);
      // What was asked for while it was read stands over what was read.
      for (const code of [VCP_BRIGHTNESS, VCP_CONTRAST] as const) {
        const wanted = this.wanted.get(`${id}:${code}`);
        const value = known[FIELD[code]];
        if (wanted !== undefined && value) value.current = wanted;
      }
      this.known.set(id, known);
      return known;
    });
    this.reading.set(id, read);
    return read;
  }

  /** Sends a value to a display, once the messages before it are done;
   *  only the last asked for, if several are asked for meanwhile. */
  private send(
    native: Required<Native>,
    id: string,
    code: VcpCode,
    current: number,
  ): void {
    const key = `${id}:${code}`;
    const queued = this.wanted.has(key);
    this.wanted.set(key, current);
    // Shown at once, in the menu and to the next step.
    const known = this.known.get(id)?.[FIELD[code]];
    if (known) known.current = current;
    if (queued) return;
    const round = this.round;
    this.serial(async () => {
      const value = this.wanted.get(key);
      this.wanted.delete(key);
      if (value === undefined || round !== this.round) return;
      let sent = false;
      try {
        sent = await native.ddcWrite(id, setVcpPacket(code, value));
      } catch (error) {
        console.warn('[launcher] A display couldn’t be set:', error);
      }
      // Read again next time, to show what it really is.
      if (!sent && round === this.round) {
        const had = this.known.get(id);
        if (had) had.at = -Infinity;
      }
    }).catch((error) =>
      console.warn('[launcher] A display couldn’t be set:', error),
    );
  }

  /** A line for each external display, for the menu bar's menu: none
   *  while it is off or can't work. */
  async lines(): Promise<BrightnessLine[]> {
    const native = this.native();
    if (!native || !this.deps.on()) return [];
    const displays = this.displays(native);
    // Displays gone are forgotten: one plugged in again is read afresh.
    const ids = new Set(displays.map(({ id }) => id));
    for (const id of this.known.keys()) if (!ids.has(id)) this.known.delete(id);
    return Promise.all(
      displays.map(async (display): Promise<BrightnessLine> => {
        const known = display.ddc
          ? await this.knownOf(native, display.id)
          : null;
        const brightness = known?.brightness ?? null;
        return {
          id: display.id,
          name: display.name,
          supported: brightness !== null,
          brightness: brightness && toPercent(brightness),
          contrast:
            brightness && known?.contrast ? toPercent(known.contrast) : null,
        };
      }),
    );
  }

  /** A slider moved: the display is set to it, as soon as it can be. */
  async set(
    id: string,
    change: { brightness?: number; contrast?: number },
  ): Promise<void> {
    if (!this.deps.on()) throw new Error(BRIGHTNESS_OFF);
    const native = this.native();
    if (!native) throw new Error(CANT_REACH_DISPLAYS);
    const display = this.displays(native).find((one) => one.id === id);
    if (!display) throw new Error('That display isn’t connected');
    const known = display.ddc ? await this.knownOf(native, id) : null;
    if (!known?.brightness) throw new Error('That display doesn’t answer');
    if (change.contrast !== undefined && !known.contrast) {
      throw new Error('That display has no contrast to set');
    }
    if (change.brightness !== undefined) {
      const { max } = known.brightness;
      this.send(
        native,
        id,
        VCP_BRIGHTNESS,
        fromPercent(change.brightness, max),
      );
    }
    if (change.contrast !== undefined && known.contrast) {
      const { max } = known.contrast;
      this.send(native, id, VCP_CONTRAST, fromPercent(change.contrast, max));
    }
  }

  /** Brighten Display or Dim Display, and the brightness keys once they
   *  reach the core: one step on the external display under the pointer. */
  async step(direction: 1 | -1): Promise<RunDone> {
    if (!this.deps.on()) return note(BRIGHTNESS_OFF);
    const native = this.native();
    if (!native) return note(CANT_REACH_DISPLAYS);
    let point: { x: number; y: number } | null = null;
    try {
      point = readPoint(native.pointerLocation());
    } catch (error) {
      console.warn('[launcher] The pointer couldn’t be found:', error);
    }
    const display = point && displayAt(point, this.displays(native));
    if (!display) return note('The pointer isn’t on an external display');
    const known = display.ddc ? await this.knownOf(native, display.id) : null;
    if (!known?.brightness) return note(`${display.name} doesn’t answer`);
    const current = stepValue(known.brightness, direction);
    const { max } = known.brightness;
    this.send(native, display.id, VCP_BRIGHTNESS, current);
    return note(brightnessNote(display.name, toPercent({ current, max })));
  }
}
