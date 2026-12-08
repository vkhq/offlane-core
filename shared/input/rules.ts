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

/** A key that never reaches the app: said as it goes down and as it comes
 *  up, so a feature can time how long it is held. */
export interface SwallowRule {
  id: string;
  key: number;
  mods?: Modifier[];
  apps?: AppFilter;
}

/** Text that, typed at the start of a word, is said to have been typed. */
export interface ExpansionTrigger {
  id: string;
  text: string;
  apps?: AppFilter;
}

export interface InputRules {
  v: typeof INPUT_RULES_VERSION;
  keys: (KeyRule | DoubleTapRule)[];
  remaps: RemapRule[];
  swallow: SwallowRule[];
  expansions: {
    triggers: ExpansionTrigger[];
    /** Triggers match only once one of these characters follows them;
     *  null to match as the trigger's last character is typed. */
    delimiter: string | null;
  };
  /** Mouse buttons and scrolling: empty in this version. */
  mouse: Record<string, never>;
  scroll: Record<string, never>;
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
  bytes: 1 << 20,
} as const;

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
    mouse: {},
    scroll: {},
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

function readRemap(value: unknown, where: string, ids: Set<string>): RemapRule {
  if (!isRecord(value)) refuse(where, 'not an object');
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
): SwallowRule {
  if (!isRecord(value)) refuse(where, 'not an object');
  onlyFields(value, ['id', 'key', 'mods', 'apps'], where);
  const id = readId(value.id, where, ids);
  const key = readKey(value.key, where);
  if (MODIFIER_KEYS.has(key)) refuse(where, 'a modifier key can’t be dropped');
  return withApps(
    withMods({ id, key }, readMods(value.mods, where)),
    readApps(value.apps, where),
  );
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

function readEmpty(value: unknown, where: string): Record<string, never> {
  if (!isRecord(value) || Object.keys(value).length > 0) {
    refuse(where, 'must be empty in this version');
  }
  return {};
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
      ['v', 'keys', 'remaps', 'swallow', 'expansions', 'mouse', 'scroll'],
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
      mouse: readEmpty(value.mouse, 'mouse'),
      scroll: readEmpty(value.scroll, 'scroll'),
    };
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
    rules.expansions.triggers.length === 0
  );
}

/** What macOS must allow for these rules. Watching needs Input Monitoring
 *  ('listen'); changing or dropping keys needs a tap that may change them,
 *  which needs Accessibility ('post') as well. */
export type InputAccess = 'listen' | 'post';

export function accessNeeded(rules: InputRules): InputAccess[] {
  if (rulesAreEmpty(rules)) return [];
  return rules.remaps.length > 0 || rules.swallow.length > 0
    ? ['listen', 'post']
    : ['listen'];
}

// ---- Merging each feature's part

/** What one feature asks the monitor for. Its ids are its own: the monitor
 *  puts the feature's name in front of each. */
export interface RulesPart {
  keys?: (KeyRule | DoubleTapRule)[];
  remaps?: RemapRule[];
  swallow?: SwallowRule[];
  triggers?: ExpansionTrigger[];
  /** Only the feature that gives triggers sets this. */
  delimiter?: string | null;
}

/** The character between a feature's name and its own id. */
export const OWNER_SEPARATOR = '/';

const OWNER = /^[a-z][a-z0-9-]{0,31}$/;

export function isOwnerName(owner: string): boolean {
  return OWNER.test(owner);
}

function sameStroke(
  a: { key: number; mods?: Modifier[] },
  b: { key: number; mods?: Modifier[] },
): boolean {
  if (a.key !== b.key) return false;
  const exact = (mods: Modifier[] | undefined) =>
    (mods ?? [])
      .filter((m) => m !== 'fn')
      .sort()
      .join('+');
  return exact(a.mods) === exact(b.mods);
}

/**
 * Merges every feature's part into one set of rules, each id prefixed with
 * its feature's name. Refused, naming the feature, if two features would
 * drop or change the same key, or set different delimiters: one key has one
 * owner, so neither silently wins.
 */
export function mergeRules(
  parts: ReadonlyMap<string, RulesPart>,
): Checked<InputRules> {
  const rules = emptyInputRules();
  const takenBy: {
    stroke: { key: number; mods?: Modifier[] };
    owner: string;
  }[] = [];
  let delimiterOwner: string | null = null;
  const prefix = (owner: string, id: unknown) =>
    `${owner}${OWNER_SEPARATOR}${String(id)}`;
  for (const [owner, part] of parts) {
    if (!isOwnerName(owner)) return { ok: false, error: 'bad feature name' };
    const take = (stroke: { key: number; mods?: Modifier[] }) => {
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
      const other = take(rule.from);
      if (other) {
        return { ok: false, error: `${owner}: key already used by ${other}` };
      }
      rules.remaps.push({ ...rule, id: prefix(owner, rule.id) });
    }
    for (const rule of part.swallow ?? []) {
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

/** A rule matched: `app` is the bundle id of the app in front, `at` when
 *  it happened, in milliseconds since 1970. */
export interface InputMatch {
  kind: 'down' | 'up' | 'double' | 'expand';
  id: string;
  app: string;
  at: number;
}

export type InputReport =
  | ({ type: 'match' } & InputMatch)
  /** Secure Input began or ended: while on, nothing typed is matched. */
  | { type: 'secure'; on: boolean }
  /** macOS turned the tap off, and it was turned back on; how many times
   *  that has happened since it started. */
  | { type: 'restarted'; count: number };

const MATCH_KINDS = new Set(['down', 'up', 'double', 'expand']);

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
  return {
    type: 'match',
    kind: value.kind as InputMatch['kind'],
    id: value.id,
    app: value.app,
    at: value.at,
  };
}
