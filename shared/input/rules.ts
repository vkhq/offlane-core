// SPDX-License-Identifier: GPL-3.0-or-later
// The input monitor's rules: what the one system-wide event tap watches for,
// changes or drops, pushed down to it as one versioned JSON object. Features
// give their parts to src/input/monitor.ts, which merges them here, checks
// them and pushes them; the native side matches them without running any
// JavaScript per event and sends back only what matched. It reads them a
// second time itself (src/native/input_engine.hpp), with the same limits.
//
// No imports, so the core, the app's pages and the unit tests all load it.

export const INPUT_RULES_VERSION = 1;

/** Modifiers, as rules name them. Fn is matched only where a rule names it,
 *  since macOS sets it itself on the arrows and function keys. */
export const MODIFIERS = ['cmd', 'ctrl', 'opt', 'shift', 'fn'] as const;
export type Modifier = (typeof MODIFIERS)[number];
/** The modifiers a double tap can be made with. */
export const TAP_MODIFIERS = ['cmd', 'ctrl', 'opt', 'shift'] as const;
export type TapModifier = (typeof TAP_MODIFIERS)[number];

/** Which apps a rule applies in, by bundle id: only these, or all but
 *  these. Left out, it applies in every app. */
export type AppFilter = { only: string[] } | { except: string[] };

/** A key watched as it goes down (and, with `up`, as it comes up), by its
 *  virtual key code, which is the same whatever the keyboard layout. It
 *  goes on to the app. */
export interface KeyRule {
  id: string;
  key: number;
  mods?: Modifier[];
  up?: boolean;
  apps?: AppFilter;
}

/** A modifier tapped twice quickly, alone: pressed and let go within `ms`,
 *  then pressed again within `ms`. */
export interface DoubleTapRule {
  id: string;
  double: TapModifier;
  ms: number;
  apps?: AppFilter;
}

/** One key changed into another as it is pressed. Modifier keys themselves
 *  can't be changed here. */
export interface RemapRule {
  id: string;
  from: { key: number; mods?: Modifier[] };
  to: { key: number; mods?: Modifier[] };
  apps?: AppFilter;
}

/** What a combo key does when it is pressed and let go of quickly, alone:
 *  presses one key (with any modifiers), or turns Caps Lock on or off. */
export type ComboAlone = { key: number; mods?: Modifier[] } | 'caps-lock';

/** One key that, while it is held, adds modifiers to every other key
 *  pressed: never reaching the app itself. Let go of within `ms` with
 *  nothing pressed meanwhile, it does `alone`, if given. A modifier key
 *  can't be one, so macOS is first told to send a spare key in its place
 *  where it should be (src/tweaks/comboKey.ts). */
export interface ComboRule {
  id: string;
  hold: number;
  mods: Modifier[];
  alone?: ComboAlone;
  ms: number;
}

export function isComboRule(rule: RemapRule | ComboRule): rule is ComboRule {
  return 'hold' in rule;
}

/** A key that never reaches the app: said as it goes down and as it comes
 *  up, so a feature can time how long it is held. With `forget`, what was
 *  typed lately in that app is forgotten as it goes down, since what the
 *  feature does with it replaces that text or leaves it be: a word being
 *  followed ends there. */
export interface SwallowRule {
  id: string;
  key: number;
  mods?: Modifier[];
  forget?: boolean;
  apps?: AppFilter;
}

/** The media keys a rule can name: on the keyboard's top row, or a
 *  headset's buttons. macOS sends them apart from other keys. */
export const MEDIA_KEYS = [
  'play',
  'next',
  'previous',
  'fast',
  'rewind',
] as const;
export type MediaKey = (typeof MEDIA_KEYS)[number];

/** A media key that never reaches the app or macOS, whatever modifiers are
 *  held: said as it goes down and as it comes up. */
export interface MediaSwallowRule {
  id: string;
  media: MediaKey;
  apps?: AppFilter;
}

export function isMediaRule(
  rule: SwallowRule | MediaSwallowRule,
): rule is MediaSwallowRule {
  return 'media' in rule;
}

/** Text that, typed at the start of a word, is said to have been typed. */
export interface ExpansionTrigger {
  id: string;
  text: string;
  apps?: AppFilter;
}

/** A word that begins with `lead`, one character that can't be part of a
 *  word, followed as it is typed: each time what was typed after the lead
 *  changes, it is said as a `word` match, with what was typed just before
 *  the lead. Once it no longer ends what was typed (a space, Escape, a
 *  click, the lead deleted), that is said once, with no word. The keys go
 *  on to the app as usual. */
export interface WordRule {
  id: string;
  lead: string;
  apps?: AppFilter;
}

/** A mouse button by the number macOS gives it: 0 is the left button, 1 the
 *  right, 2 the middle, and 3 and up the extra ones (back and forward are
 *  usually 3 and 4). */
export type MouseButton = number;

/** What a button rule may be kept to: a press on a window's green button,
 *  where it would take the window into full screen, or on the Dock icon of
 *  the app in front while it has a window on screen. The tap looks under
 *  the pointer itself, through Accessibility, as the button goes down. */
export const BUTTON_TARGETS = [
  'full-screen-button',
  'front-app-dock-icon',
] as const;
export type ButtonTarget = (typeof BUTTON_TARGETS)[number];

/** A mouse button watched as it goes down (and, with `up`, as it comes up),
 *  with where the pointer was. With `drop`, the press, its drags and its
 *  release never reach the app, and it is always said going up. With
 *  `target`, which needs `drop`, only a press on that is matched; every
 *  other press goes on as if there were no rule. */
export interface ButtonRule {
  id: string;
  button: MouseButton;
  mods?: Modifier[];
  up?: boolean;
  drop?: boolean;
  target?: ButtonTarget;
  apps?: AppFilter;
}

/** A mouse button held while the pointer moves: where it is, said at most
 *  once every `ms` so that a drag doesn't flood the core. The drag itself
 *  goes on to the app. */
export interface DragRule {
  id: string;
  button: MouseButton;
  mods?: Modifier[];
  ms?: number;
  apps?: AppFilter;
}

/** What a scroll rule does to the scrolling it matches: drops it, turns
 *  it the other way on both axes or on one, or shapes a notch of a wheel
 *  (`SCROLL_SHAPES`). */
export const SCROLL_CHANGES = [
  'drop',
  'invert',
  'invert-x',
  'invert-y',
  'even',
  'smooth',
] as const;
export type ScrollChange = (typeof SCROLL_CHANGES)[number];

/** The changes that shape a notch rather than drop it or turn it round:
 *  `even` moves every notch `lines` lines, however fast the wheel turns,
 *  and `smooth` keeps the notch from the app and glides `points` points
 *  in its place, eased over `glideMs`. They are made after any turning
 *  round, so the two can be had together, and only to a notched wheel. */
export const SCROLL_SHAPES = ['even', 'smooth'] as const;
export type ScrollShape = (typeof SCROLL_SHAPES)[number];

export function isScrollShape(change: ScrollChange | undefined): boolean {
  return change === 'even' || change === 'smooth';
}

/** How many points macOS takes a line of a notched wheel to be, which the
 *  tap uses for a notch it makes even, and as what is watched of it. */
export const POINTS_PER_LINE = 10;

/** Scrolling, from a trackpad or a multi-touch mouse (`continuous`) or from
 *  a wheel that moves in notches (not continuous); left out, from either.
 *  Without `change` it is watched, as the app gets it: what was scrolled
 *  since it was last said is said at most once every `ms`. With one, it is
 *  changed and not said; where two would drop or turn it, the first does,
 *  and where two would shape it, the first does. */
export interface ScrollRule {
  id: string;
  continuous?: boolean;
  mods?: Modifier[];
  change?: ScrollChange;
  ms?: number;
  /** For `even`: the lines each notch moves. */
  lines?: number;
  /** For `smooth`: the points each notch glides. */
  points?: number;
  /** For `smooth`: how long a glide takes. */
  glideMs?: number;
  apps?: AppFilter;
}

/** A key pressed again too soon after it was let go of, which a worn
 *  keyboard does by itself: a press that isn't the key repeating as it is
 *  held, within `ms` of the same key coming up, never reaches the app, nor
 *  does its release. Modifier keys aren't filtered. */
export interface KeyChatterRule {
  id: string;
  ms: number;
  apps?: AppFilter;
}

/** The same for a mouse button, which a worn one does as a click that
 *  comes out double: a press within `ms` of the same button coming up,
 *  with its drags and its release, never reaches the app. */
export interface ButtonChatterRule {
  id: string;
  button: MouseButton;
  ms: number;
  apps?: AppFilter;
}

/** Every key kept from the apps and macOS for `ms`, counted from when the
 *  tap first has this rule, so that the keyboard can be wiped clean. A
 *  key already held as it begins still comes up; the mouse still works.
 *  The tap ends it by itself at the time even if the core never takes it
 *  away; a lock with another id starts the time again. */
export interface LockRule {
  id: string;
  ms: number;
}

export interface InputRules {
  v: typeof INPUT_RULES_VERSION;
  keys: (KeyRule | DoubleTapRule)[];
  remaps: (RemapRule | ComboRule)[];
  swallow: (SwallowRule | MediaSwallowRule)[];
  expansions: {
    triggers: ExpansionTrigger[];
    /** Triggers match only once one of these characters follows them;
     *  null to match as the trigger's last character is typed. */
    delimiter: string | null;
  };
  mouse: { buttons: ButtonRule[]; drags: DragRule[] };
  scroll: { rules: ScrollRule[] };
  /** Left out where nothing is filtered, as rules were before there were
   *  filters. */
  chatter?: { keys: KeyChatterRule[]; buttons: ButtonChatterRule[] };
  /** Left out where the keys aren't locked. */
  lock?: LockRule;
  /** Left out where no word is followed, as rules were before there were
   *  words to follow. */
  words?: WordRule[];
}

/** The limits the native side holds the rules to as well. */
export const INPUT_LIMITS = {
  rules: 256,
  triggers: 4096,
  triggerLength: 32,
  apps: 64,
  appLength: 255,
  idLength: 128,
  delimiters: 16,
  doubleMs: { min: 100, max: 1000 },
  /** Only one key can stand for modifiers at a time. */
  combos: 1,
  /** How quickly a combo key must be let go of to count as pressed alone. */
  comboMs: { min: 100, max: 1000 },
  /** The highest button number macOS gives. */
  button: 31,
  /** How often a drag or scrolling may be said, and how often when a rule
   *  doesn't say. */
  reportMs: { min: 8, max: 1000, drag: 50, scroll: 100 },
  /** How soon after a key or button comes up a press may be dropped: short
   *  enough that no one presses that fast on purpose. */
  chatterMs: { min: 30, max: 150 },
  /** How long the keys may be locked: never more than two minutes, so the
   *  keyboard always comes back by itself. */
  lockMs: { min: 1000, max: 120_000 },
  /** How many words can be followed at once, and the most characters a
   *  followed word and what is said of the text before it hold. */
  words: 8,
  wordLength: 32,
  wordBefore: 16,
  /** How far a shaped notch moves, and how long a smooth one glides: from
   *  the shortest glide that still looks smooth to the longest that
   *  doesn't feel late. */
  scrollLines: { min: 1, max: 20 },
  scrollPoints: { min: 1, max: 400 },
  glideMs: { min: 120, max: 300 },
  bytes: 1 << 20,
} as const;

/** The left button. It can't be dropped without a modifier, so that no rule
 *  can leave the person unable to click, unless the rule is kept to a
 *  target, which leaves every other click alone. */
export const LEFT_BUTTON = 0;

/** Virtual key codes of the modifier keys and Caps Lock, which only a
 *  double tap can be made of. */
const MODIFIER_KEYS = new Set([54, 55, 56, 57, 58, 59, 60, 61, 62, 63]);

export function emptyInputRules(): InputRules {
  return {
    v: INPUT_RULES_VERSION,
    keys: [],
    remaps: [],
    swallow: [],
    expansions: { triggers: [], delimiter: null },
    mouse: { buttons: [], drags: [] },
    scroll: { rules: [] },
  };
}

export type Checked<T> = { ok: true; value: T } | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a character is part of a word, as the native side counts it. */
export function isWordChar(char: string): boolean {
  const c = char.codePointAt(0) ?? 0;
  if (c < 0x80) return /[0-9A-Za-z_]/.test(char);
  if (c < 0xc0 || c === 0xd7 || c === 0xf7) return false;
  if (c >= 0x2000 && c <= 0x2bff) return false;
  if (c >= 0x3000 && c <= 0x303f) return false;
  if (c >= 0xff00 && c <= 0xff0f) return false;
  return true;
}

class Refused extends Error {}

function refuse(where: string, what: string): never {
  throw new Refused(`${where}: ${what}`);
}

function onlyFields(
  value: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
): void {
  for (const name of Object.keys(value)) {
    if (!allowed.includes(name)) refuse(where, `unknown field ${name}`);
  }
}

function readId(value: unknown, where: string, ids: Set<string>): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > INPUT_LIMITS.idLength ||
    // Plain characters only: ids name rules, not text.
    !/^[\w.:/-]+$/.test(value)
  ) {
    refuse(where, 'bad id');
  }
  if (ids.has(value)) refuse(where, `id ${value} used twice`);
  ids.add(value);
  return value;
}

function readKey(value: unknown, where: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > 127
  ) {
    refuse(where, 'bad key code');
  }
  return value;
}

function readMods(value: unknown, where: string): Modifier[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) refuse(where, 'bad modifiers');
  const seen = new Set<Modifier>();
  for (const mod of value) {
    if (!MODIFIERS.includes(mod as Modifier)) refuse(where, 'bad modifier');
    if (seen.has(mod as Modifier)) refuse(where, 'modifier named twice');
    seen.add(mod as Modifier);
  }
  return [...seen];
}

function readApps(value: unknown, where: string): AppFilter | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) refuse(where, 'bad apps');
  const keys = Object.keys(value);
  if (keys.length !== 1 || (keys[0] !== 'only' && keys[0] !== 'except')) {
    refuse(where, 'apps needs only or except');
  }
  const list = value[keys[0]];
  if (
    !Array.isArray(list) ||
    list.length === 0 ||
    list.length > INPUT_LIMITS.apps
  ) {
    refuse(where, 'bad apps');
  }
  for (const app of list) {
    if (
      typeof app !== 'string' ||
      app.length === 0 ||
      app.length > INPUT_LIMITS.appLength
    ) {
      refuse(where, 'bad app');
    }
  }
  const apps = [...(list as string[])];
  return keys[0] === 'only' ? { only: apps } : { except: apps };
}

function readList(value: unknown, where: string, max: number): unknown[] {
  if (!Array.isArray(value)) refuse(where, 'not a list');
  if (value.length > max) refuse(where, 'too many');
  return value;
}

function withApps<T extends object>(rule: T, apps: AppFilter | undefined): T {
  return apps ? { ...rule, apps } : rule;
}

function withMods<T extends object>(rule: T, mods: Modifier[] | undefined): T {
  return mods && mods.length > 0 ? { ...rule, mods } : rule;
}

function readKeyRule(
  value: unknown,
  where: string,
  ids: Set<string>,
): KeyRule | DoubleTapRule {
  if (!isRecord(value)) refuse(where, 'not an object');
  if ('double' in value) {
    onlyFields(value, ['id', 'double', 'ms', 'apps'], where);
    const id = readId(value.id, where, ids);
    if (!TAP_MODIFIERS.includes(value.double as TapModifier)) {
      refuse(where, 'bad modifier to tap');
    }
    const ms = value.ms;
    if (
      typeof ms !== 'number' ||
      !Number.isFinite(ms) ||
      ms < INPUT_LIMITS.doubleMs.min ||
      ms > INPUT_LIMITS.doubleMs.max
    ) {
      refuse(where, 'bad time');
    }
    return withApps(
      { id, double: value.double as TapModifier, ms },
      readApps(value.apps, where),
    );
  }
  onlyFields(value, ['id', 'key', 'mods', 'up', 'apps'], where);
  const id = readId(value.id, where, ids);
  const key = readKey(value.key, where);
  const mods = readMods(value.mods, where);
  if (value.up !== undefined && typeof value.up !== 'boolean') {
    refuse(where, 'bad up');
  }
  const rule: KeyRule = withMods({ id, key }, mods);
  if (value.up === true) rule.up = true;
  return withApps(rule, readApps(value.apps, where));
}

function readStroke(
  value: unknown,
  where: string,
): { key: number; mods?: Modifier[] } {
  if (!isRecord(value)) refuse(where, 'bad key');
  onlyFields(value, ['key', 'mods'], where);
  const key = readKey(value.key, where);
  if (MODIFIER_KEYS.has(key)) refuse(where, 'a modifier key can’t be changed');
  return withMods({ key }, readMods(value.mods, where));
}

function readCombo(
  value: Record<string, unknown>,
  where: string,
  ids: Set<string>,
): ComboRule {
  onlyFields(value, ['id', 'hold', 'mods', 'alone', 'ms'], where);
  const id = readId(value.id, where, ids);
  const hold = readKey(value.hold, where);
  if (MODIFIER_KEYS.has(hold))
    refuse(where, 'a modifier key can’t be held for others');
  const mods = readMods(value.mods, where);
  // Fn alone isn't a combination any app listens for.
  if (!mods?.some((m) => m !== 'fn')) refuse(where, 'a combo needs modifiers');
  const ms = value.ms;
  if (
    typeof ms !== 'number' ||
    !Number.isFinite(ms) ||
    ms < INPUT_LIMITS.comboMs.min ||
    ms > INPUT_LIMITS.comboMs.max
  ) {
    refuse(where, 'bad time');
  }
  const rule: ComboRule = { id, hold, mods, ms };
  if (value.alone === 'caps-lock') rule.alone = 'caps-lock';
  else if (value.alone !== undefined) {
    // It may press the key held itself: what Offlane presses goes past the
    // tap, so it doesn't start holding again.
    rule.alone = readStroke(value.alone, `${where} alone`);
  }
  return rule;
}

function readRemap(
  value: unknown,
  where: string,
  ids: Set<string>,
): RemapRule | ComboRule {
  if (!isRecord(value)) refuse(where, 'not an object');
  if ('hold' in value) return readCombo(value, where, ids);
  onlyFields(value, ['id', 'from', 'to', 'apps'], where);
  const id = readId(value.id, where, ids);
  return withApps(
    {
      id,
      from: readStroke(value.from, `${where} from`),
      to: readStroke(value.to, `${where} to`),
    },
    readApps(value.apps, where),
  );
}

function readSwallow(
  value: unknown,
  where: string,
  ids: Set<string>,
): SwallowRule | MediaSwallowRule {
  if (!isRecord(value)) refuse(where, 'not an object');
  if ('media' in value) {
    onlyFields(value, ['id', 'media', 'apps'], where);
    const id = readId(value.id, where, ids);
    if (!MEDIA_KEYS.includes(value.media as MediaKey)) {
      refuse(where, 'bad media key');
    }
    return withApps(
      { id, media: value.media as MediaKey },
      readApps(value.apps, where),
    );
  }
  onlyFields(value, ['id', 'key', 'mods', 'forget', 'apps'], where);
  const id = readId(value.id, where, ids);
  const key = readKey(value.key, where);
  if (MODIFIER_KEYS.has(key)) refuse(where, 'a modifier key can’t be dropped');
  const rule: SwallowRule = withMods({ id, key }, readMods(value.mods, where));
  if (readBool(value.forget, where, 'forget')) rule.forget = true;
  return withApps(rule, readApps(value.apps, where));
}

function readTrigger(
  value: unknown,
  where: string,
  ids: Set<string>,
): ExpansionTrigger {
  if (!isRecord(value)) refuse(where, 'not an object');
  onlyFields(value, ['id', 'text', 'apps'], where);
  const id = readId(value.id, where, ids);
  const text = value.text;
  if (typeof text !== 'string' || !text.isWellFormed()) {
    refuse(where, 'bad text');
  }
  const length = [...text].length;
  if (length === 0 || length > INPUT_LIMITS.triggerLength) {
    refuse(where, 'text too long or empty');
  }
  // Control characters can't be typed into a word.
  for (const char of text) {
    const c = char.codePointAt(0) ?? 0;
    if (c < 0x20 || c === 0x7f) refuse(where, 'bad character');
  }
  return withApps({ id, text }, readApps(value.apps, where));
}

function readDelimiter(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !value.isWellFormed()) {
    refuse('expansions', 'bad delimiter');
  }
  const chars = [...value];
  if (chars.length === 0 || chars.length > INPUT_LIMITS.delimiters) {
    refuse('expansions', 'bad delimiter');
  }
  // A letter or digit would end every word it is in.
  if (chars.some(isWordChar)) refuse('expansions', 'bad delimiter');
  return value;
}

function readButton(value: unknown, where: string): MouseButton {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > INPUT_LIMITS.button
  ) {
    refuse(where, 'bad button');
  }
  return value;
}

/** How often a drag or scrolling is said; left out, the native side uses
 *  its own default, so it stays left out. */
function readReportMs(value: unknown, where: string): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < INPUT_LIMITS.reportMs.min ||
    value > INPUT_LIMITS.reportMs.max
  ) {
    refuse(where, 'bad time');
  }
  return value;
}

function readBool(value: unknown, where: string, name: string): boolean {
  if (value !== undefined && typeof value !== 'boolean') {
    refuse(where, `bad ${name}`);
  }
  return value === true;
}

function readButtonRule(
  value: unknown,
  where: string,
  ids: Set<string>,
): ButtonRule {
  if (!isRecord(value)) refuse(where, 'not an object');
  onlyFields(
    value,
    ['id', 'button', 'mods', 'up', 'drop', 'target', 'apps'],
    where,
  );
  const id = readId(value.id, where, ids);
  const button = readButton(value.button, where);
  const mods = readMods(value.mods, where);
  const up = readBool(value.up, where, 'up');
  const drop = readBool(value.drop, where, 'drop');
  const target = value.target;
  if (
    target !== undefined &&
    !BUTTON_TARGETS.includes(target as ButtonTarget)
  ) {
    refuse(where, 'bad target');
  }
  // A target is looked for only to keep the press from what it is on.
  if (target !== undefined && !drop) refuse(where, 'a target needs drop');
  if (
    drop &&
    target === undefined &&
    button === LEFT_BUTTON &&
    !mods?.some((m) => m !== 'fn')
  ) {
    refuse(where, 'the left button can’t be dropped without a modifier');
  }
  const rule: ButtonRule = withMods({ id, button }, mods);
  if (up) rule.up = true;
  if (drop) rule.drop = true;
  if (target !== undefined) rule.target = target as ButtonTarget;
  return withApps(rule, readApps(value.apps, where));
}

function readDragRule(
  value: unknown,
  where: string,
  ids: Set<string>,
): DragRule {
  if (!isRecord(value)) refuse(where, 'not an object');
  onlyFields(value, ['id', 'button', 'mods', 'ms', 'apps'], where);
  const id = readId(value.id, where, ids);
  const rule: DragRule = withMods(
    { id, button: readButton(value.button, where) },
    readMods(value.mods, where),
  );
  const ms = readReportMs(value.ms, where);
  if (ms !== undefined) rule.ms = ms;
  return withApps(rule, readApps(value.apps, where));
}

function readScrollRule(
  value: unknown,
  where: string,
  ids: Set<string>,
): ScrollRule {
  if (!isRecord(value)) refuse(where, 'not an object');
  onlyFields(
    value,
    [
      'id',
      'continuous',
      'mods',
      'change',
      'ms',
      'lines',
      'points',
      'glideMs',
      'apps',
    ],
    where,
  );
  const id = readId(value.id, where, ids);
  const rule: ScrollRule = withMods({ id }, readMods(value.mods, where));
  if (value.continuous !== undefined) {
    if (typeof value.continuous !== 'boolean') refuse(where, 'bad continuous');
    rule.continuous = value.continuous;
  }
  if (value.change !== undefined) {
    if (!SCROLL_CHANGES.includes(value.change as ScrollChange)) {
      refuse(where, 'bad change');
    }
    // A changing rule isn't said, so it has no time to be said by.
    if (value.ms !== undefined) refuse(where, 'a change has no time');
    rule.change = value.change as ScrollChange;
  }
  // Each shape takes its own amounts, and no other rule takes any.
  const wants = {
    lines: rule.change === 'even',
    points: rule.change === 'smooth',
    glideMs: rule.change === 'smooth',
  };
  for (const [name, wanted] of Object.entries(wants)) {
    if ((value[name] !== undefined) !== wanted) {
      refuse(where, wanted ? `no ${name}` : `a stray ${name}`);
    }
  }
  if (isScrollShape(rule.change)) {
    // A trackpad's scrolling is already smooth and even: only a notched
    // wheel's is ever shaped.
    if (rule.continuous !== false) refuse(where, 'only a wheel is shaped');
    if (rule.change === 'even') {
      rule.lines = readWhole(value.lines, where, INPUT_LIMITS.scrollLines);
    } else {
      rule.points = readWhole(value.points, where, INPUT_LIMITS.scrollPoints);
      rule.glideMs = readMs(value.glideMs, where, INPUT_LIMITS.glideMs);
    }
  }
  const ms = readReportMs(value.ms, where);
  if (ms !== undefined) rule.ms = ms;
  return withApps(rule, readApps(value.apps, where));
}

/** A whole number within limits. */
function readWhole(
  value: unknown,
  where: string,
  limits: { min: number; max: number },
): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < limits.min ||
    value > limits.max
  ) {
    refuse(where, 'bad amount');
  }
  return value;
}

function readMs(
  value: unknown,
  where: string,
  limits: { min: number; max: number },
): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < limits.min ||
    value > limits.max
  ) {
    refuse(where, 'bad time');
  }
  return value;
}

function readKeyChatter(
  value: unknown,
  where: string,
  ids: Set<string>,
): KeyChatterRule {
  if (!isRecord(value)) refuse(where, 'not an object');
  onlyFields(value, ['id', 'ms', 'apps'], where);
  const id = readId(value.id, where, ids);
  const ms = readMs(value.ms, where, INPUT_LIMITS.chatterMs);
  return withApps({ id, ms }, readApps(value.apps, where));
}

function readButtonChatter(
  value: unknown,
  where: string,
  ids: Set<string>,
): ButtonChatterRule {
  if (!isRecord(value)) refuse(where, 'not an object');
  onlyFields(value, ['id', 'button', 'ms', 'apps'], where);
  const id = readId(value.id, where, ids);
  const button = readButton(value.button, where);
  const ms = readMs(value.ms, where, INPUT_LIMITS.chatterMs);
  return withApps({ id, button, ms }, readApps(value.apps, where));
}

function readChatter(
  value: unknown,
  ids: Set<string>,
): InputRules['chatter'] | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) refuse('chatter', 'not an object');
  onlyFields(value, ['keys', 'buttons'], 'chatter');
  const keys = readList(value.keys, 'chatter keys', INPUT_LIMITS.rules).map(
    (rule, i) => readKeyChatter(rule, `chatter keys ${i}`, ids),
  );
  const buttons = readList(
    value.buttons,
    'chatter buttons',
    INPUT_LIMITS.rules,
  ).map((rule, i) => readButtonChatter(rule, `chatter buttons ${i}`, ids));
  // Two filters for the same button would leave it unclear which time
  // holds.
  const seen = new Set<number>();
  for (const rule of buttons) {
    if (seen.has(rule.button)) refuse('chatter', 'button filtered twice');
    seen.add(rule.button);
  }
  return { keys, buttons };
}

/** One character that can't be part of a word, and can be typed. */
function isLead(value: unknown): value is string {
  if (typeof value !== 'string' || !value.isWellFormed()) return false;
  const chars = [...value];
  if (chars.length !== 1) return false;
  const c = chars[0].codePointAt(0) ?? 0;
  return c > 0x20 && c !== 0x7f && !isWordChar(chars[0]);
}

function readWords(value: unknown, ids: Set<string>): WordRule[] | undefined {
  if (value === undefined) return undefined;
  const words = readList(value, 'words', INPUT_LIMITS.words).map((rule, i) => {
    const where = `words ${i}`;
    if (!isRecord(rule)) refuse(where, 'not an object');
    onlyFields(rule, ['id', 'lead', 'apps'], where);
    const id = readId(rule.id, where, ids);
    if (!isLead(rule.lead)) refuse(where, 'bad lead');
    return withApps({ id, lead: rule.lead }, readApps(rule.apps, where));
  });
  return words.length > 0 ? words : undefined;
}

function readLock(value: unknown, ids: Set<string>): LockRule | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) refuse('lock', 'not an object');
  onlyFields(value, ['id', 'ms'], 'lock');
  const id = readId(value.id, 'lock', ids);
  return { id, ms: readMs(value.ms, 'lock', INPUT_LIMITS.lockMs) };
}

function readMouse(value: unknown, ids: Set<string>): InputRules['mouse'] {
  if (!isRecord(value)) refuse('mouse', 'not an object');
  onlyFields(value, ['buttons', 'drags'], 'mouse');
  return {
    buttons: readList(value.buttons, 'buttons', INPUT_LIMITS.rules).map(
      (rule, i) => readButtonRule(rule, `buttons ${i}`, ids),
    ),
    drags: readList(value.drags, 'drags', INPUT_LIMITS.rules).map((rule, i) =>
      readDragRule(rule, `drags ${i}`, ids),
    ),
  };
}

function readScroll(value: unknown, ids: Set<string>): InputRules['scroll'] {
  if (!isRecord(value)) refuse('scroll', 'not an object');
  onlyFields(value, ['rules'], 'scroll');
  return {
    rules: readList(value.rules, 'scroll', INPUT_LIMITS.rules).map((rule, i) =>
      readScrollRule(rule, `scroll ${i}`, ids),
    ),
  };
}

/**
 * Checks a whole set of rules, as they will be pushed down: every field
 * known, in range and of the right kind, every id used once. Gives back a
 * clean copy holding only what was checked.
 */
export function checkInputRules(value: unknown): Checked<InputRules> {
  try {
    if (!isRecord(value)) refuse('rules', 'not an object');
    onlyFields(
      value,
      [
        'v',
        'keys',
        'remaps',
        'swallow',
        'expansions',
        'mouse',
        'scroll',
        'chatter',
        'lock',
        'words',
      ],
      'rules',
    );
    if (value.v !== INPUT_RULES_VERSION) refuse('rules', 'unknown version');
    const ids = new Set<string>();
    const keys = readList(value.keys, 'keys', INPUT_LIMITS.rules).map(
      (rule, i) => readKeyRule(rule, `keys ${i}`, ids),
    );
    const remaps = readList(value.remaps, 'remaps', INPUT_LIMITS.rules).map(
      (rule, i) => readRemap(rule, `remaps ${i}`, ids),
    );
    const swallow = readList(value.swallow, 'swallow', INPUT_LIMITS.rules).map(
      (rule, i) => readSwallow(rule, `swallow ${i}`, ids),
    );
    const combos = remaps.filter(isComboRule);
    if (combos.length > INPUT_LIMITS.combos) {
      refuse('remaps', 'too many combos');
    }
    // A key held for modifiers is that rule's alone: nothing else may
    // change or drop it.
    for (const combo of combos) {
      const taken = [
        ...remaps.flatMap((rule) => (isComboRule(rule) ? [] : [rule.from.key])),
        ...swallow.flatMap((rule) => (isMediaRule(rule) ? [] : [rule.key])),
      ];
      if (taken.includes(combo.hold)) refuse('remaps', 'combo key used twice');
    }
    const expansions = value.expansions;
    if (!isRecord(expansions)) refuse('expansions', 'not an object');
    onlyFields(expansions, ['triggers', 'delimiter'], 'expansions');
    const triggers = readList(
      expansions.triggers,
      'expansions',
      INPUT_LIMITS.triggers,
    ).map((trigger, i) => readTrigger(trigger, `triggers ${i}`, ids));
    const rules: InputRules = {
      v: INPUT_RULES_VERSION,
      keys,
      remaps,
      swallow,
      expansions: { triggers, delimiter: readDelimiter(expansions.delimiter) },
      mouse: readMouse(value.mouse, ids),
      scroll: readScroll(value.scroll, ids),
    };
    const chatter = readChatter(value.chatter, ids);
    if (chatter) rules.chatter = chatter;
    const lock = readLock(value.lock, ids);
    if (lock) rules.lock = lock;
    const words = readWords(value.words, ids);
    if (words) rules.words = words;
    if (JSON.stringify(rules).length > INPUT_LIMITS.bytes) {
      refuse('rules', 'too large');
    }
    return { ok: true, value: rules };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, error: error.message };
    throw error;
  }
}

/** Whether the rules have nothing to watch, so no tap is needed. */
export function rulesAreEmpty(rules: InputRules): boolean {
  return (
    rules.keys.length === 0 &&
    rules.remaps.length === 0 &&
    rules.swallow.length === 0 &&
    rules.expansions.triggers.length === 0 &&
    rules.mouse.buttons.length === 0 &&
    rules.mouse.drags.length === 0 &&
    rules.scroll.rules.length === 0 &&
    (rules.chatter?.keys.length ?? 0) === 0 &&
    (rules.chatter?.buttons.length ?? 0) === 0 &&
    rules.lock === undefined &&
    (rules.words?.length ?? 0) === 0
  );
}

/** What macOS must allow for these rules. Watching needs Input Monitoring
 *  ('listen'); changing or dropping keys, clicks or scrolling needs a tap
 *  that may change them, which needs Accessibility ('post') as well. */
export type InputAccess = 'listen' | 'post';

/** Whether the rules change or drop anything, rather than only watch. */
export function rulesChange(rules: InputRules): boolean {
  return (
    rules.remaps.length > 0 ||
    rules.swallow.length > 0 ||
    rules.mouse.buttons.some((rule) => rule.drop === true) ||
    rules.scroll.rules.some((rule) => rule.change !== undefined) ||
    // Filters and the lock drop what they catch.
    (rules.chatter?.keys.length ?? 0) > 0 ||
    (rules.chatter?.buttons.length ?? 0) > 0 ||
    rules.lock !== undefined
  );
}

export function accessNeeded(rules: InputRules): InputAccess[] {
  if (rulesAreEmpty(rules)) return [];
  return rulesChange(rules) ? ['listen', 'post'] : ['listen'];
}

// ---- Merging each feature's part

/** What one feature asks the monitor for. Its ids are its own: the monitor
 *  puts the feature's name in front of each. */
export interface RulesPart {
  keys?: (KeyRule | DoubleTapRule)[];
  remaps?: (RemapRule | ComboRule)[];
  swallow?: (SwallowRule | MediaSwallowRule)[];
  triggers?: ExpansionTrigger[];
  /** Only the feature that gives triggers sets this. */
  delimiter?: string | null;
  buttons?: ButtonRule[];
  drags?: DragRule[];
  scroll?: ScrollRule[];
  keyChatter?: KeyChatterRule[];
  buttonChatter?: ButtonChatterRule[];
  lock?: LockRule;
  words?: WordRule[];
}

/** The character between a feature's name and its own id. */
export const OWNER_SEPARATOR = '/';

const OWNER = /^[a-z][a-z0-9-]{0,31}$/;

export function isOwnerName(owner: string): boolean {
  return OWNER.test(owner);
}

/** The modifiers that must match exactly, as one string to compare. */
function exactMods(mods: Modifier[] | undefined): string {
  return (mods ?? [])
    .filter((m) => m !== 'fn')
    .sort()
    .join('+');
}

function sameStroke(
  a: { key: number; mods?: Modifier[] },
  b: { key: number; mods?: Modifier[] },
): boolean {
  return a.key === b.key && exactMods(a.mods) === exactMods(b.mods);
}

/** Whether two scroll rules can match the same scrolling: the same
 *  modifiers, and devices of a kind both take. */
function sameScrolling(a: ScrollRule, b: ScrollRule): boolean {
  return (
    exactMods(a.mods) === exactMods(b.mods) &&
    (a.continuous === undefined ||
      b.continuous === undefined ||
      a.continuous === b.continuous)
  );
}

/**
 * Merges every feature's part into one set of rules, each id prefixed with
 * its feature's name. Refused, naming the feature, if two features would
 * drop or change the same key, hold the same key for modifiers, drop the
 * same media key or mouse button, change the same scrolling, set different
 * delimiters, filter keys pressed too soon, filter the same button, lock
 * the keys, or follow words with the same lead: each has one owner, so
 * neither silently wins.
 */
export function mergeRules(
  parts: ReadonlyMap<string, RulesPart>,
): Checked<InputRules> {
  const rules = emptyInputRules();
  const takenBy: {
    stroke: { key: number; mods?: Modifier[] };
    owner: string;
  }[] = [];
  const mediaBy: { media: MediaKey; owner: string }[] = [];
  const buttonsBy: { rule: ButtonRule; owner: string }[] = [];
  const scrollingBy: { rule: ScrollRule; owner: string }[] = [];
  // The key held for modifiers, whatever else is held with it.
  let heldBy: { key: number; owner: string } | null = null;
  let delimiterOwner: string | null = null;
  let keyChatterOwner: string | null = null;
  const chatterButtonsBy = new Map<number, string>();
  let lockOwner: string | null = null;
  const keyChatter: KeyChatterRule[] = [];
  const buttonChatter: ButtonChatterRule[] = [];
  const words: WordRule[] = [];
  const leadsBy = new Map<string, string>();
  const prefix = (owner: string, id: unknown) =>
    `${owner}${OWNER_SEPARATOR}${String(id)}`;
  for (const [owner, part] of parts) {
    if (!isOwnerName(owner)) return { ok: false, error: 'bad feature name' };
    const take = (stroke: { key: number; mods?: Modifier[] }) => {
      if (heldBy && heldBy.owner !== owner && heldBy.key === stroke.key) {
        return heldBy.owner;
      }
      const other = takenBy.find(
        (t) => t.owner !== owner && sameStroke(t.stroke, stroke),
      );
      if (other) return other.owner;
      takenBy.push({ stroke, owner });
      return null;
    };
    for (const rule of part.keys ?? []) {
      rules.keys.push({ ...rule, id: prefix(owner, rule.id) });
    }
    for (const rule of part.remaps ?? []) {
      if (isComboRule(rule)) {
        // Only one key stands for modifiers, so a second is refused even on
        // another key.
        const other =
          (heldBy && heldBy.owner !== owner ? heldBy : undefined) ??
          takenBy.find((t) => t.owner !== owner && t.stroke.key === rule.hold);
        if (other) {
          return {
            ok: false,
            error: `${owner}: key already used by ${other.owner}`,
          };
        }
        heldBy = { key: rule.hold, owner };
        rules.remaps.push({ ...rule, id: prefix(owner, rule.id) });
        continue;
      }
      const other = take(rule.from);
      if (other) {
        return { ok: false, error: `${owner}: key already used by ${other}` };
      }
      rules.remaps.push({ ...rule, id: prefix(owner, rule.id) });
    }
    for (const rule of part.swallow ?? []) {
      if (isMediaRule(rule)) {
        const other = mediaBy.find(
          (t) => t.owner !== owner && t.media === rule.media,
        );
        if (other) {
          return {
            ok: false,
            error: `${owner}: key already used by ${other.owner}`,
          };
        }
        mediaBy.push({ media: rule.media, owner });
        rules.swallow.push({ ...rule, id: prefix(owner, rule.id) });
        continue;
      }
      const other = take(rule);
      if (other) {
        return { ok: false, error: `${owner}: key already used by ${other}` };
      }
      rules.swallow.push({ ...rule, id: prefix(owner, rule.id) });
    }
    for (const trigger of part.triggers ?? []) {
      rules.expansions.triggers.push({
        ...trigger,
        id: prefix(owner, trigger.id),
      });
    }
    if (part.delimiter !== undefined) {
      if (
        delimiterOwner !== null &&
        rules.expansions.delimiter !== part.delimiter
      ) {
        return {
          ok: false,
          error: `${owner}: delimiter already set by ${delimiterOwner}`,
        };
      }
      delimiterOwner = owner;
      rules.expansions.delimiter = part.delimiter;
    }
    for (const rule of part.buttons ?? []) {
      if (rule.drop === true) {
        // Presses kept to different targets are never on the same thing,
        // but one kept to none takes every press, a target's too.
        const other = buttonsBy.find(
          (t) =>
            t.owner !== owner &&
            t.rule.button === rule.button &&
            exactMods(t.rule.mods) === exactMods(rule.mods) &&
            (t.rule.target === undefined ||
              rule.target === undefined ||
              t.rule.target === rule.target),
        );
        if (other) {
          return {
            ok: false,
            error: `${owner}: button already used by ${other.owner}`,
          };
        }
        buttonsBy.push({ rule, owner });
      }
      rules.mouse.buttons.push({ ...rule, id: prefix(owner, rule.id) });
    }
    for (const rule of part.drags ?? []) {
      rules.mouse.drags.push({ ...rule, id: prefix(owner, rule.id) });
    }
    for (const rule of part.scroll ?? []) {
      if (rule.change !== undefined) {
        // Turning scrolling round and shaping a notch are made one after
        // the other, so one feature may do each to the same scrolling.
        const other = scrollingBy.find(
          (t) =>
            t.owner !== owner &&
            isScrollShape(t.rule.change) === isScrollShape(rule.change) &&
            sameScrolling(t.rule, rule),
        );
        if (other) {
          return {
            ok: false,
            error: `${owner}: scrolling already changed by ${other.owner}`,
          };
        }
        scrollingBy.push({ rule, owner });
      }
      rules.scroll.rules.push({ ...rule, id: prefix(owner, rule.id) });
    }
    if (part.keyChatter?.length) {
      if (keyChatterOwner !== null && keyChatterOwner !== owner) {
        return {
          ok: false,
          error: `${owner}: keys already filtered by ${keyChatterOwner}`,
        };
      }
      keyChatterOwner = owner;
      for (const rule of part.keyChatter) {
        keyChatter.push({ ...rule, id: prefix(owner, rule.id) });
      }
    }
    for (const rule of part.buttonChatter ?? []) {
      const other = chatterButtonsBy.get(rule.button);
      if (other !== undefined && other !== owner) {
        return {
          ok: false,
          error: `${owner}: button already filtered by ${other}`,
        };
      }
      chatterButtonsBy.set(rule.button, owner);
      buttonChatter.push({ ...rule, id: prefix(owner, rule.id) });
    }
    if (part.lock) {
      if (lockOwner !== null) {
        return {
          ok: false,
          error: `${owner}: keys already locked by ${lockOwner}`,
        };
      }
      lockOwner = owner;
      rules.lock = { ...part.lock, id: prefix(owner, part.lock.id) };
    }
    for (const rule of part.words ?? []) {
      const other = leadsBy.get(rule.lead);
      if (other !== undefined && other !== owner) {
        return {
          ok: false,
          error: `${owner}: words already followed by ${other}`,
        };
      }
      leadsBy.set(rule.lead, owner);
      words.push({ ...rule, id: prefix(owner, rule.id) });
    }
  }
  if (words.length > 0) rules.words = words;
  if (keyChatter.length > 0 || buttonChatter.length > 0) {
    rules.chatter = { keys: keyChatter, buttons: buttonChatter };
  }
  return checkInputRules(rules);
}

/** Splits a matched id into its feature and the feature's own id. */
export function splitId(id: string): { owner: string; id: string } | null {
  const at = id.indexOf(OWNER_SEPARATOR);
  if (at <= 0) return null;
  const owner = id.slice(0, at);
  return isOwnerName(owner) ? { owner, id: id.slice(at + 1) } : null;
}

// ---- What comes back up

/** Scrolling said by a watching rule: how far, in points, since it was last
 *  said (up and left are positive, as macOS gives them, and as the app gets
 *  it after any rule turned it round), whether it came from a trackpad or
 *  multi-touch mouse (`continuous`) or a notched wheel, and which device it
 *  came from. */
export interface ScrollAmount {
  dx: number;
  dy: number;
  continuous: boolean;
  /** The device's id, the same for as long as it stays connected; empty
   *  where macOS doesn't give one. */
  device: string;
}

/** A rule matched: `app` is the bundle id of the app in front, `at` when
 *  it happened, in milliseconds since 1970. A mouse button or drag carries
 *  where the pointer was (`point`, in points from the top left of the main
 *  display), and scrolling how much was scrolled (`scroll`). */
/** A word followed as it is typed: what was typed after the lead, and up
 *  to `INPUT_LIMITS.wordBefore` characters typed before the lead, as far
 *  back as what is kept goes. */
export interface TypedWord {
  text: string;
  before: string;
}

export interface InputMatch {
  kind: 'down' | 'up' | 'double' | 'expand' | 'drag' | 'scroll' | 'word';
  id: string;
  app: string;
  at: number;
  point?: { x: number; y: number };
  scroll?: ScrollAmount;
  /** An expansion that matched once a delimiter followed it: that
   *  delimiter, one character, to be typed again after it. */
  ended?: string;
  /** A followed word, as it now is; left out once it has ended. */
  word?: TypedWord;
}

export type InputReport =
  | ({ type: 'match' } & InputMatch)
  /** Secure Input began or ended: while on, nothing typed is matched. */
  | { type: 'secure'; on: boolean }
  /** macOS turned the tap off, and it was turned back on; how many times
   *  that has happened since it started. */
  | { type: 'restarted'; count: number };

const MATCH_KINDS = new Set([
  'down',
  'up',
  'double',
  'expand',
  'drag',
  'scroll',
  'word',
]);

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** A device's id: digits, as the native side writes a 64-bit number. */
const DEVICE = /^\d{0,20}$/;

/** Reads what the native side sends up; null for anything else. */
export function readInputReport(value: unknown): InputReport | null {
  if (!isRecord(value)) return null;
  if (value.kind === 'secure') {
    return typeof value.on === 'boolean'
      ? { type: 'secure', on: value.on }
      : null;
  }
  if (value.kind === 'restarted') {
    const count = value.count;
    return typeof count === 'number' && Number.isInteger(count) && count > 0
      ? { type: 'restarted', count }
      : null;
  }
  if (
    typeof value.kind !== 'string' ||
    !MATCH_KINDS.has(value.kind) ||
    typeof value.id !== 'string' ||
    value.id.length === 0 ||
    typeof value.app !== 'string' ||
    typeof value.at !== 'number' ||
    !Number.isFinite(value.at)
  ) {
    return null;
  }
  const report: { type: 'match' } & InputMatch = {
    type: 'match',
    kind: value.kind as InputMatch['kind'],
    id: value.id,
    app: value.app,
    at: value.at,
  };
  // Where the pointer was: always with a drag, and with a button's press
  // or release; a key's match has none.
  const hasPoint = value.x !== undefined || value.y !== undefined;
  if (hasPoint || report.kind === 'drag') {
    if (!isFiniteNumber(value.x) || !isFiniteNumber(value.y)) return null;
    report.point = { x: value.x, y: value.y };
  }
  if (report.kind === 'scroll') {
    if (
      !isFiniteNumber(value.dx) ||
      !isFiniteNumber(value.dy) ||
      typeof value.continuous !== 'boolean' ||
      typeof value.device !== 'string' ||
      !DEVICE.test(value.device)
    ) {
      return null;
    }
    report.scroll = {
      dx: value.dx,
      dy: value.dy,
      continuous: value.continuous,
      device: value.device,
    };
  }
  if (value.ended !== undefined) {
    // Only an expansion ends with a delimiter, and a delimiter is one
    // character that can't be part of a word.
    const ended = value.ended;
    if (
      report.kind !== 'expand' ||
      typeof ended !== 'string' ||
      !ended.isWellFormed() ||
      [...ended].length !== 1 ||
      isWordChar(ended)
    ) {
      return null;
    }
    report.ended = ended;
  }
  if (value.text !== undefined || value.before !== undefined) {
    const word = wordOf(value.text, value.before);
    if (report.kind !== 'word' || !word) return null;
    report.word = word;
  }
  return report;
}

/** A followed word as the native side says it: word characters only, and
 *  no more of either part than it keeps. */
function wordOf(text: unknown, before: unknown): TypedWord | null {
  if (typeof text !== 'string' || typeof before !== 'string') return null;
  if (!text.isWellFormed() || !before.isWellFormed()) return null;
  const chars = [...text];
  if (chars.length === 0 || chars.length > INPUT_LIMITS.wordLength) {
    return null;
  }
  if (!chars.every(isWordChar)) return null;
  if ([...before].length > INPUT_LIMITS.wordBefore) return null;
  return { text, before };
}
