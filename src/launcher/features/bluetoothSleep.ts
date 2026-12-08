// SPDX-License-Identifier: GPL-3.0-or-later
// Turns Bluetooth off as the Mac goes to sleep and back on as it wakes, when
// the person has turned this on in Settings › Launcher. The one owner of
// whether Bluetooth was turned off here: nothing else switches it. What to
// do is decided in shared/launcher/bluetoothSleep.ts; the native part does
// it. Where that isn't loaded, or lacks the call that switches Bluetooth,
// nothing is switched and this can't be turned on. No Electron import, so
// unit tests can load it.
import {
  type BluetoothAccess,
  bluetoothSleepStatus,
  type BluetoothSleepStatus,
  CANT_SWITCH,
  offAtSleep,
  readBluetoothAccess,
  readBluetoothPower,
  stepAtWake,
  WAKE_RETRIES_MS,
} from '../../../shared/launcher/bluetoothSleep';
import type { LauncherNative } from '../../native/launcher';

export interface BluetoothSleepDeps {
  native: () => Pick<
    LauncherNative,
    | 'bluetoothSwitchable'
    | 'bluetoothAccess'
    | 'askBluetoothAccess'
    | 'bluetoothPower'
    | 'setBluetoothPower'
  > | null;
  /** Whether the person has turned it on. */
  on: () => boolean;
  /** Runs `then` after `ms`; the function returned cancels it. */
  wait: (then: () => void, ms: number) => () => void;
  /** The tests' hidden mode: Bluetooth is never touched. */
  hidden: boolean;
}

export class BluetoothSleep {
  /** Whether Bluetooth was turned off here as the Mac went to sleep, and
   *  is still to be turned back on. Memory only: a core started afresh
   *  turned nothing off. */
  private turnedOff = false;
  /** Cancels the next try to turn it back on, while one waits. */
  private retry: (() => void) | null = null;

  constructor(private readonly deps: BluetoothSleepDeps) {}

  /** The native part, if it has every call this needs and the one that
   *  switches Bluetooth was found on this Mac. */
  private native() {
    if (this.deps.hidden) return null;
    const native = this.deps.native();
    if (
      !native?.bluetoothSwitchable ||
      !native.bluetoothAccess ||
      !native.askBluetoothAccess ||
      !native.bluetoothPower ||
      !native.setBluetoothPower
    ) {
      return null;
    }
    try {
      if (native.bluetoothSwitchable() !== true) return null;
    } catch {
      return null;
    }
    return {
      access: (): BluetoothAccess =>
        readBluetoothAccess(native.bluetoothAccess?.()),
      ask: () => native.askBluetoothAccess?.() === true,
      power: () => readBluetoothPower(native.bluetoothPower?.()),
      set: (on: boolean) => native.setBluetoothPower?.(on) === true,
    };
  }

  private access(native: NonNullable<ReturnType<BluetoothSleep['native']>>) {
    try {
      return native.access();
    } catch {
      return 'unknown' as const;
    }
  }

  /** How it stands, for its row in Settings. */
  status(): BluetoothSleepStatus {
    const native = this.native();
    return bluetoothSleepStatus(
      this.deps.on(),
      native ? this.access(native) : 'unknown',
      native !== null,
    );
  }

  /**
   * About to be turned on: refused where this Mac can't switch Bluetooth.
   * macOS is asked for Bluetooth the first time, and only now; one refused
   * before is shown as missing, for System Settings.
   */
  turningOn(): void {
    const native = this.native();
    const access = native ? this.access(native) : 'unknown';
    if (!native || access === 'unknown') throw new Error(CANT_SWITCH);
    if (access === 'unasked') {
      try {
        native.ask();
      } catch (error) {
        console.warn('[launcher] Bluetooth couldn’t be asked for:', error);
      }
    }
  }

  /** Turned off in Settings: Bluetooth turned off here, should it still
   *  be, is turned back on, so nothing is left as this left it. */
  turnedOffInSettings(): void {
    this.wake(0);
  }

  /** The Mac is about to sleep: Bluetooth is turned off, if it is on. */
  sleeping(): void {
    this.cancelRetry();
    const native = this.native();
    if (!native) return;
    try {
      if (this.turnedOff) {
        // Asleep again before it could be turned back on: it is still
        // this that turned it off, and so it stays to be turned on.
        if (native.power() === true) native.set(false);
        return;
      }
      if (!offAtSleep(this.deps.on(), this.access(native), native.power())) {
        return;
      }
      // Noted only once it is off: one this failed to turn off is never
      // turned on at wake, as it was never off.
      if (native.set(false)) this.turnedOff = true;
    } catch (error) {
      console.warn('[launcher] Bluetooth couldn’t be turned off:', error);
    }
  }

  /** The Mac has woken: Bluetooth is turned back on, if it was turned off
   *  here. */
  woke(): void {
    this.cancelRetry();
    this.wake(0);
  }

  /** One try to turn it back on; `tried` is how many came before. */
  private wake(tried: number): void {
    if (!this.turnedOff) return;
    const native = this.native();
    let step: ReturnType<typeof stepAtWake> = 'forget';
    try {
      if (native) step = stepAtWake(true, this.access(native), native.power());
      if (step === 'turn-on' && native?.set(true)) step = 'forget';
    } catch (error) {
      console.warn('[launcher] Bluetooth couldn’t be turned on:', error);
      step = 'wait';
    }
    if (step === 'forget') {
      this.turnedOff = false;
      return;
    }
    const delay = WAKE_RETRIES_MS[tried];
    if (delay === undefined) {
      // Given up on: it is the person's to turn on now.
      console.warn('[launcher] Bluetooth couldn’t be turned back on');
      this.turnedOff = false;
      return;
    }
    this.retry = this.deps.wait(() => {
      this.retry = null;
      this.wake(tried + 1);
    }, delay);
  }

  private cancelRetry(): void {
    this.retry?.();
    this.retry = null;
  }

  /** The launcher is ending: Bluetooth is put back now, with no waiting. */
  stop(): void {
    this.cancelRetry();
    this.wake(WAKE_RETRIES_MS.length);
  }
}
