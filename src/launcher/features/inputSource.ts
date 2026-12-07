// SPDX-License-Identifier: GPL-3.0-or-later
// Switches the keyboard to the input source chosen in Settings › Launcher
// as the panel shows, and back as it hides. The one owner of what was
// switched: nothing else changes the input source. Which to switch to is
// decided in shared/launcher/inputSource.ts; the native part does it. Where
// that isn't loaded nothing is switched, and none can be chosen. No Electron
// import, so unit tests can load it.
import {
  type InputSource,
  readInputSources,
  sourceToRestore,
  sourceToSelect,
  type SourceSwitch,
} from '../../../shared/launcher/inputSource';
import type { LauncherNative } from '../../native/launcher';

export interface InputSourceDeps {
  native: () => Pick<
    LauncherNative,
    'inputSources' | 'currentInputSource' | 'selectInputSource'
  > | null;
  /** The input source chosen, or null. */
  wanted: () => string | null;
  /** The tests' hidden mode: the keyboard is never touched. */
  hidden: boolean;
}

export class InputSourceSwitch {
  /** What was switched as the panel showed, to be undone as it hides. */
  private switched: SourceSwitch | null = null;

  constructor(private readonly deps: InputSourceDeps) {}

  /** The native part, if it can do all three things. */
  private native() {
    const native = this.deps.native();
    return native?.inputSources &&
      native.currentInputSource &&
      native.selectInputSource
      ? {
          list: () => native.inputSources?.(),
          current: () => native.currentInputSource?.() ?? null,
          select: (id: string) => native.selectInputSource?.(id) === true,
        }
      : null;
  }

  /** The input sources turned on in System Settings; none where this Mac
   *  can't say. */
  list(): InputSource[] {
    try {
      return readInputSources(this.native()?.list());
    } catch (error) {
      console.warn('[launcher] The input sources couldn’t be listed:', error);
      return [];
    }
  }

  /** Whether an input source can be chosen: it is turned on in System
   *  Settings, and this Mac can switch to it. */
  has(id: string): boolean {
    return this.list().some((source) => source.id === id);
  }

  /** The panel is about to show: the keyboard goes to the one chosen. */
  shown(): void {
    if (this.deps.hidden) return;
    const native = this.native();
    const wanted = this.deps.wanted();
    if (!native || wanted === null) return;
    try {
      const current = native.current();
      const to = sourceToSelect(wanted, current, this.list());
      if (to === null || current === null) return;
      // Shown twice with no hide between: where to go back to stays.
      const from = this.switched?.from ?? current;
      if (native.select(to)) this.switched = { from, to };
    } catch (error) {
      console.warn('[launcher] The input source couldn’t be switched:', error);
    }
  }

  /** The panel has hidden, or the launcher was turned off: the keyboard
   *  goes back to what it was, unless the person chose another meanwhile. */
  hid(): void {
    const switched = this.switched;
    this.switched = null;
    const native = this.native();
    if (!switched || !native) return;
    try {
      const back = sourceToRestore(switched, native.current());
      if (back !== null) native.select(back);
    } catch (error) {
      console.warn('[launcher] The input source couldn’t be put back:', error);
    }
  }
}
