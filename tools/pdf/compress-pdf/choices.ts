// What Compress PDF makes of the choices on its page: the preset each
// title stands for, the size a person typed to aim under, and how a
// preset's likely size is said. Pure, so the page, the handler and the
// tests all load it.
import {
  ALREADY_SMALL,
  COMPRESS_PRESETS,
  DEFAULT_PRESET,
  MAX_TARGET,
  MIN_TARGET,
  type PresetName,
  savingOf,
  sizeWords,
} from '../../../shared/pdf/compress';

/** Each preset offered, smallest file first, as the page lists them. */
export const PRESET_CHOICES: readonly {
  name: PresetName;
  title: string;
  dpi: number;
}[] = [
  { name: 'smaller', title: 'Smaller', dpi: COMPRESS_PRESETS.smaller.dpi },
  { name: 'balanced', title: 'Balanced', dpi: COMPRESS_PRESETS.balanced.dpi },
  { name: 'best', title: 'Best Quality', dpi: COMPRESS_PRESETS.best.dpi },
];

/** The titles, as the option lists them. */
export const PRESET_TITLES = PRESET_CHOICES.map((choice) => choice.title);

/** The title of the preset picked until another is. */
export const DEFAULT_TITLE =
  PRESET_CHOICES.find((choice) => choice.name === DEFAULT_PRESET)?.title ??
  'Balanced';

/** The preset a title stands for; null for one not offered. */
export const presetOf = (title: unknown): PresetName | null =>
  PRESET_CHOICES.find((choice) => choice.title === title)?.name ?? null;

/** The title of a preset. */
export const titleOf = (name: PresetName) =>
  PRESET_CHOICES.find((choice) => choice.name === name)?.title ?? name;

/** Said of a size that can't be read. */
export const TARGET_UNREADABLE = 'Type a size such as “5 MB” or “800 KB”.';
/** Said of a size too small or too big to aim at. */
export const TARGET_OUT_OF_RANGE = `Type a size from ${sizeWords(MIN_TARGET)} to ${sizeWords(MAX_TARGET)}.`;

const UNITS: Record<string, number> = {
  b: 1,
  byte: 1,
  bytes: 1,
  k: 1024,
  kb: 1024,
  m: 1024 ** 2,
  mb: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1024 ** 3,
};

/**
 * The size a person typed to aim under, in bytes: "5 MB", "800kb", "1,5 MB"
 * (a comma is read as a point), or a bare number, read as MB. Empty text
 * aims at no size. Words for the person when it can't be read or is out of
 * range.
 */
export function parseTarget(
  text: unknown,
): { ok: true; bytes: number | null } | { ok: false; message: string } {
  const typed = String(text ?? '')
    .trim()
    .toLowerCase();
  if (typed === '') return { ok: true, bytes: null };
  if (typed.length > 40) return { ok: false, message: TARGET_UNREADABLE };
  const found = /^(\d+(?:[.,]\d+)?|[.,]\d+)\s*([a-z]*)$/.exec(typed);
  if (!found) return { ok: false, message: TARGET_UNREADABLE };
  const unit = found[2] === '' ? 'mb' : found[2];
  if (!Object.hasOwn(UNITS, unit)) {
    return { ok: false, message: TARGET_UNREADABLE };
  }
  const bytes = Math.floor(Number(found[1].replace(',', '.')) * UNITS[unit]);
  if (!Number.isFinite(bytes) || bytes < MIN_TARGET || bytes > MAX_TARGET) {
    return { ok: false, message: TARGET_OUT_OF_RANGE };
  }
  return { ok: true, bytes };
}

/** How a likely size is said beside its preset: "About 1.2 MB · 64%
 *  smaller", or that it can't get smaller. */
export function savingLine(original: number, likely: number): string {
  if (savingOf(original, likely) === 'as-small') return ALREADY_SMALL;
  const saved = Math.round((1 - likely / original) * 100);
  return `About ${sizeWords(likely)} · ${Math.min(99, Math.max(1, saved))}% smaller`;
}

/** Whether no preset can make the file smaller enough to keep. */
export const nothingToSave = (
  original: number,
  sizes: Readonly<Record<PresetName, number>>,
) =>
  PRESET_CHOICES.every(
    ({ name }) => savingOf(original, sizes[name]) === 'as-small',
  );

/** What is added to the PDF's name for the file made: "Lease-compressed". */
export const SUFFIX = '-compressed';

/**
 * What aiming under `target` bytes likely comes to, from each preset's
 * likely size: the best looking preset that gets under it, as presets are
 * tried in that order; or, if none does, that it likely can't. The
 * smallest try with less quality isn't estimated, so "can't" may still be
 * done.
 */
export function targetGuess(
  sizes: Readonly<Record<PresetName, number>>,
  target: number,
): { preset: PresetName; bytes: number } | null {
  for (const name of ['best', 'balanced', 'smaller'] as const) {
    if (sizes[name] <= target) return { preset: name, bytes: sizes[name] };
  }
  return null;
}

/** How aiming under a size is said, given the guess for it. */
export function targetLine(
  guess: { preset: PresetName; bytes: number } | null,
  target: number,
): string {
  return guess
    ? `Likely ${titleOf(guess.preset)}, about ${sizeWords(guess.bytes)}.`
    : `It may not get under ${sizeWords(target)}. The smallest it can make is kept.`;
}

/** Each preset's likely size for several files, added up. */
export function addSizes(
  all: readonly Readonly<Record<PresetName, number>>[],
): Record<PresetName, number> {
  const sum = { smaller: 0, balanced: 0, best: 0 };
  for (const sizes of all) {
    for (const { name } of PRESET_CHOICES) sum[name] += sizes[name];
  }
  return sum;
}
