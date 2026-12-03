// What Add Password decides: how strong a new password looks, in words; a
// password made of four plain words, when asked for one; whether the form
// can be saved, and if not, why; and how the limits a person chose are
// written into a PDF.
//
// No Electron, Node, React or engine imports, so the page, the worker and
// the unit tests all load it.
import { type Limits, isPassword } from './jobs';
import { WORDS } from './words';

// Words the screen and the job say.

/** Said beside a new password: nothing can open the file without it. */
export const CANT_RECOVER =
  'Offlane can’t recover it: there is no way in without it.';
/** Said beside the limits a locked PDF can ask for. */
export const SOME_APPS_IGNORE = 'Some apps ignore these.';
/** The job's note once the saved file was opened again and checked. */
export const CHECKED = 'Checked: it asks for the password.';
/** Added to that note when the PDF already had limits that were kept. */
export const LIMITS_KEPT = 'The limits it already had were kept.';
/** Said when a run reaches main without a new password. */
export const NO_NEW_PASSWORD = 'Type a password for the PDF first.';

/** Passwords typed and not saved are let go of after this long without a
 *  key pressed in them. */
export const CLEAR_AFTER_MS = 5 * 60_000;

/** What a saved copy is called after its PDF when no name is given:
 *  "Lease-locked". */
export const LOCKED_SUFFIX = '-locked';

// How strong a password looks.

export type Strength = 'none' | 'weak' | 'fair' | 'strong';

/** Passwords tried first by anyone guessing: their own length doesn't
 *  help them. */
const COMMON = new Set([
  'password',
  'password1',
  'passw0rd',
  'qwerty',
  'qwertyuiop',
  'letmein',
  'welcome',
  'admin',
  'iloveyou',
  'monkey',
  'dragon',
  'football',
  'baseball',
  'sunshine',
  'princess',
  'abc123',
  'abcdef',
  'abcdefgh',
  'trustno1',
  'secret',
]);

/** The kinds of character a password has: letters, numbers, and the rest. */
function kindsOf(chars: readonly string[]) {
  let lower = false;
  let upper = false;
  let numbers = false;
  let symbols = false;
  let other = false;
  for (const char of chars) {
    if (/[a-z]/.test(char)) lower = true;
    else if (/[A-Z]/.test(char)) upper = true;
    else if (/[0-9]/.test(char)) numbers = true;
    else if (/[\x20-\x7e]/.test(char)) symbols = true;
    else other = true;
  }
  return { lower, upper, numbers, symbols, other };
}

/** Whether `chars` is one character over and over, or a plain run such as
 *  "12345678" or "abcdefg", either way round. */
function isRun(chars: readonly string[]): boolean {
  if (chars.length < 2) return true;
  const steps = new Set<number>();
  for (let i = 1; i < chars.length; i++) {
    steps.add(
      (chars[i].codePointAt(0) ?? 0) - (chars[i - 1].codePointAt(0) ?? 0),
    );
  }
  return steps.size === 1 && [...steps].every((step) => Math.abs(step) <= 1);
}

/** "letters, numbers and symbols", from the kinds there are. */
function varietyWords(kinds: ReturnType<typeof kindsOf>): string {
  const names = [
    kinds.lower || kinds.upper || kinds.other ? 'letters' : '',
    kinds.numbers ? 'numbers' : '',
    kinds.symbols ? 'symbols' : '',
  ].filter(Boolean);
  if (names.length === 1) return `only ${names[0]}`;
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * How strong `password` looks, and the words that say so: "Weak: 7
 * characters". Judged from its length and the kinds of character in it,
 * as a guess at how many tries finding it would take; one everybody tries
 * first, or a plain run, is weak whatever its length.
 */
export function strengthOf(password: string): {
  level: Strength;
  words: string;
} {
  const chars = [...password];
  const count = chars.length;
  if (count === 0) return { level: 'none', words: '' };
  const characters = `${count} character${count === 1 ? '' : 's'}`;
  if (COMMON.has(password.toLowerCase()) || isRun(chars)) {
    return { level: 'weak', words: 'Weak: easy to guess' };
  }
  const kinds = kindsOf(chars);
  const pool =
    (kinds.lower ? 26 : 0) +
    (kinds.upper ? 26 : 0) +
    (kinds.numbers ? 10 : 0) +
    (kinds.symbols ? 33 : 0) +
    (kinds.other ? 100 : 0);
  const bits = count * Math.log2(pool);
  if (count < 8 || bits < 40) {
    return {
      level: 'weak',
      words:
        count < 8
          ? `Weak: ${characters}`
          : `Weak: ${characters}, ${varietyWords(kinds)}`,
    };
  }
  if (bits < 72) {
    return {
      level: 'fair',
      words: `Fair: ${characters}, ${varietyWords(kinds)}`,
    };
  }
  return { level: 'strong', words: `Strong: ${characters}` };
}

// A password to suggest.

/**
 * Four words from the app's own list, joined by hyphens: "maple-river-
 * candle-stone". Easy to read out and type, and as hard to guess as a
 * much shorter jumble. `random(n)` gives a whole number from 0 to n - 1,
 * from a strong source.
 */
export function suggestPassword(random: (below: number) => number): string {
  const picked: string[] = [];
  while (picked.length < 4) {
    const word = WORDS[random(WORDS.length)];
    // The same word twice would read as a mistake.
    if (word && !picked.includes(word)) picked.push(word);
  }
  return picked.join('-');
}

/**
 * A whole number from 0 to `below` - 1 from `bytes`, a source of random
 * 32-bit numbers such as `crypto.getRandomValues`, with every number as
 * likely as every other: draws past the last whole multiple of `below`
 * are thrown away and drawn again.
 */
export function evenly(
  below: number,
  bytes: (into: Uint32Array<ArrayBuffer>) => ArrayLike<number>,
): number {
  if (!Number.isInteger(below) || below < 1 || below > 2 ** 32) {
    throw new RangeError('A range from 1 to 2^32 is needed.');
  }
  const limit = 2 ** 32 - (2 ** 32 % below);
  const into = new Uint32Array(1);
  for (;;) {
    const drawn = bytes(into)[0];
    if (drawn < limit) return drawn % below;
  }
}

// The form.

/**
 * Why the form can't be saved yet, or '' when it can: a password is typed,
 * typed again the same, and short enough for a PDF to hold.
 */
export function lockReason(password: string, repeat: string): string {
  if (password === '') return 'Type a password first.';
  if (!isPassword(password)) {
    return 'That password is too long for a PDF. Use fewer characters.';
  }
  if (repeat === '') return 'Type the password again to check it.';
  if (repeat !== password) return 'The two passwords don’t match.';
  return '';
}

/** What to say under the repeated password as it is typed: nothing until
 *  it can no longer become the same as the first. */
export function repeatWords(password: string, repeat: string): string {
  if (repeat === '' || password.startsWith(repeat)) return '';
  return 'These don’t match.';
}

// Limits.

/** Every limit off: anyone who opens it may print, copy and edit. */
export const NO_LIMITS: Limits = { print: true, copy: true, edit: true };

/** Whether `limits` holds anything back. */
export const limitsAny = (limits: Limits) =>
  !limits.print || !limits.copy || !limits.edit;

/**
 * The limits a saved copy has: those asked for, and any the PDF already
 * had for whoever opened it, so saving a copy never lets someone do more
 * than its owner allowed. Opened with its owner's password, it had none.
 */
export function keptLimits(asked: Limits, had: Limits): Limits {
  return {
    print: asked.print && had.print,
    copy: asked.copy && had.copy,
    edit: asked.edit && had.edit,
  };
}

/** Bits of a PDF's permissions, by their place counted from 1, as the
 *  format numbers them. */
const bit = (place: number) => 2 ** (place - 1);

/**
 * The permissions a PDF keeps for `limits`, as the signed 32-bit number
 * the format writes. Printing is bits 3 and 12 (any, and at full quality);
 * copying is bit 5; editing is bits 4, 6, 9 and 11 (the pages, notes,
 * forms, and putting pages together). Bit 10, reading the text out for
 * screen readers, is always allowed, and the bits the format keeps for
 * itself are set as it asks: 7, 8, and 13 to 32.
 */
export function permissionBits(limits: Limits): number {
  let bits = bit(7) + bit(8) + bit(10);
  if (limits.print) bits += bit(3) + bit(12);
  if (limits.copy) bits += bit(5);
  if (limits.edit) bits += bit(4) + bit(6) + bit(9) + bit(11);
  // Bits 13 to 32 all set: as a signed 32-bit number, -4096 and up.
  return bits | -4096;
}
