// SPDX-License-Identifier: GPL-3.0-or-later
// Button Mapper: the middle and extra mouse buttons can open Mission
// Control, move to the next Space, press a shortcut or run one of the
// launcher's commands, and the back and forward buttons go back and forward
// in the app in front. What is decided here, as pure functions: the
// settings, what is read from them, the input monitor's rules, and what one
// press does in a given app.
//
// Apps don't agree on back and forward, so each app's shortcuts are kept as
// data in BACK_FORWARD, by bundle id; an app not in it is sent ⌘[ and ⌘],
// which most apps that go back at all take.
//
// A mapped button is kept from the app only while no modifier is held: the
// monitor matches modifiers exactly, so ⌘ with the middle button, say,
// still reaches the app as the person had it.
//
// No Electron, Node or React imports, so the core, the app's pages and the
// tests all load it.
import type { ButtonRule, Modifier, RulesPart } from '../input/rules';
import { parseDeepLink } from '../launcher/deepLink';
import { speakStrokeOf } from '../launcher/speakToType';
import type { FormField, FormValues } from '../launcher/views';

/** A key with the modifiers pressed with it, by virtual key code. */
export interface Stroke {
  key: number;
  mods: Modifier[];
}

/** What a button can be set to do. `none` leaves it to the app. */
export const BUTTON_TASKS = [
  'none',
  'back',
  'forward',
  'mission-control',
  'space-left',
  'space-right',
  'shortcut',
  'command',
] as const;
export type ButtonTaskName = (typeof BUTTON_TASKS)[number];

const TASK_LABELS: Readonly<Record<ButtonTaskName, string>> = {
  none: 'Leave As It Is',
  back: 'Back',
  forward: 'Forward',
  'mission-control': 'Mission Control',
  'space-left': 'Space to the Left',
  'space-right': 'Space to the Right',
  shortcut: 'Press a Shortcut',
  command: 'Run a Command',
};

/** The buttons that can be mapped, by the number macOS gives them, each
 *  with the name its settings start with. The left and right buttons
 *  can't be: taking them would leave the person unable to click. */
export const MAPPED_BUTTONS = [
  { name: 'middle', button: 2, label: 'Middle Button', task: 'none' },
  { name: 'back', button: 3, label: 'Back Button', task: 'back' },
  { name: 'forward', button: 4, label: 'Forward Button', task: 'forward' },
  { name: 'button6', button: 5, label: 'Button 6', task: 'none' },
  { name: 'button7', button: 6, label: 'Button 7', task: 'none' },
] as const satisfies readonly {
  name: string;
  button: number;
  label: string;
  task: ButtonTaskName;
}[];

/** The settings: for each button what it does, the shortcut it presses,
 *  and the command it runs, as the link ⌘K › Copy Deep Link gives. */
export const BUTTON_MAPPER_OPTIONS: FormField[] = MAPPED_BUTTONS.flatMap(
  ({ name, label, task }): FormField[] => [
    {
      id: name,
      label,
      kind: 'dropdown',
      value: task,
      options: BUTTON_TASKS.map((value) => ({
        value,
        label: TASK_LABELS[value],
      })),
    },
    {
      id: `${name}Shortcut`,
      label: `${label} Shortcut`,
      kind: 'hotkey',
      value: '',
    },
    {
      id: `${name}Command`,
      label: `${label} Command`,
      kind: 'text',
      value: '',
      placeholder: 'A command’s link, from ⌘K › Copy Deep Link',
    },
  ],
);

/** What a mapped button does, once its settings are read. */
export type ButtonTask =
  | { type: 'back' }
  | { type: 'forward' }
  | { type: 'mission-control' }
  | { type: 'space'; direction: 'left' | 'right' }
  | { type: 'shortcut'; stroke: Stroke }
  | { type: 'command'; itemId: string };

export interface MappedButton {
  button: number;
  task: ButtonTask;
}

/** The longest command read from the settings: an item's id is far
 *  shorter. */
const MAX_COMMAND = 1024;

/**
 * The item a command setting names: a link as Copy Deep Link gives it, or
 * an item's id as it is. Null for nothing, or for anything that can't be
 * one. Whether there is such an item, and whether it may run, is decided
 * where every run is.
 */
export function commandOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text === '' || text.length > MAX_COMMAND) return null;
  if (/^offlane:/i.test(text)) return parseDeepLink(text);
  // As a link would hold it: nothing unseen, no space and no path.
  return /[\p{C}\s/\\?#]/u.test(text) ? null : text;
}

/** The shortcut a setting names, as accelerator text, or null for one that
 *  isn't a hotkey a Mac can press. */
export function shortcutOf(value: unknown): Stroke | null {
  return speakStrokeOf(value);
}

/**
 * What each button does, from the settings, which are untrusted: a task
 * that isn't one leaves its button alone, and so does a shortcut or a
 * command that can't be read, which is named in `unread` (by the setting's
 * id) so that it can be logged.
 */
export function readButtonMap(options: FormValues): {
  buttons: MappedButton[];
  unread: string[];
} {
  const buttons: MappedButton[] = [];
  const unread: string[] = [];
  for (const { name, button } of MAPPED_BUTTONS) {
    const chosen = options[name];
    let task: ButtonTask | null = null;
    switch (chosen) {
      case 'back':
      case 'forward':
      case 'mission-control':
        task = { type: chosen };
        break;
      case 'space-left':
        task = { type: 'space', direction: 'left' };
        break;
      case 'space-right':
        task = { type: 'space', direction: 'right' };
        break;
      case 'shortcut': {
        const stroke = shortcutOf(options[`${name}Shortcut`]);
        if (stroke) task = { type: 'shortcut', stroke };
        else unread.push(`${name}Shortcut`);
        break;
      }
      case 'command': {
        const itemId = commandOf(options[`${name}Command`]);
        if (itemId) task = { type: 'command', itemId };
        else unread.push(`${name}Command`);
        break;
      }
      default:
        break;
    }
    if (task) buttons.push({ button, task });
  }
  return { buttons, unread };
}

/** The rule id of a mapped button. */
const ruleId = (button: number): string => `button-${button}`;

/** Which button a matched rule id is for, or null for any other id. */
export function buttonOfRule(id: string): number | null {
  const match = /^button-(\d+)$/.exec(id);
  if (!match) return null;
  const button = Number(match[1]);
  return MAPPED_BUTTONS.some((mapped) => mapped.button === button)
    ? button
    : null;
}

/** The input monitor's rules: each mapped button is kept from the app, and
 *  said as it goes down, while no modifier is held. */
export function buttonMapperPart(buttons: readonly MappedButton[]): RulesPart {
  return {
    buttons: buttons.map(({ button }): ButtonRule => ({
      id: ruleId(button),
      button,
      drop: true,
    })),
  };
}

// ---- Back and forward

/** Virtual key codes, by position on the keyboard. */
const KEY = { '[': 33, ']': 30, '-': 27, left: 123, right: 124 } as const;

export interface BackForward {
  back: Stroke;
  forward: Stroke;
}

/** What most apps that go back and forward take. */
export const DEFAULT_BACK_FORWARD: BackForward = {
  back: { key: KEY['['], mods: ['cmd'] },
  forward: { key: KEY[']'], mods: ['cmd'] },
};

/** The apps whose back and forward shortcuts aren't ⌘[ and ⌘], or which
 *  are listed so that what they take is plain, by bundle id. */
export const BACK_FORWARD: Readonly<Record<string, BackForward>> = {
  'com.apple.finder': DEFAULT_BACK_FORWARD,
  'com.apple.Safari': DEFAULT_BACK_FORWARD,
  'com.apple.systempreferences': DEFAULT_BACK_FORWARD,
  'com.apple.AppStore': DEFAULT_BACK_FORWARD,
  'com.apple.Music': DEFAULT_BACK_FORWARD,
  'com.apple.helpviewer': DEFAULT_BACK_FORWARD,
  // Go Back and Go Forward in the editor.
  'com.apple.dt.Xcode': {
    back: { key: KEY.left, mods: ['ctrl', 'cmd'] },
    forward: { key: KEY.right, mods: ['ctrl', 'cmd'] },
  },
  'com.microsoft.VSCode': {
    back: { key: KEY['-'], mods: ['ctrl'] },
    forward: { key: KEY['-'], mods: ['ctrl', 'shift'] },
  },
};

/** The shortcut that goes back or forward in an app, by its bundle id. */
export function backForwardStroke(
  app: string,
  direction: 'back' | 'forward',
): Stroke {
  const shortcuts = Object.hasOwn(BACK_FORWARD, app)
    ? BACK_FORWARD[app]
    : DEFAULT_BACK_FORWARD;
  return shortcuts[direction];
}

// ---- What a press does

/** ⌃← and ⌃→, macOS's own shortcuts for the Space to either side. */
export const SPACE_STROKES: Readonly<Record<'left' | 'right', Stroke>> = {
  left: { key: KEY.left, mods: ['ctrl'] },
  right: { key: KEY.right, mods: ['ctrl'] },
};

export type ButtonEffect =
  | { type: 'press'; stroke: Stroke }
  | { type: 'mission-control' }
  | { type: 'run'; itemId: string }
  /** A password is being typed: keys pressed for the person could land in
   *  it, so none is. */
  | { type: 'refused'; why: 'secure-input' };

/**
 * What a press of a mapped button does, in the app in front (its bundle
 * id), with Secure Input on or off. Moving between Spaces is macOS's own
 * and lands in no field, so it goes on under Secure Input; any other key
 * pressed doesn't.
 */
export function buttonEffect(
  task: ButtonTask,
  app: string,
  secureInput: boolean,
): ButtonEffect {
  switch (task.type) {
    case 'mission-control':
      return { type: 'mission-control' };
    case 'command':
      return { type: 'run', itemId: task.itemId };
    case 'space':
      return { type: 'press', stroke: SPACE_STROKES[task.direction] };
    case 'back':
    case 'forward':
      if (secureInput) return { type: 'refused', why: 'secure-input' };
      return { type: 'press', stroke: backForwardStroke(app, task.type) };
    case 'shortcut':
      if (secureInput) return { type: 'refused', why: 'secure-input' };
      return { type: 'press', stroke: task.stroke };
  }
}
