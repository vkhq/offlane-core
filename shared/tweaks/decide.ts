// SPDX-License-Identifier: GPL-3.0-or-later
// What Tweaks decides, as pure functions: whether this Mac's macOS is new
// enough, what a tweak is missing, which of its settings hold, what is read
// back from its file and what a caller asked for. Everything read here may
// come from a caller or a file, so is untrusted. No Electron, Node or React.
import { checkForm, type FormValues } from '../launcher/views';
import type {
  NeedState,
  TweakChange,
  TweakId,
  TweakNeed,
  TweakSpec,
} from './types';

/** What a tweak's name may be. */
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_ID = 64;

export const isTweakId = (value: unknown): value is TweakId =>
  typeof value === 'string' && value.length <= MAX_ID && ID.test(value);

/** The most settings one tweak may have, and the longest text one holds. */
const MAX_OPTIONS = 32;
const MAX_OPTION_TEXT = 4000;

/**
 * The macOS version a Darwin release is (`23.4.0` is macOS 14.4), or null
 * when it isn't one Offlane runs on. Darwin 25 is macOS 26: Apple moved
 * macOS's numbers to the year that release mostly falls in.
 */
export function macosFromDarwin(release: string): string | null {
  const match = /^(\d+)\.(\d+)/.exec(release);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (major < 20) return null;
  return `${major >= 25 ? major + 1 : major - 9}.${minor}`;
}

/** Whether version `a` is `b` or later; each is numbers with dots between. */
export function atLeast(a: string, b: string): boolean {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const x = left[i] ?? 0;
    const y = right[i] ?? 0;
    if (Number.isNaN(x) || Number.isNaN(y)) return false;
    if (x !== y) return x > y;
  }
  return true;
}

/**
 * Why a tweak can't run on this Mac at all, or undefined if it can. A macOS
 * that can't be read isn't held against it: macOS refuses what it can't do,
 * and the tweak is turned off with a note.
 */
export function tooOld(
  spec: TweakSpec,
  macos: string | null,
): string | undefined {
  if (!spec.minMacOS || macos === null) return undefined;
  return atLeast(macos, spec.minMacOS)
    ? undefined
    : `Needs macOS ${spec.minMacOS} or later.`;
}

/** What a tweak needs that macOS doesn't allow now. One that can't be read
 *  counts as missing: a tweak never runs on a guess. */
export function missingNeeds(
  needs: readonly TweakNeed[],
  state: (need: TweakNeed) => NeedState,
): TweakNeed[] {
  return needs.filter((need) => state(need) !== 'granted');
}

/** One setting as kept, or its default if what is kept isn't one it can
 *  be (a choice no longer offered, say). */
function optionValue(
  field: NonNullable<TweakSpec['options']>[number],
  kept: unknown,
): string | boolean {
  const checked = checkForm([field], { [field.id]: kept });
  return checked?.[field.id] ?? field.value;
}

/**
 * A tweak's settings from what was kept, which may be from an older Offlane
 * or edited by hand: every one it has, each kept value that still holds,
 * and the default for the rest. Settings it no longer has are left out.
 */
export function optionsOf(spec: TweakSpec, kept: unknown): FormValues {
  const given =
    kept && typeof kept === 'object' && !Array.isArray(kept)
      ? (kept as Record<string, unknown>)
      : {};
  const values: FormValues = {};
  for (const field of spec.options ?? []) {
    values[field.id] = optionValue(
      field,
      Object.hasOwn(given, field.id) ? given[field.id] : undefined,
    );
  }
  return values;
}

/**
 * Settings as they will be after a change from a caller: those named, over
 * those now. Refused whole if it names one the tweak doesn't have, or a
 * value that one can't take, so nothing is half changed.
 */
export function changeOptions(
  spec: TweakSpec,
  now: FormValues,
  change: FormValues,
): FormValues {
  const fields = spec.options ?? [];
  for (const id of Object.keys(change)) {
    if (!fields.some((field) => field.id === id)) {
      throw new Error('That tweak has no such setting.');
    }
  }
  const checked = checkForm(fields, { ...now, ...change });
  if (!checked) throw new Error('That setting can’t be that.');
  return checked;
}

/** What is kept of one tweak. */
export interface KeptTweak {
  on: boolean;
  options: Record<string, string | boolean>;
}

/** The file Tweaks keeps, as written. */
export interface TweakFile {
  v: 1;
  tweaks: Record<TweakId, KeptTweak>;
}

/**
 * What was kept, made safe to use: only well-formed entries, by their
 * names. A file of another version, or not a file of tweaks at all, gives
 * nothing, so every tweak is off.
 */
export function readTweakFile(raw: unknown): Map<TweakId, KeptTweak> {
  const kept = new Map<TweakId, KeptTweak>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return kept;
  const { v, tweaks } = raw as Record<string, unknown>;
  if (v !== 1 || !tweaks || typeof tweaks !== 'object') return kept;
  if (Array.isArray(tweaks)) return kept;
  for (const [id, entry] of Object.entries(tweaks)) {
    if (!isTweakId(id) || !entry || typeof entry !== 'object') continue;
    const { on, options } = entry as Record<string, unknown>;
    if (typeof on !== 'boolean') continue;
    kept.set(id, { on, options: readOptions(options) ?? {} });
  }
  return kept;
}

/** Settings as given, kept only where each is text or a switch. */
function readOptions(raw: unknown): Record<string, string | boolean> | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entries = Object.entries(raw);
  if (entries.length > MAX_OPTIONS) return null;
  const values: Record<string, string | boolean> = {};
  for (const [id, value] of entries) {
    if (id.length > MAX_ID) return null;
    if (typeof value === 'boolean') values[id] = value;
    else if (typeof value === 'string' && value.length <= MAX_OPTION_TEXT) {
      values[id] = value;
    } else return null;
  }
  return values;
}

/** The file for what is kept, in the tweaks' own order. */
export function tweakFile(kept: ReadonlyMap<TweakId, KeptTweak>): TweakFile {
  return {
    v: 1,
    tweaks: Object.fromEntries(
      [...kept].map(([id, { on, options }]) => [id, { on, options }]),
    ),
  };
}

/**
 * What `tweaks.set` was asked, from a caller and so untrusted: a tweak's
 * name, on or off, and settings that are each text or a switch. Anything
 * else, or anything more, is refused before a tweak is looked at.
 */
export function readTweakChange(raw: unknown): TweakChange {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid request');
  }
  const given = raw as Record<string, unknown>;
  if (
    Object.keys(given).some((key) => !['id', 'on', 'options'].includes(key))
  ) {
    throw new Error('Invalid request');
  }
  const { id, on, options } = given;
  if (!isTweakId(id)) throw new Error('Not a tweak');
  if (typeof on !== 'boolean') throw new Error('Say whether it is on');
  if (options === undefined) return { id, on };
  const values = readOptions(options);
  if (!values) throw new Error('Not a tweak’s settings');
  return { id, on, options: values };
}
