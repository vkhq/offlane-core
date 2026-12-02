// What Remove Password decides: what its card says and asks for, which of
// the files given it works on, what its main button is called and why it
// can't be pressed yet, and the words the job and the screen say.
//
// One password is typed for all the files. It unlocks those that need one
// to open, and is tried as the owner password of those that only limit
// what can be done with them. Limits go only with the owner password, or
// once the person has said the PDF is theirs to change.
//
// No Electron, Node, React or engine imports, so the page, the worker and
// the unit tests all load it.
import type { Limits } from './jobs';
import { isPassword } from './jobs';

// Words the job says.

/** What a copy is called after its PDF when no name is given:
 *  "Lease-unlocked". */
export const UNLOCKED_SUFFIX = '-unlocked';
/** The job's note once the copy was opened again and needed no password. */
export const CHECKED_OPENS = 'Checked: it opens without a password.';
/** The job's note once a copy that only had limits was checked. */
export const CHECKED_NO_LIMITS = 'Checked: it has no limits.';
/** Added when the password went but the limits stayed. */
export const LIMITS_STAYED =
  'Its limits were kept, as only the owner password lifts them.';
/** Said of a PDF with nothing to remove. */
export const NOTHING_TO_REMOVE =
  'This PDF has no password or limits to remove.';
/** Said when limits would go without the owner password or a yes. */
export const NEEDS_OWNER =
  'Only the owner password lifts these limits. Type it, or tick that the PDF is yours to change.';
/** Said when the password given for limits isn't the owner's. */
export const NOT_OWNER =
  'That isn’t the owner password, so the limits stay. Type the owner password, or tick that the PDF is yours to change.';

/** "Lease.pdf", "Lease.pdf and Notes.pdf", "A, B and C", or for many,
 *  "A, B and 3 others". */
export function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  if (names.length <= 3) {
    return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  }
  return `${names.slice(0, 2).join(', ')} and ${names.length - 2} others`;
}

/** Said of the locked files the password typed didn't open. */
export const notOpened = (names: readonly string[]) =>
  `That password didn’t open ${listNames(names)}.`;

/** Said after a run of several files of those that weren't unlocked, with
 *  why the first of them wasn't. */
export function notDone(failed: readonly { name: string; words: string }[]) {
  if (failed.length === 0) return '';
  const names = listNames(failed.map((each) => each.name));
  const was = failed.length === 1 ? 'wasn’t' : 'weren’t';
  return `${names} ${was} unlocked. ${failed[0].words}`.trim();
}

/**
 * What a PDF anyone can open says of its limits, from what it limits (true
 * where it is limited): "Anyone can open this. It only asks apps not to
 * print or copy."
 */
export function anyoneCanOpen(limited: Limits, several = false): string {
  const verbs = [
    limited.print ? 'print' : '',
    limited.copy ? 'copy' : '',
    limited.edit ? 'change' : '',
  ].filter(Boolean);
  const opens = several ? 'Anyone can open these.' : 'Anyone can open this.';
  if (verbs.length === 0) return opens;
  const list =
    verbs.length === 1
      ? verbs[0]
      : `${verbs.slice(0, -1).join(', ')} or ${verbs[verbs.length - 1]}`;
  return `${opens} ${several ? 'They only ask' : 'It only asks'} apps not to ${list}.`;
}

// The screen.

/** One of the files given, as the screen knows it. */
export interface UnlockDoc {
  key: string;
  name: string;
  state: 'opening' | 'locked' | 'ready' | 'failed';
  /** For an open one: how it is protected. */
  encrypted?: 'no' | 'limits' | 'password';
  /** For an open one: what it limits for whoever opened it, true where
   *  limited, as PdfInfo says. */
  limited?: Limits;
}

export interface UnlockView {
  /** The card's title, and the button's for one file. */
  title: 'Remove Password' | 'Remove Limits';
  /** The main button, with its count for several. */
  button: string;
  /** Why it can't be pressed yet, or ''. */
  reason: string;
  /** The field's label, or '' when nothing need be typed. */
  field: '' | 'Password' | 'Owner Password';
  /** The line under the title. */
  words: string;
  /** Files to unlock with what was typed before the run, by key. */
  unlock: string[];
  /** Files the run works on, by key, in order. */
  run: string[];
  /** What was typed goes with the run as an owner password, for files
   *  that limit what can be done. */
  owner: boolean;
  /** Ask whether the files are the person's to change. */
  asksMine: boolean;
}

const limitsAnything = (limited: Limits | undefined) =>
  Boolean(limited && (limited.print || limited.copy || limited.edit));

/** Whether an open file has something to remove. */
const protectedDoc = (doc: UnlockDoc) =>
  doc.state === 'ready' &&
  doc.encrypted !== undefined &&
  doc.encrypted !== 'no';

/** Whether an open file limits what anyone who opened it can do. */
const limitsDoc = (doc: UnlockDoc) =>
  protectedDoc(doc) && limitsAnything(doc.limited);

/** A file's state in the card's list, in a few words. */
export function docStatus(doc: UnlockDoc): string {
  switch (doc.state) {
    case 'opening':
      return 'Opening…';
    case 'locked':
      return 'Needs a password';
    case 'failed':
      return 'Can’t be opened';
    case 'ready':
      if (doc.encrypted === 'password') {
        return limitsDoc(doc) ? 'Unlocked, with limits' : 'Unlocked';
      }
      return doc.encrypted === 'limits' ? 'Limits only' : 'No password';
  }
}

/**
 * What Remove Password's card and button are, for the files given, what is
 * typed in its field, and whether the person said the files are theirs to
 * change (`mine`).
 */
export function unlockView(
  docs: readonly UnlockDoc[],
  typed: string,
  mine: boolean,
): UnlockView {
  const locked = docs.filter((doc) => doc.state === 'locked');
  const open = docs.filter(protectedDoc);
  const onlyLimits = open.filter((doc) => doc.encrypted === 'limits');
  const title =
    locked.length === 0 && open.length > 0 && open.length === onlyLimits.length
      ? 'Remove Limits'
      : 'Remove Password';
  const asksMine = open.some(limitsDoc);
  // A file that only has limits, with no owner password typed and no yes,
  // would be left as it is: it isn't run on.
  const waits = (doc: UnlockDoc) =>
    doc.encrypted === 'limits' && limitsDoc(doc) && typed === '' && !mine;
  const run = docs
    .filter(
      (doc) => doc.state === 'locked' || (protectedDoc(doc) && !waits(doc)),
    )
    .map((doc) => doc.key);
  const field =
    locked.length > 0
      ? 'Password'
      : onlyLimits.some(limitsDoc)
        ? 'Owner Password'
        : '';

  let reason = '';
  const settled = docs.every((doc) => doc.state === 'ready');
  if (settled && locked.length === 0 && open.length === 0) {
    reason =
      docs.length === 1
        ? `${docs[0].name} has no password or limits to remove.`
        : 'These PDFs have no password or limits to remove.';
  } else if (typed !== '' && !isPassword(typed)) {
    reason = 'That password is too long for a PDF.';
  } else if (locked.length > 0 && typed === '') {
    reason = 'Type the password first.';
  } else if (settled && run.length === 0) {
    reason =
      onlyLimits.length === 1
        ? 'Type the owner password, or tick that the PDF is yours to change.'
        : 'Type the owner password, or tick that the PDFs are yours to change.';
  }

  const count = run.length;
  const button =
    count <= 1
      ? title
      : title === 'Remove Limits'
        ? `Remove Limits from ${count} PDFs`
        : `Remove Passwords from ${count} PDFs`;

  let words = '';
  if (docs.length === 1) {
    const [doc] = docs;
    if (doc.state === 'locked') {
      words = `${doc.name} needs a password to open. The copy won’t.`;
    } else if (doc.state === 'ready' && doc.encrypted === 'password') {
      words = `${doc.name} is unlocked. The copy will open without a password.`;
    } else if (doc.state === 'ready' && doc.encrypted === 'limits') {
      words = anyoneCanOpen(doc.limited ?? NO_LIMITED);
    } else if (doc.state === 'ready') {
      words = `${doc.name} has no password or limits.`;
    }
  } else if (locked.length > 0) {
    words = 'Type the password once: it’s tried on each locked PDF.';
  } else if (title === 'Remove Limits') {
    words = anyoneCanOpen(mergedLimits(onlyLimits), true);
  }

  return {
    title,
    button,
    reason,
    field,
    words,
    unlock: locked.map((doc) => doc.key),
    run,
    owner: typed !== '' && open.some(limitsDoc),
    asksMine,
  };
}

/** Nothing limited. */
const NO_LIMITED: Limits = { print: false, copy: false, edit: false };

/** What any of `docs` limits. */
function mergedLimits(docs: readonly UnlockDoc[]): Limits {
  return {
    print: docs.some((doc) => doc.limited?.print),
    copy: docs.some((doc) => doc.limited?.copy),
    edit: docs.some((doc) => doc.limited?.edit),
  };
}

/** Said when the files a press was for went before it could run. */
export const NOT_OPEN_NOW = 'A PDF isn’t open any more. Open it again.';

/** What a press does next, once the files it unlocked have settled. */
export type AfterUnlock =
  /** Some are still being opened or tried: wait. */
  | { do: 'wait' }
  /** None of them is open now. */
  | { do: 'stop'; words: string }
  /** Signed files not yet warned of: say so, once, and run nothing. */
  | { do: 'warn'; keys: string[] }
  /** Run on these, in order. */
  | { do: 'run'; keys: string[] };

/** A file as the Desk holds it, as far as a press needs to know. */
export interface PressDoc {
  key: string;
  state: 'opening' | 'locked' | 'ready' | 'failed';
  /** A password is being tried on it. */
  trying?: boolean;
  /** It holds a certificate signature. */
  signed?: boolean;
}

/**
 * What a press for the files `keys` does now, with the files as they
 * stand (`docs`) and those whose signature was already warned of. Files
 * closed, failed or still locked meanwhile are left out.
 */
export function afterUnlock(
  keys: readonly string[],
  docs: readonly PressDoc[],
  warned: ReadonlySet<string>,
): AfterUnlock {
  const found = keys.map((key) => docs.find((doc) => doc.key === key));
  if (
    found.some(
      (doc) =>
        doc?.state === 'opening' || (doc?.state === 'locked' && doc.trying),
    )
  ) {
    return { do: 'wait' };
  }
  const ready = found.filter(
    (doc): doc is PressDoc => doc !== undefined && doc.state === 'ready',
  );
  if (ready.length === 0) return { do: 'stop', words: NOT_OPEN_NOW };
  const unwarned = ready.filter((doc) => doc.signed && !warned.has(doc.key));
  if (unwarned.length > 0) {
    return { do: 'warn', keys: unwarned.map((doc) => doc.key) };
  }
  return { do: 'run', keys: ready.map((doc) => doc.key) };
}
