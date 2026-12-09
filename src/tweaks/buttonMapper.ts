// SPDX-License-Identifier: GPL-3.0-or-later
// Button Mapper, as a tweak: while it runs, the input monitor keeps each
// mapped mouse button from the app and says when it goes down, and this
// does what the button is set to: a shortcut pressed, back or forward in
// the app in front, Mission Control, the next Space, or one of the
// launcher's commands, run as its hotkey would run it. What each press does
// is decided in shared/tweaks/buttonMapper.ts; new settings start it again.
// Stopped, its rules go from the monitor, and every button reaches the apps
// as before.
import type { InputMatch } from '../../shared/input/rules';
import { BUTTON_MAPPER } from '../../shared/tweaks/catalog';
import {
  buttonEffect,
  type ButtonTask,
  buttonMapperPart,
  buttonOfRule,
  readButtonMap,
} from '../../shared/tweaks/buttonMapper';
import type { LauncherNative } from '../native/launcher';
import type { OwnTweak, TweakContext } from './index';

/** Its name to the input monitor. */
export const BUTTON_MAPPER_OWNER = 'button-mapper';

export type ButtonMapperNative = Pick<
  LauncherNative,
  'pressShortcut' | 'openMissionControl' | 'secureInput'
>;

export interface ButtonMapperDeps {
  /** The core's native part; null where it didn't load. */
  native: () => ButtonMapperNative | null;
  /** Runs one of the launcher's items by its id, as its hotkey would, saying
   *  itself what goes wrong as it runs; throws where it can't run at all.
   *  Left out where this core has no launcher. */
  run?: (itemId: string) => Promise<void>;
  log?: (message: string) => void;
}

/** Button Mapper while it runs. */
interface Running {
  input: NonNullable<TweakContext['input']>;
  native: Required<ButtonMapperNative>;
  tasks: Map<number, ButtonTask>;
}

export function buttonMapperTweak(deps: ButtonMapperDeps): OwnTweak {
  const log = (message: string) =>
    (deps.log ?? console.warn)(`[button-mapper] ${message}`);

  // Set while it runs; cleared as it stops.
  let running: Running | null = null;

  /** Whether a password is being typed, read as the button is pressed: one
   *  that can't be read counts as being typed, so nothing lands in it. */
  const secureNow = (state: Running): boolean => {
    try {
      return state.native.secureInput() !== false;
    } catch {
      return true;
    }
  };

  const pressed = (state: Running, match: InputMatch): void => {
    // A dropped button is said going up too; it is done as it goes down.
    if (match.kind !== 'down') return;
    const button = buttonOfRule(match.id);
    const task = button === null ? undefined : state.tasks.get(button);
    if (!task) return;
    const effect = buttonEffect(task, match.app, secureNow(state));
    switch (effect.type) {
      case 'press': {
        const { key, mods } = effect.stroke;
        let posted = false;
        try {
          posted = state.native.pressShortcut(key, [...mods]) === true;
        } catch (error) {
          log(`The shortcut couldn’t be pressed: ${describe(error)}`);
          return;
        }
        if (!posted) log('The shortcut couldn’t be pressed');
        return;
      }
      case 'mission-control': {
        let opened = false;
        try {
          opened = state.native.openMissionControl() === true;
        } catch (error) {
          log(`Mission Control couldn’t open: ${describe(error)}`);
          return;
        }
        if (!opened) log('Mission Control couldn’t open');
        return;
      }
      case 'run':
        if (!deps.run) {
          log('There is no launcher to run the command');
          return;
        }
        deps
          .run(effect.itemId)
          .catch((error: unknown) =>
            log(`The command couldn’t run: ${describe(error)}`),
          );
        return;
      case 'refused':
        // Nothing is pressed into a password field.
        return;
    }
  };

  return {
    spec: BUTTON_MAPPER,
    start(ctx) {
      if (!ctx.input) throw new Error('This Mac can’t watch the mouse.');
      const native = deps.native();
      if (!native?.pressShortcut || !native.openMissionControl) {
        throw new Error('This Mac can’t press shortcuts for a button.');
      }
      const { buttons, unread } = readButtonMap(ctx.options());
      // That button is left as the app has it; the others still work.
      for (const id of unread) log(`${id} can’t be read, so it is left alone`);
      const state: Running = {
        input: ctx.input,
        native: native as Required<ButtonMapperNative>,
        tasks: new Map(buttons.map(({ button, task }) => [button, task])),
      };
      running = state;
      const given = ctx.input.set(BUTTON_MAPPER_OWNER, {
        rules: buttonMapperPart(buttons),
        match: (match) => {
          if (running === state) pressed(state, match);
        },
      });
      if (!given.ok) {
        running = null;
        throw new Error(given.error);
      }
    },
    stop() {
      const state = running;
      running = null;
      // Taken away whether or not it was given: nothing is left kept.
      state?.input.remove(BUTTON_MAPPER_OWNER);
    },
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
