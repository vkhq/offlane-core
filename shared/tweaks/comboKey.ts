// SPDX-License-Identifier: GPL-3.0-or-later
// Combo Key: one key that, while it is held, acts as ⌃⌥⌘ (with ⇧ too, if
// chosen), so hotkeys made of all of them take one finger. What is decided
// here, as pure functions: the keys it can be and what each sends, the
// input monitor's rule, what it does pressed alone, the key mapping macOS
// is given, and how a hotkey made of its modifiers is shown (✦).
//
// The input monitor can't hold a modifier key or Caps Lock for others: macOS
// gives those as modifier changes, not as keys. So macOS is told, through
// `hidutil`'s user key mapping, to send a spare key (F18) in their place, at
// the hardware level, and the monitor holds that. A function key needs no
// mapping. The mapping lasts until the person logs out, and is taken away
// again as Combo Key stops, putting back any the person had on that key.
//
// No imports beyond the input rules' types, so the core, the app's pages
// and the tests all load it.
import type {
  ComboAlone,
  ComboRule,
  Modifier,
  RulesPart,
} from '../input/rules';
import type { FormField, FormValues } from '../launcher/views';

/** The keys it can be: Caps Lock, a right-hand modifier, or a function key
 *  that Mac keyboards don't have but larger ones do. */
export const COMBO_SOURCES = [
  'caps-lock',
  'right-cmd',
  'right-opt',
  'right-ctrl',
  'right-shift',
  'f13',
  'f14',
  'f15',
  'f16',
  'f17',
  'f18',
  'f19',
  'f20',
] as const;
export type ComboSource = (typeof COMBO_SOURCES)[number];

/** What it does pressed and let go of quickly, alone: nothing, what the
 *  key did before, or Escape. */
export const COMBO_ALONE = ['nothing', 'original', 'escape'] as const;
export type ComboAloneChoice = (typeof COMBO_ALONE)[number];

/** A key on the keyboard's own page of USB usages, as `hidutil` names it. */
const KEYBOARD_PAGE = 0x7_0000_0000;
const usage = (code: number): number => KEYBOARD_PAGE + code;

/** The key sent in place of one the monitor can't hold: F18, as a usage and
 *  as the virtual key code macOS then gives it. */
export const SPARE_KEY = { usage: usage(0x6d), key: 79 } as const;

const ESCAPE_KEY = 53;

interface SourceInfo {
  label: string;
  /** Its usage, for a key that must be sent as the spare key. */
  usage?: number;
  /** Its virtual key code, for a function key held as it is. */
  key?: number;
  /** Whether it is Caps Lock, which pressed alone may still turn Caps Lock
   *  on and off. */
  capsLock?: boolean;
}

const SOURCES: Readonly<Record<ComboSource, SourceInfo>> = {
  'caps-lock': { label: 'Caps Lock', usage: usage(0x39), capsLock: true },
  'right-cmd': { label: 'Right ⌘', usage: usage(0xe7) },
  'right-opt': { label: 'Right ⌥', usage: usage(0xe6) },
  'right-ctrl': { label: 'Right ⌃', usage: usage(0xe4) },
  'right-shift': { label: 'Right ⇧', usage: usage(0xe5) },
  f13: { label: 'F13', key: 105 },
  f14: { label: 'F14', key: 107 },
  f15: { label: 'F15', key: 113 },
  f16: { label: 'F16', key: 106 },
  f17: { label: 'F17', key: 64 },
  f18: { label: 'F18', key: 79 },
  f19: { label: 'F19', key: 80 },
  f20: { label: 'F20', key: 90 },
};

/** How quickly it must be let go of to count as pressed alone. */
export const COMBO_TAP_MS = 250;

/** The settings, as the Tweaks pane shows them. */
export const COMBO_OPTIONS: FormField[] = [
  {
    id: 'key',
    label: 'Key',
    kind: 'dropdown',
    value: 'caps-lock',
    options: COMBO_SOURCES.map((value) => ({
      value,
      label: SOURCES[value].label,
    })),
  },
  {
    id: 'shift',
    label: 'Add ⇧ as well',
    kind: 'checkbox',
    value: false,
  },
  {
    id: 'alone',
    label: 'Pressed Alone',
    kind: 'dropdown',
    value: 'nothing',
    options: [
      { value: 'nothing', label: 'Does Nothing' },
      { value: 'original', label: 'Does What the Key Did' },
      { value: 'escape', label: 'Sends Escape' },
    ],
  },
];

export interface ComboSettings {
  source: ComboSource;
  shift: boolean;
  alone: ComboAloneChoice;
}

const isSource = (value: unknown): value is ComboSource =>
  COMBO_SOURCES.includes(value as ComboSource);

const isAlone = (value: unknown): value is ComboAloneChoice =>
  COMBO_ALONE.includes(value as ComboAloneChoice);

/** The settings from the tweak's values; anything unknown is as it starts. */
export function readComboSettings(values: FormValues): ComboSettings {
  return {
    source: isSource(values.key) ? values.key : 'caps-lock',
    shift: values.shift === true,
    alone: isAlone(values.alone) ? values.alone : 'nothing',
  };
}

/** The modifiers it stands for. */
export function comboMods(settings: Pick<ComboSettings, 'shift'>): Modifier[] {
  return settings.shift
    ? ['ctrl', 'opt', 'shift', 'cmd']
    : ['ctrl', 'opt', 'cmd'];
}

/** The key the input monitor holds: the spare key, or the function key
 *  itself. */
export function heldKey(source: ComboSource): number {
  return SOURCES[source].key ?? SPARE_KEY.key;
}

/**
 * What it does alone. A function key sends itself, and Caps Lock turns Caps
 * Lock on or off; a modifier pressed alone means nothing to macOS, so it
 * then does nothing.
 */
export function aloneAction(settings: ComboSettings): ComboAlone | undefined {
  if (settings.alone === 'escape') return { key: ESCAPE_KEY };
  if (settings.alone === 'nothing') return undefined;
  const source = SOURCES[settings.source];
  if (source.capsLock) return 'caps-lock';
  return source.key === undefined ? undefined : { key: source.key };
}

/** The input monitor's one rule for it. */
export function comboRule(settings: ComboSettings): ComboRule {
  const rule: ComboRule = {
    id: 'hold',
    hold: heldKey(settings.source),
    mods: comboMods(settings),
    ms: COMBO_TAP_MS,
  };
  const alone = aloneAction(settings);
  if (alone) rule.alone = alone;
  return rule;
}

export function comboRulesPart(settings: ComboSettings): RulesPart {
  return { remaps: [comboRule(settings)] };
}

// ---- macOS's user key mapping

/** One key sent as another, as `hidutil` keeps it. */
export interface KeyMapping {
  src: number;
  dst: number;
}

/** The mapping it needs macOS to make, or null for a function key, which
 *  is held as it is. */
export function comboMapping(source: ComboSource): KeyMapping | null {
  const from = SOURCES[source].usage;
  return from === undefined ? null : { src: from, dst: SPARE_KEY.usage };
}

/** The most mappings read; more than this is not a list `hidutil` gave. */
const MAX_MAPPINGS = 256;

/**
 * The mappings in what `hidutil property --get UserKeyMapping` prints: a
 * list of `{ HIDKeyboardModifierMappingDst = …; HIDKeyboardModifierMappingSrc
 * = …; }` in brackets, or "(null)" for none. Null for anything else, so that
 * what can't be read is never written over.
 */
export function readKeyMappings(text: string): KeyMapping[] | null {
  const trimmed = text.trim();
  if (trimmed === '(null)' || trimmed === '' || /^\(\s*\)$/.test(trimmed)) {
    return [];
  }
  if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) return null;
  const blocks = [...trimmed.matchAll(/\{([^{}]*)\}/g)];
  if (blocks.length !== (trimmed.match(/\{/g) ?? []).length) return null;
  if (blocks.length > MAX_MAPPINGS) return null;
  const mappings: KeyMapping[] = [];
  for (const [, body] of blocks) {
    const src = readNumber(body, 'Src');
    const dst = readNumber(body, 'Dst');
    if (src === null || dst === null) return null;
    mappings.push({ src, dst });
  }
  return mappings;
}

function readNumber(body: string | undefined, which: 'Src' | 'Dst') {
  const found = new RegExp(
    `HIDKeyboardModifierMapping${which}\\s*=\\s*(0x[0-9a-fA-F]+|\\d+)\\s*;`,
  ).exec(body ?? '');
  if (!found?.[1]) return null;
  const value = Number(found[1]);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * The mappings with Combo Key's added: any the person had from the same
 * key is taken out while it is on, and given back as `displaced` to be put
 * back once it stops.
 */
export function withCombo(
  now: readonly KeyMapping[],
  mapping: KeyMapping,
): { mappings: KeyMapping[]; displaced: KeyMapping[] } {
  const displaced = now.filter(
    (one) => one.src === mapping.src && one.dst !== mapping.dst,
  );
  const kept = now.filter((one) => one.src !== mapping.src);
  return { mappings: [...kept, mapping], displaced };
}

/**
 * The mappings with Combo Key's taken out, and any it displaced put back,
 * unless the key has been given another mapping since.
 */
export function withoutCombo(
  now: readonly KeyMapping[],
  mapping: KeyMapping,
  displaced: readonly KeyMapping[],
): KeyMapping[] {
  const kept = now.filter(
    (one) => !(one.src === mapping.src && one.dst === mapping.dst),
  );
  const back = displaced.filter(
    (one) => !kept.some((other) => other.src === one.src),
  );
  return [...kept, ...back];
}

/** What `hidutil property --set` is given for these mappings. */
export function keyMappingJson(mappings: readonly KeyMapping[]): string {
  return JSON.stringify({
    UserKeyMapping: mappings.map((one) => ({
      HIDKeyboardModifierMappingSrc: one.src,
      HIDKeyboardModifierMappingDst: one.dst,
    })),
  });
}

/** What the launchers need to show its hotkeys: whether ⇧ is part of it. */
export interface ComboShown {
  shift: boolean;
}
