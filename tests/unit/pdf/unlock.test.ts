// Remove Password: what its card says and asks for, what a press does once
// files are unlocked, and the job itself, run for real in the engine on
// made-up PDFs: the copy opens without a password, loses its limits only
// with the owner password or the person's yes, keeps every page and word,
// and nothing is ever guessed.
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { CANCELLED } from '../../../src/pdf/messages';
import { runJob } from '../../../src/pdf/worker/dispatch';
import { openPdf } from '../../../src/pdf/worker/engine';
import { lockOptions } from '../../../src/pdf/worker/lock';
import { GONE, LOCKED } from '../../../src/pdf/worker/source';
import {
  runUnlock,
  unlockOptions,
  verifyUnlocked,
} from '../../../src/pdf/worker/unlock';
import { NOT_SAVED } from '../../../src/pdf/worker/write';
import { mainReason, openingDoc } from '../../../shared/pdf/desk';
import {
  type JobSecrets,
  type Limits,
  checkJob,
} from '../../../shared/pdf/jobs';
import {
  CHECKED_NO_LIMITS,
  CHECKED_OPENS,
  LIMITS_STAYED,
  NEEDS_OWNER,
  NOTHING_TO_REMOVE,
  NOT_OPEN_NOW,
  NOT_OWNER,
  type UnlockDoc,
  afterUnlock,
  anyoneCanOpen,
  docStatus,
  listNames,
  notDone,
  notOpened,
  unlockView,
} from '../../../shared/pdf/unlock';
import * as made from './documents';

// Words.

describe('the words Remove Password says', () => {
  test('names files plainly, however many', () => {
    assert.equal(listNames([]), '');
    assert.equal(listNames(['A.pdf']), 'A.pdf');
    assert.equal(listNames(['A.pdf', 'B.pdf']), 'A.pdf and B.pdf');
    assert.equal(listNames(['A', 'B', 'C']), 'A, B and C');
    assert.equal(listNames(['A', 'B', 'C', 'D', 'E']), 'A, B and 3 others');
  });

  test('says which files the password didn’t open, and why others weren’t done', () => {
    assert.equal(notOpened(['Two.pdf']), 'That password didn’t open Two.pdf.');
    assert.equal(notDone([]), '');
    assert.equal(
      notDone([{ name: 'Two.pdf', words: NOT_OWNER }]),
      `Two.pdf wasn’t unlocked. ${NOT_OWNER}`,
    );
    assert.match(
      notDone([
        { name: 'A.pdf', words: 'First.' },
        { name: 'B.pdf', words: 'Second.' },
      ]),
      /^A\.pdf and B\.pdf weren’t unlocked\. First\.$/,
    );
  });

  test('says what a PDF anyone can open only asks of apps', () => {
    assert.equal(
      anyoneCanOpen({ print: true, copy: true, edit: false }),
      'Anyone can open this. It only asks apps not to print or copy.',
    );
    assert.equal(
      anyoneCanOpen({ print: true, copy: true, edit: true }),
      'Anyone can open this. It only asks apps not to print, copy or change.',
    );
    assert.equal(
      anyoneCanOpen({ print: false, copy: false, edit: true }, true),
      'Anyone can open these. They only ask apps not to change.',
    );
    assert.equal(
      anyoneCanOpen({ print: false, copy: false, edit: false }),
      'Anyone can open this.',
    );
  });
});

// The card.

const ALL: Limits = { print: true, copy: true, edit: true };
const NONE: Limits = { print: false, copy: false, edit: false };

const locked = (key: string, name = `${key}.pdf`): UnlockDoc => ({
  key,
  name,
  state: 'locked',
});
const open = (
  key: string,
  encrypted: 'no' | 'limits' | 'password',
  limited: Limits = encrypted === 'limits' ? ALL : NONE,
): UnlockDoc => ({
  key,
  name: `${key}.pdf`,
  state: 'ready',
  encrypted,
  limited,
});

describe('what the card and button are', () => {
  test('one locked PDF: one field, and nothing to press until it is typed', () => {
    const view = unlockView([locked('lease', 'Lease.pdf')], '', false);
    assert.equal(view.title, 'Remove Password');
    assert.equal(view.button, 'Remove Password');
    assert.equal(view.field, 'Password');
    assert.equal(view.reason, 'Type the password first.');
    assert.equal(
      view.words,
      'Lease.pdf needs a password to open. The copy won’t.',
    );
    assert.equal(view.asksMine, false);
    const typed = unlockView([locked('lease')], 'pw', false);
    assert.equal(typed.reason, '');
    assert.deepEqual(typed.unlock, ['lease']);
    assert.deepEqual(typed.run, ['lease']);
    assert.equal(typed.owner, false);
  });

  test('a password too long for a PDF is turned away before it is tried', () => {
    const view = unlockView([locked('a')], 'x'.repeat(128), false);
    assert.match(view.reason, /too long/);
  });

  test('one that only has limits: the owner password, or a yes', () => {
    const none = unlockView([open('a', 'limits')], '', false);
    assert.equal(none.title, 'Remove Limits');
    assert.equal(none.button, 'Remove Limits');
    assert.equal(none.field, 'Owner Password');
    assert.equal(none.asksMine, true);
    assert.deepEqual(none.run, []);
    assert.equal(
      none.reason,
      'Type the owner password, or tick that the PDF is yours to change.',
    );
    assert.equal(
      none.words,
      'Anyone can open this. It only asks apps not to print, copy or change.',
    );
    const owner = unlockView([open('a', 'limits')], 'own', false);
    assert.equal(owner.reason, '');
    assert.deepEqual(owner.run, ['a']);
    assert.equal(owner.owner, true);
    const yes = unlockView([open('a', 'limits')], '', true);
    assert.equal(yes.reason, '');
    assert.deepEqual(yes.run, ['a']);
    assert.equal(yes.owner, false);
  });

  test('one with nothing to remove can’t be pressed', () => {
    const view = unlockView([open('a', 'no')], '', false);
    assert.equal(view.field, '');
    assert.deepEqual(view.run, []);
    assert.equal(view.reason, 'a.pdf has no password or limits to remove.');
    assert.equal(view.words, 'a.pdf has no password or limits.');
    assert.equal(
      unlockView([open('a', 'no'), open('b', 'no')], '', false).reason,
      'These PDFs have no password or limits to remove.',
    );
  });

  test('one already unlocked needs nothing typed, unless it limits things', () => {
    const plain = unlockView([open('a', 'password')], '', false);
    assert.equal(plain.field, '');
    assert.equal(plain.reason, '');
    assert.deepEqual(plain.run, ['a']);
    assert.equal(plain.asksMine, false);
    assert.equal(
      plain.words,
      'a.pdf is unlocked. The copy will open without a password.',
    );
    // Its limits stay unless the person says it is theirs: still runnable.
    const limits = unlockView([open('a', 'password', ALL)], '', false);
    assert.equal(limits.asksMine, true);
    assert.deepEqual(limits.run, ['a']);
  });

  test('several: one password for all, the button counts, and those with nothing are left out', () => {
    const docs = [
      locked('a'),
      locked('b'),
      open('c', 'no'),
      open('d', 'limits'),
    ];
    const view = unlockView(docs, 'pw', false);
    assert.equal(view.title, 'Remove Password');
    assert.equal(view.field, 'Password');
    assert.deepEqual(view.unlock, ['a', 'b']);
    assert.deepEqual(view.run, ['a', 'b', 'd']);
    assert.equal(view.button, 'Remove Passwords from 3 PDFs');
    assert.equal(view.owner, true);
    assert.equal(
      view.words,
      'Type the password once: it’s tried on each locked PDF.',
    );
    const limits = unlockView(
      [open('a', 'limits'), open('b', 'limits')],
      '',
      true,
    );
    assert.equal(limits.button, 'Remove Limits from 2 PDFs');
    assert.match(limits.words, /^Anyone can open these\./);
  });

  test('waits for files still opening without blaming them', () => {
    const view = unlockView(
      [{ key: 'a', name: 'a.pdf', state: 'opening' }],
      '',
      false,
    );
    assert.equal(view.reason, '');
    assert.deepEqual(view.run, []);
  });

  test('says how each file stands in the list', () => {
    assert.equal(docStatus(locked('a')), 'Needs a password');
    assert.equal(docStatus(open('a', 'limits')), 'Limits only');
    assert.equal(docStatus(open('a', 'password')), 'Unlocked');
    assert.equal(
      docStatus(open('a', 'password', ALL)),
      'Unlocked, with limits',
    );
    assert.equal(docStatus(open('a', 'no')), 'No password');
    assert.equal(
      docStatus({ key: 'a', name: 'a', state: 'opening' }),
      'Opening…',
    );
    assert.equal(
      docStatus({ key: 'a', name: 'a', state: 'failed' }),
      'Can’t be opened',
    );
  });

  test('the main button is held back by a locked file only where the tool doesn’t take it', () => {
    const doc = {
      key: 'a',
      name: 'Lease.pdf',
      state: 'locked' as const,
      id: 'a'.repeat(16),
      wrong: false,
      trying: false,
    };
    assert.equal(mainReason({ docs: [doc] }), 'Unlock Lease.pdf first.');
    assert.equal(mainReason({ docs: [doc], takesLocked: true }), '');
    assert.equal(
      mainReason({
        docs: [doc],
        takesLocked: true,
        toolReason: 'Type the password first.',
      }),
      'Type the password first.',
    );
    // Others still hold it back.
    assert.match(
      mainReason({ docs: [openingDoc('b', 'B.pdf')], takesLocked: true }),
      /still opening/,
    );
  });
});

describe('what a press does once files are unlocked', () => {
  test('waits while any is still being opened or tried', () => {
    assert.deepEqual(
      afterUnlock(
        ['a', 'b'],
        [
          { key: 'a', state: 'ready' },
          { key: 'b', state: 'locked', trying: true },
        ],
        new Set(),
      ),
      { do: 'wait' },
    );
    assert.deepEqual(
      afterUnlock(['a'], [{ key: 'a', state: 'opening' }], new Set()),
      { do: 'wait' },
    );
  });

  test('runs on those open, in order, leaving out any closed or still locked', () => {
    assert.deepEqual(
      afterUnlock(
        ['a', 'b', 'c', 'd'],
        [
          { key: 'd', state: 'ready' },
          { key: 'b', state: 'locked' },
          { key: 'a', state: 'ready' },
        ],
        new Set(),
      ),
      { do: 'run', keys: ['a', 'd'] },
    );
  });

  test('stops when none is open any more', () => {
    assert.deepEqual(
      afterUnlock(['a'], [{ key: 'a', state: 'failed' }], new Set()),
      { do: 'stop', words: NOT_OPEN_NOW },
    );
    assert.deepEqual(afterUnlock(['a'], [], new Set()), {
      do: 'stop',
      words: NOT_OPEN_NOW,
    });
  });

  test('warns once of a signed file before saving it', () => {
    const docs = [
      { key: 'a', state: 'ready' as const, signed: true },
      { key: 'b', state: 'ready' as const },
    ];
    assert.deepEqual(afterUnlock(['a', 'b'], docs, new Set()), {
      do: 'warn',
      keys: ['a'],
    });
    assert.deepEqual(afterUnlock(['a', 'b'], docs, new Set(['a'])), {
      do: 'run',
      keys: ['a', 'b'],
    });
  });
});

// The job, in the engine.

let root = '';
let count = 0;

before(async () => {
  // The temporary folder is reached through a link on a Mac.
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'pdf-unlock-')));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A new input file holding `bytes`, and an empty folder for a job. */
async function place(bytes: Uint8Array) {
  count += 1;
  const input = path.join(root, `in-${count}.pdf`);
  const dir = path.join(root, `job-${count}`);
  await writeFile(input, bytes);
  await mkdir(dir);
  return { input, dir };
}

function unlock(
  input: string,
  dir: string,
  secrets: JobSecrets,
  {
    mine,
    signal = new AbortController().signal,
    progress = () => {},
  }: {
    mine?: boolean;
    signal?: AbortSignal;
    progress?: (percent: number) => void;
  } = {},
) {
  return runUnlock(
    { kind: 'unlock', input, ...(mine !== undefined && { mine }) },
    { dir, secrets, signal, progress },
  );
}

/** Two pages that need `user` to open, with `owner` lifting `limits`. */
async function lockedWith(user: string, owner: string, limits: Limits) {
  const document = await openPdf(await made.text(2));
  try {
    const pdf = document.asPDF();
    assert.ok(pdf);
    return pdf
      .saveToBuffer(lockOptions(user, owner, limits))
      .asUint8Array()
      .slice();
  } finally {
    document.destroy();
  }
}

/** What a saved file is, opened with no password. */
async function opened(file: string) {
  const document = await openPdf(await readFile(file));
  try {
    const pages: string[] = [];
    if (!document.needsPassword()) {
      for (let i = 0; i < document.countPages(); i++) {
        const page = document.loadPage(i);
        pages.push(page.toStructuredText('').asText().trim());
        page.destroy();
      }
    }
    return {
      asks: document.needsPassword(),
      encryption: document.getMetaData('encryption') ?? '',
      pages,
      limits: {
        print: document.hasPermission('print'),
        copy: document.hasPermission('copy'),
        edit: document.hasPermission('edit'),
      },
    };
  } finally {
    document.destroy();
  }
}

/** The words on each page of `bytes`, opened with `password`. */
async function wordsOf(bytes: Uint8Array, password = '') {
  const document = await openPdf(bytes);
  try {
    document.authenticatePassword(password);
    const pages: string[] = [];
    for (let i = 0; i < document.countPages(); i++) {
      const page = document.loadPage(i);
      pages.push(page.toStructuredText('').asText().trim());
      page.destroy();
    }
    return pages;
  } finally {
    document.destroy();
  }
}

describe('the unlock job', () => {
  test('saves a copy that opens without a password, every word kept', async () => {
    const bytes = await made.locked('maple-river');
    const { input, dir } = await place(bytes);
    const seen: number[] = [];
    const result = await unlock(
      input,
      dir,
      { open: ['maple-river'] },
      { progress: (percent) => seen.push(percent) },
    );
    assert.equal(result.note, CHECKED_OPENS);
    assert.deepEqual(await readdir(dir), ['unlocked.pdf']);
    const got = await opened(result.files[0]);
    assert.equal(got.asks, false);
    assert.equal(got.encryption, 'None');
    assert.deepEqual(got.limits, ALL);
    assert.deepEqual(got.pages, await wordsOf(bytes, 'maple-river'));
    assert.equal(got.pages.length, 2);
    assert.deepEqual(seen, [20, 60, 100]);
    // The person's file is as it was.
    assert.deepEqual(await readFile(input), Buffer.from(bytes));
  });

  test('takes a password with commas, quotes and accents as it is', async () => {
    const password = 'zoë, "quoted", owner-password=x';
    const { input, dir } = await place(await made.locked(password));
    const result = await unlock(input, dir, { open: [password] });
    assert.equal((await opened(result.files[0])).asks, false);
  });

  test('tries only the password given: a wrong one, or none, leaves nothing', async () => {
    const { input, dir } = await place(await made.locked('right'));
    await assert.rejects(
      unlock(input, dir, { open: ['wrong'] }),
      new RegExp(LOCKED),
    );
    await assert.rejects(unlock(input, dir, {}), new RegExp(LOCKED));
    assert.deepEqual(await readdir(dir), []);
  });

  test('with the owner password, a PDF that only had limits has none', async () => {
    const { input, dir } = await place(await made.limited('the owner'));
    const result = await unlock(input, dir, { open: ['the owner'] });
    assert.equal(result.note, CHECKED_NO_LIMITS);
    const got = await opened(result.files[0]);
    assert.equal(got.encryption, 'None');
    assert.deepEqual(got.limits, ALL);
  });

  test('with the person’s yes, limits go without the owner password', async () => {
    const { input, dir } = await place(await made.limited('the owner'));
    const result = await unlock(input, dir, {}, { mine: true });
    assert.equal(result.note, CHECKED_NO_LIMITS);
    assert.deepEqual((await opened(result.files[0])).limits, ALL);
  });

  test('limits stay without either, and nothing is made', async () => {
    const { input, dir } = await place(await made.limited('the owner'));
    await assert.rejects(unlock(input, dir, {}), {
      message: NEEDS_OWNER,
    });
    await assert.rejects(unlock(input, dir, { open: ['not it'] }), {
      message: NOT_OWNER,
    });
    await assert.rejects(unlock(input, dir, {}, { mine: false }), {
      message: NEEDS_OWNER,
    });
    assert.deepEqual(await readdir(dir), []);
  });

  test('opened with its own password, the copy needs none but keeps its limits', async () => {
    const limits: Limits = { print: false, copy: false, edit: true };
    const bytes = await lockedWith('user pw', 'owner pw', limits);
    const { input, dir } = await place(bytes);
    const result = await unlock(input, dir, { open: ['user pw'] });
    assert.equal(result.note, `${CHECKED_OPENS} ${LIMITS_STAYED}`);
    const got = await opened(result.files[0]);
    assert.equal(got.asks, false);
    assert.deepEqual(got.limits, limits);
    assert.deepEqual(got.pages, await wordsOf(bytes, 'user pw'));
    // The owner password still isn't the copy's: nobody holds it.
    const copy = await openPdf(await readFile(result.files[0]));
    try {
      assert.equal(copy.authenticatePassword('owner pw') & 4, 0);
    } finally {
      copy.destroy();
    }
  });

  test('opened with the owner password, or with a yes, the limits go too', async () => {
    const limits: Limits = { print: false, copy: true, edit: false };
    const bytes = await lockedWith('user pw', 'owner pw', limits);
    const one = await place(bytes);
    const owner = await unlock(one.input, one.dir, { open: ['owner pw'] });
    assert.equal(owner.note, CHECKED_OPENS);
    assert.deepEqual((await opened(owner.files[0])).limits, ALL);
    const two = await place(bytes);
    const yes = await unlock(
      two.input,
      two.dir,
      { open: ['user pw'] },
      { mine: true },
    );
    assert.equal((await opened(yes.files[0])).encryption, 'None');
  });

  test('a PDF with no password says so and makes nothing', async () => {
    const { input, dir } = await place(await made.text(1));
    await assert.rejects(unlock(input, dir, { open: ['pw'] }), {
      message: NOTHING_TO_REMOVE,
    });
    assert.deepEqual(await readdir(dir), []);
  });

  test('a file that isn’t there, or a stop, leaves nothing', async () => {
    const { dir } = await place(await made.text(1));
    await assert.rejects(
      unlock(path.join(root, 'nowhere.pdf'), dir, {}),
      new RegExp(GONE),
    );
    const stop = new AbortController();
    stop.abort();
    const { input } = await place(await made.locked('pw'));
    await assert.rejects(
      unlock(input, dir, { open: ['pw'] }, { signal: stop.signal }),
      new RegExp(CANCELLED),
    );
    assert.deepEqual(await readdir(dir), []);
  });

  test('is what the worker runs for an unlock job, once checked', async () => {
    const { input, dir } = await place(await made.limited('own'));
    const job = checkJob({ kind: 'unlock', input, mine: true });
    assert.deepEqual(job, { kind: 'unlock', input, mine: true });
    const result = await runJob(job!, {
      dir,
      secrets: {},
      signal: new AbortController().signal,
      progress: () => {},
    });
    assert.equal(result.files.length, 1);
  });

  test('a job’s yes must be a yes or a no', () => {
    assert.equal(
      checkJob({ kind: 'unlock', input: '/a.pdf', mine: 'yes' }),
      null,
    );
    assert.equal(checkJob({ kind: 'unlock', input: '/a.pdf', mine: 1 }), null);
    assert.deepEqual(checkJob({ kind: 'unlock', input: '/a.pdf' }), {
      kind: 'unlock',
      input: '/a.pdf',
    });
  });
});

describe('the check before a copy is kept', () => {
  test('turns away a copy that still asks for a password', async () => {
    const { input } = await place(await made.locked('pw'));
    await assert.rejects(
      verifyUnlocked(input, {
        sizes: [made.sizes.a4, made.sizes.a4],
        kept: null,
      }),
      new RegExp(NOT_SAVED),
    );
  });

  test('turns away one still encrypted, or with other limits or pages', async () => {
    const document = await openPdf(await made.text(2));
    const pdf = document.asPDF();
    assert.ok(pdf);
    const keeps: Limits = { print: false, copy: true, edit: true };
    const file = path.join(root, 'kept.pdf');
    await writeFile(
      file,
      pdf.saveToBuffer(unlockOptions(keeps)).asUint8Array(),
    );
    const plain = path.join(root, 'plain.pdf');
    await writeFile(
      plain,
      pdf.saveToBuffer(unlockOptions(null)).asUint8Array(),
    );
    document.destroy();
    const sizes = [made.sizes.a4, made.sizes.a4];
    await verifyUnlocked(file, { sizes, kept: keeps });
    await verifyUnlocked(plain, { sizes, kept: null });
    await assert.rejects(
      verifyUnlocked(file, { sizes, kept: null }),
      new RegExp(NOT_SAVED),
    );
    await assert.rejects(
      verifyUnlocked(file, { sizes, kept: { ...keeps, copy: false } }),
      new RegExp(NOT_SAVED),
    );
    await assert.rejects(
      verifyUnlocked(plain, { sizes: [made.sizes.a4], kept: null }),
      new RegExp(NOT_SAVED),
    );
  });

  test('never reads a password option from a string', () => {
    // Options go as an object, so nothing typed can become another option.
    const options = unlockOptions({ print: true, copy: true, edit: true });
    assert.equal(typeof options, 'object');
    assert.equal(options['user-password'], '');
    assert.equal(typeof options['owner-password'], 'string');
    assert.ok((options['owner-password'] as string).length >= 24);
    assert.notEqual(
      unlockOptions(NONE)['owner-password'],
      unlockOptions(NONE)['owner-password'],
    );
  });
});
