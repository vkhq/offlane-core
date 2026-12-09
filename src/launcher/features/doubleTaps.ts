// SPDX-License-Identifier: GPL-3.0-or-later
// Items' hotkeys made of a modifier tapped twice ("⌥ ⌥"). The screen can't
// take one as it takes an accelerator, so they are held here, as rules for
// the one input monitor, which hears them without running any JavaScript
// per key and says only when one is made. It only listens: no key is
// changed or kept from the apps, so the tap needs Input Monitoring alone.
//
// macOS is asked for that only as the person gives an item one, never at
// start. No Electron import: the monitor is passed in, so unit tests run it
// with a fake tap.
import type { DoubleTapRule, TapModifier } from '../../../shared/input/rules';
import { DOUBLE_TAP_MS, doubleTapOf } from '../../../shared/launcher/hotkey';
import type { InputMonitor } from '../../input/monitor';

/** Its name to the input monitor. */
export const DOUBLE_TAP_OWNER = 'double-taps';

/** The modifier the monitor's rules name, for each the hotkey names. */
const RULE_MODIFIERS: Record<string, TapModifier> = {
  Command: 'cmd',
  Control: 'ctrl',
  Alt: 'opt',
  Shift: 'shift',
};

export interface DoubleTapDeps {
  monitor: Pick<InputMonitor, 'set' | 'remove' | 'status' | 'ask' | 'sync'>;
  log?: (message: string) => void;
}

export class DoubleTapHotkeys {
  /** What each held one does when it is made, by its hotkey text. */
  private readonly held = new Map<string, () => void>();

  constructor(private readonly deps: DoubleTapDeps) {}

  private log(message: string): void {
    (this.deps.log ?? console.warn)(`[launcher] ${message}`);
  }

  /**
   * Holds a double tap, in place of what it did before. Whether it is heard
   * now, and a way to ask again later: Input Monitoring may be given after,
   * and the monitor starts by itself once it is.
   */
  register(
    hotkey: string,
    onPress: () => void,
  ): { ok: boolean; live: () => boolean } {
    if (!RULE_MODIFIERS[doubleTapOf(hotkey) ?? '']) {
      return { ok: false, live: () => false };
    }
    this.held.set(hotkey, onPress);
    const live = () => this.held.get(hotkey) === onPress && this.heard();
    if (!this.push()) {
      this.held.delete(hotkey);
      this.push();
      return { ok: false, live: () => false };
    }
    return { ok: live(), live };
  }

  /** Lets go of one; those left are held as they were. */
  unregister(hotkey: string): void {
    if (this.held.delete(hotkey)) this.push();
  }

  /** Has macOS ask the person for Input Monitoring, if it hasn't been
   *  given: only as the person gives an item a double tap. Whether it is
   *  given now. */
  ask(): boolean {
    if (this.deps.monitor.status().access.listen) return true;
    return this.deps.monitor.ask('listen');
  }

  /** Lets go of every one: the launcher is stopping. */
  stop(): void {
    this.held.clear();
    this.deps.monitor.remove(DOUBLE_TAP_OWNER);
  }

  /** Whether the monitor hears double taps now. Input Monitoring given in
   *  System Settings since it last looked starts it here, so a page that
   *  asks shows the hotkey working, and it works from then on. */
  private heard(): boolean {
    const { monitor } = this.deps;
    let status = monitor.status();
    if (!status.running && status.available && status.missing.length === 0) {
      monitor.sync();
      status = monitor.status();
    }
    return status.available && status.running && status.missing.length === 0;
  }

  /** Gives the monitor a rule for each one held, or takes its rules away
   *  when none is; whether it took them. */
  private push(): boolean {
    const { monitor } = this.deps;
    if (this.held.size === 0) {
      monitor.remove(DOUBLE_TAP_OWNER);
      return true;
    }
    const keys: DoubleTapRule[] = [...this.held.keys()].map((hotkey) => {
      const double = RULE_MODIFIERS[doubleTapOf(hotkey) ?? ''];
      return { id: double, double, ms: DOUBLE_TAP_MS };
    });
    const set = monitor.set(DOUBLE_TAP_OWNER, {
      rules: { keys },
      match: ({ kind, id }) => {
        if (kind !== 'double') return;
        const hotkey = [...this.held.keys()].find(
          (one) => RULE_MODIFIERS[doubleTapOf(one) ?? ''] === id,
        );
        if (hotkey) this.held.get(hotkey)?.();
      },
    });
    if (!set.ok) this.log(`Double taps weren’t taken: ${set.error}`);
    return set.ok;
  }
}
