// SPDX-License-Identifier: GPL-3.0-or-later
// Combo Key, as a tweak: while it runs, one key acts as ⌃⌥⌘ (and ⇧, if
// chosen) as long as it is held. What it decides is in
// shared/tweaks/comboKey.ts. The input monitor holds the key and adds the
// modifiers to every other key in the tap itself, so nothing runs in
// JavaScript as keys are pressed.
//
// Caps Lock and the right-hand modifiers reach the tap only as modifier
// changes, so as it starts macOS is told to send a spare key in their place
// (`hidutil`'s user key mapping), and Caps Lock is turned off, as its key no
// longer can. Stopped, it takes its rule away and the mapping out, putting
// back any the person had on that key, so the key is as it was before.
import { execFile } from 'node:child_process';

import {
  comboMapping,
  comboRulesPart,
  type ComboShown,
  type KeyMapping,
  keyMappingJson,
  readComboSettings,
  readKeyMappings,
  withCombo,
  withoutCombo,
} from '../../shared/tweaks/comboKey';
import { COMBO_KEY } from '../../shared/tweaks/catalog';
import type { LauncherNative } from '../native/launcher';
import type { OwnTweak, TweakContext } from './index';

/** Its name to the input monitor. */
export const COMBO_OWNER = 'combo-key';

export type CapsLockNative = Pick<LauncherNative, 'capsLockOn' | 'setCapsLock'>;

export interface ComboKeyDeps {
  /** Runs macOS's `hidutil` with these arguments; what it printed. */
  hidutil: (args: string[]) => Promise<string>;
  /** The core's native part; null where it didn't load. */
  native: () => CapsLockNative | null;
  log?: (message: string) => void;
}

export interface ComboKey extends OwnTweak {
  /** How hotkeys made of its modifiers are shown while it runs; null
   *  while it doesn't. */
  shown(): ComboShown | null;
}

const GET = ['property', '--get', 'UserKeyMapping'];
const setArgs = (mappings: readonly KeyMapping[]) => [
  'property',
  '--set',
  keyMappingJson(mappings),
];

/** Runs `/usr/bin/hidutil`, for the core: never through a shell. */
export function runHidutil(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      '/usr/bin/hidutil',
      args,
      { timeout: 10_000, maxBuffer: 1 << 20 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

export function comboKeyTweak(deps: ComboKeyDeps): ComboKey {
  const log = (message: string) =>
    (deps.log ?? console.warn)(`[combo-key] ${message}`);

  // Set while it runs; cleared as it stops.
  let running: {
    input: NonNullable<TweakContext['input']>;
    shown: ComboShown;
    /** The mapping it gave macOS, and those of the person's it took out
     *  to do so; null for a function key, which needs none. */
    mapping: KeyMapping | null;
    displaced: KeyMapping[];
  } | null = null;

  /** macOS's mappings now; throws where they can't be read, so that none
   *  is ever written over unseen. */
  const mappingsNow = async (): Promise<KeyMapping[]> => {
    const read = readKeyMappings(await deps.hidutil(GET));
    if (!read) throw new Error('macOS’s key mappings couldn’t be read');
    return read;
  };

  return {
    spec: COMBO_KEY,
    shown: () => (running ? { ...running.shown } : null),
    async start(ctx) {
      const input = ctx.input;
      if (!input) throw new Error('This Mac can’t watch keys.');
      const settings = readComboSettings(ctx.options());
      // The rule first: a spare key sent before the tap holds it would only
      // reach the app as F18.
      const given = input.set(COMBO_OWNER, {
        rules: comboRulesPart(settings),
        // The tap does all of it; nothing comes up.
        match: () => {},
      });
      if (!given.ok) throw new Error(given.error);
      const mapping = comboMapping(settings.source);
      let displaced: KeyMapping[] = [];
      if (mapping) {
        try {
          const next = withCombo(await mappingsNow(), mapping);
          await deps.hidutil(setArgs(next.mappings));
          displaced = next.displaced;
        } catch (error) {
          input.remove(COMBO_OWNER);
          throw error;
        }
      }
      running = {
        input,
        shown: { shift: settings.shift },
        mapping,
        displaced,
      };
      if (settings.source === 'caps-lock') capsLockOff();
    },
    async stop() {
      const was = running;
      running = null;
      if (!was) return;
      // Taken away whether or not the mapping comes out: nothing is left
      // held.
      was.input.remove(COMBO_OWNER);
      if (!was.mapping) return;
      try {
        const now = await mappingsNow();
        await deps.hidutil(
          setArgs(withoutCombo(now, was.mapping, was.displaced)),
        );
      } catch (error) {
        log(`The key mapping couldn’t be taken out: ${describe(error)}`);
      }
    },
  };

  /** Caps Lock left on would stay on: its key now holds the modifiers. */
  function capsLockOff(): void {
    try {
      const native = deps.native();
      if (native?.capsLockOn?.() === true && !native.setCapsLock?.(false)) {
        log('Caps Lock couldn’t be turned off');
      }
    } catch (error) {
      log(`Caps Lock couldn’t be turned off: ${describe(error)}`);
    }
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
