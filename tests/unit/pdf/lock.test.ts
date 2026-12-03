// Add Password: how strong a password looks, the one suggested, the form's
// checks and the limits, and the job itself, run for real in the engine on
// made-up PDFs: the copy asks for its password, turns a wrong one away,
// opens with the right one, allows only what it should, and hides what it
// holds from anyone reading its bytes.
import assert from 'node:assert/strict';
import { createHash, getRandomValues } from 'node:crypto';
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
import {
  type Engine,
  loadEngine,
  openPdf,
} from '../../../src/pdf/worker/engine';
import {
  lockOptions,
  runLock,
  verifyLocked,
} from '../../../src/pdf/worker/lock';
import { GONE, LOCKED } from '../../../src/pdf/worker/source';
import { NOT_SAVED } from '../../../src/pdf/worker/write';
import {
  type JobSecrets,
  type Limits,
  MAX_PASSWORD_BYTES,
  checkJob,
  checkSecrets,
} from '../../../shared/pdf/jobs';
import {
  CHECKED,
  LIMITS_KEPT,
  NO_LIMITS,
  NO_NEW_PASSWORD,
  evenly,
  keptLimits,
  limitsAny,
  lockReason,
  permissionBits,
  repeatWords,
  strengthOf,
  suggestPassword,
} from '../../../shared/pdf/lock';
import { WORDS } from '../../../shared/pdf/words';
import * as made from './documents';

describe('how strong a password looks', () => {
  test('says nothing of nothing typed', () => {
    assert.deepEqual(strengthOf(''), { level: 'none', words: '' });
  });

  test('a short one is weak, by its length', () => {
    assert.deepEqual(strengthOf('k7#Rm2q'), {
      level: 'weak',
      words: 'Weak: 7 characters',
    });
    assert.equal(strengthOf('x9').words, 'Weak: 2 characters');
  });

  test('one everybody tries, or a plain run, is weak at any length', () => {
    for (const guessed of [
      'password',
      'Password',
      'qwertyuiop',
      'aaaaaaaaaaaaaaaaaaaa',
      '123456789',
      'abcdefghijklmnop',
      'zyxwvutsrqponm',
      'x',
    ]) {
      assert.deepEqual(
        strengthOf(guessed),
        { level: 'weak', words: 'Weak: easy to guess' },
        guessed,
      );
    }
  });

  test('length and variety together make it fair, then strong', () => {
    assert.deepEqual(strengthOf('harbours'), {
      level: 'weak',
      words: 'Weak: 8 characters, only letters',
    });
    assert.deepEqual(strengthOf('harbour7s'), {
      level: 'fair',
      words: 'Fair: 9 characters, letters and numbers',
    });
    assert.deepEqual(strengthOf('Harbour7s!'), {
      level: 'fair',
      words: 'Fair: 10 characters, letters, numbers and symbols',
    });
    assert.deepEqual(strengthOf('quietharbourlamp'), {
      level: 'strong',
      words: 'Strong: 16 characters',
    });
    assert.equal(strengthOf('maple-river-candle-stone').level, 'strong');
  });

  test('counts characters as a person sees them, accents and all', () => {
    assert.equal(strengthOf('🙂🙂x').words, 'Weak: 3 characters');
    assert.equal(strengthOf('Zürich-Straße-9').level, 'strong');
  });
});

describe('a suggested password', () => {
  test('is four different words from the list, joined by hyphens', () => {
    const random = (below: number) => evenly(below, getRandomValues);
    for (let round = 0; round < 50; round++) {
      const words = suggestPassword(random).split('-');
      assert.equal(words.length, 4);
      assert.equal(new Set(words).size, 4);
      for (const word of words) assert.ok(WORDS.includes(word), word);
    }
  });

  test('never uses a word twice, however the draws fall', () => {
    const draws = [5, 5, 5, 6, 6, 7, 8];
    const suggested = suggestPassword(() => draws.shift() ?? 0);
    assert.deepEqual(suggested.split('-'), [
      WORDS[5],
      WORDS[6],
      WORDS[7],
      WORDS[8],
    ]);
  });

  test('comes from over a thousand plain words, each once', () => {
    assert.ok(WORDS.length >= 1_000, String(WORDS.length));
    assert.equal(new Set(WORDS).size, WORDS.length);
    for (const word of WORDS) assert.match(word, /^[a-z]{3,11}$/);
    // Four of them are at least 40 bits of guessing.
    assert.ok(4 * Math.log2(WORDS.length) >= 40);
  });

  test('draws evenly, throwing away draws past the last whole multiple', () => {
    const given = [2 ** 32 - 1, 2 ** 32 - 2, 7];
    const fake = (into: Uint32Array<ArrayBuffer>) => {
      into[0] = given.shift() ?? 0;
      return into;
    };
    // 2^32 is 1 more than a multiple of 3, so the top draw is thrown away.
    assert.equal(evenly(3, fake), (2 ** 32 - 2) % 3);
    assert.equal(evenly(1, fake), 0);
    assert.throws(() => evenly(0, fake), RangeError);
  });
});

describe('the form', () => {
  test('says what is missing, in order', () => {
    assert.equal(lockReason('', ''), 'Type a password first.');
    assert.equal(lockReason('pw', ''), 'Type the password again to check it.');
    assert.equal(lockReason('pw', 'pW'), 'The two passwords don’t match.');
    assert.equal(lockReason('pw', 'pw'), '');
    assert.equal(lockReason('é, "q" 🙂', 'é, "q" 🙂'), '');
  });

  test('turns away a password longer than a PDF holds', () => {
    const most = 'é'.repeat(63) + 'a';
    assert.equal(new TextEncoder().encode(most).length, MAX_PASSWORD_BYTES);
    assert.equal(lockReason(most, most), '');
    const over = `${most}a`;
    assert.match(lockReason(over, over), /too long/);
  });

  test('says the repeat doesn’t match only once it can’t', () => {
    assert.equal(repeatWords('harbour', ''), '');
    assert.equal(repeatWords('harbour', 'harb'), '');
    assert.equal(repeatWords('harbour', 'harbour'), '');
    assert.equal(repeatWords('harbour', 'harx'), 'These don’t match.');
    assert.equal(repeatWords('harbour', 'harbours'), 'These don’t match.');
  });
});

describe('limits', () => {
  test('are written as the format numbers them', () => {
    // Reserved bits 7 and 8, 13 to 32, and screen readers (bit 10).
    const base = -4096 | 0b11000000 | 0b1000000000;
    assert.equal(
      permissionBits({ print: false, copy: false, edit: false }),
      base,
    );
    assert.equal(
      permissionBits({ print: true, copy: false, edit: false }),
      base | 0b100 | 0b100000000000,
    );
    assert.equal(
      permissionBits({ print: false, copy: true, edit: false }),
      base | 0b10000,
    );
    assert.equal(
      permissionBits({ print: false, copy: false, edit: true }),
      base | 0b1000 | 0b100000 | 0b100000000 | 0b10000000000,
    );
    assert.equal(permissionBits(NO_LIMITS), -4 | 0);
  });

  test('a copy never allows more than its file did', () => {
    const asked: Limits = { print: true, copy: false, edit: true };
    assert.deepEqual(keptLimits(asked, NO_LIMITS), asked);
    assert.deepEqual(
      keptLimits(asked, { print: false, copy: true, edit: true }),
      { print: false, copy: false, edit: true },
    );
    assert.equal(limitsAny(NO_LIMITS), false);
    assert.equal(limitsAny(asked), true);
  });
});

// The job, in the engine.

let engine: Engine;
let root = '';
let count = 0;

before(async () => {
  engine = await loadEngine();
  // The temporary folder is reached through a link on a Mac.
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'pdf-lock-')));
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

function lock(
  input: string,
  dir: string,
  secrets: JobSecrets,
  {
    limits = NO_LIMITS,
    signal = new AbortController().signal,
    progress = () => {},
  }: {
    limits?: Limits;
    signal?: AbortSignal;
    progress?: (percent: number) => void;
  } = {},
) {
  return runLock(
    { kind: 'lock', input, limits },
    { dir, secrets, signal, progress },
  );
}

const sha = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');

/** What a saved file allows once opened with `password`. */
async function opened(file: string, password: string) {
  const document = await openPdf(await readFile(file));
  try {
    const asks = document.needsPassword();
    // Changed at the start: a PDF reads only a password's first 127 bytes.
    const wrong = document.authenticatePassword(`x${password}`);
    const right = document.authenticatePassword(password);
    const pages: string[] = [];
    if (right !== 0) {
      for (let i = 0; i < document.countPages(); i++) {
        const page = document.loadPage(i);
        pages.push(page.toStructuredText('').asText().trim());
        page.destroy();
      }
    }
    return {
      asks,
      wrong,
      right,
      pages,
      encryption: document.getMetaData('encryption') ?? '',
      title: document.getMetaData(engine.Document.META_INFO_TITLE) ?? '',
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

describe('saving a copy that asks for a password', () => {
  test('asks for it, refuses a wrong one, and opens with it', async () => {
    const original = await made.text(3);
    const { input, dir } = await place(original);
    const steps: number[] = [];
    const result = await lock(
      input,
      dir,
      { set: 'harbour-lamp' },
      { progress: (percent) => steps.push(percent) },
    );
    assert.deepEqual(result, {
      files: [path.join(dir, 'locked.pdf')],
      note: CHECKED,
    });
    const got = await opened(result.files[0], 'harbour-lamp');
    assert.equal(got.asks, true);
    assert.equal(got.wrong, 0);
    assert.notEqual(got.right, 0);
    assert.match(got.encryption, /AES/);
    assert.match(got.encryption, /256/);
    assert.deepEqual(got.pages, ['Page 1', 'Page 2', 'Page 3']);
    assert.deepEqual(got.limits, NO_LIMITS);
    // Nothing else was left in the job's folder, and the original is as
    // it was.
    assert.deepEqual(await readdir(dir), ['locked.pdf']);
    assert.equal(sha(await readFile(input)), sha(original));
    assert.equal(steps.at(-1), 100);
  });

  test('takes passwords with accents, commas, quotes and emoji, up to 127 bytes', async () => {
    for (const password of [
      'Zürich, "Straße"',
      "it's; a=b, c",
      '🙂🔒 lock',
      'é'.repeat(63) + 'a',
      ' leading and trailing ',
    ]) {
      const { input, dir } = await place(await made.text(1));
      const [file] = (await lock(input, dir, { set: password })).files;
      const got = await opened(file, password);
      assert.equal(got.wrong, 0, password);
      assert.notEqual(got.right, 0, password);
      assert.deepEqual(got.pages, ['Page 1'], password);
    }
  });

  test('never sets an empty password', async () => {
    const { input, dir } = await place(await made.text(1));
    await assert.rejects(lock(input, dir, {}), new RegExp(NO_NEW_PASSWORD));
    await assert.rejects(
      lock(input, dir, { set: '' }),
      new RegExp(NO_NEW_PASSWORD),
    );
    assert.deepEqual(await readdir(dir), []);
    // Nor can one be sent: the secrets beside a job turn it away.
    assert.equal(checkSecrets({ set: '' }, 1), null);
  });

  test('with limits, the password opens it but can’t lift them', async () => {
    const { input, dir } = await place(await made.text(2));
    const limits: Limits = { print: false, copy: true, edit: false };
    const [file] = (await lock(input, dir, { set: 'pw' }, { limits })).files;
    const got = await opened(file, 'pw');
    assert.notEqual(got.right, 0);
    assert.deepEqual(got.limits, limits);
    // The owner's password, which would lift them, is random: the one the
    // person chose is only theirs to open with.
    const document = await openPdf(await readFile(file));
    assert.equal(document.authenticatePassword('pw') & 4, 0);
    document.destroy();
  });

  test('keeps a file’s own limits, and says so', async () => {
    const { input, dir } = await place(await made.limited('owner secret'));
    const result = await lock(input, dir, { set: 'new' });
    assert.equal(result.note, `${CHECKED} ${LIMITS_KEPT}`);
    const got = await opened(result.files[0], 'new');
    assert.deepEqual(got.limits, { print: false, copy: false, edit: false });
  });

  test('locks a locked PDF again with a new password', async () => {
    const { input, dir } = await place(await made.locked('old one'));
    const [file] = (
      await lock(input, dir, { open: ['old one'], set: 'new one' })
    ).files;
    assert.equal((await opened(file, 'old one')).right, 0);
    const got = await opened(file, 'new one');
    assert.notEqual(got.right, 0);
    assert.deepEqual(got.pages, ['Page 1', 'Page 2']);
  });

  test('can’t lock a locked PDF without its password', async () => {
    const { input, dir } = await place(await made.locked('old one'));
    await assert.rejects(
      lock(input, dir, { open: ['wrong'], set: 'new' }),
      new RegExp(LOCKED),
    );
    assert.deepEqual(await readdir(dir), []);
  });

  test('hides every word a PDF holds from anyone reading its bytes', async () => {
    const { input, dir } = await place(await made.secretEverywhere());
    const [file] = (await lock(input, dir, { set: 'pw' })).files;
    const bytes = await readFile(file);
    assert.equal(bytes.includes(Buffer.from(made.secret)), false);
    // Yet it is all there for whoever has the password.
    const got = await opened(file, 'pw');
    assert.equal(got.title, made.secretPlaces.title);
    assert.match(got.pages[0], new RegExp(made.secret));
  });

  test('a file that isn’t there, or a stop, leaves nothing', async () => {
    const { dir } = await place(await made.text(1));
    await assert.rejects(
      lock(path.join(root, 'nowhere.pdf'), dir, { set: 'pw' }),
      new RegExp(GONE),
    );
    const stop = new AbortController();
    stop.abort();
    const { input } = await place(await made.text(1));
    await assert.rejects(
      lock(input, dir, { set: 'pw' }, { signal: stop.signal }),
      new RegExp(CANCELLED),
    );
    assert.deepEqual(await readdir(dir), []);
  });

  test('is what the worker runs for a lock job, once checked', async () => {
    const { input, dir } = await place(await made.text(1));
    const job = checkJob({ kind: 'lock', input, limits: NO_LIMITS });
    assert.ok(job);
    const result = await runJob(job, {
      dir,
      secrets: { set: 'pw' },
      signal: new AbortController().signal,
      progress: () => {},
    });
    assert.equal(result.files.length, 1);
  });
});

describe('the check before a copy is kept', () => {
  test('turns away a copy that opens without a password', async () => {
    const { input, dir } = await place(await made.text(1));
    const file = path.join(dir, 'plain.pdf');
    await writeFile(file, await readFile(input));
    await assert.rejects(
      verifyLocked(file, {
        sizes: [made.sizes.a4],
        password: 'pw',
        limits: NO_LIMITS,
      }),
      new RegExp(NOT_SAVED),
    );
  });

  test('turns away one with other limits, or other pages', async () => {
    const document = await openPdf(await made.text(2));
    const pdf = document.asPDF();
    assert.ok(pdf);
    const file = path.join(root, 'checked.pdf');
    const limits: Limits = { print: false, copy: true, edit: true };
    await writeFile(
      file,
      pdf.saveToBuffer(lockOptions('pw', 'owner', limits)).asUint8Array(),
    );
    document.destroy();
    const sizes = [made.sizes.a4, made.sizes.a4];
    await verifyLocked(file, { sizes, password: 'pw', limits });
    await assert.rejects(
      verifyLocked(file, { sizes, password: 'pw', limits: NO_LIMITS }),
      new RegExp(NOT_SAVED),
    );
    await assert.rejects(
      verifyLocked(file, { sizes: [made.sizes.a4], password: 'pw', limits }),
      new RegExp(NOT_SAVED),
    );
    await assert.rejects(
      verifyLocked(file, { sizes, password: 'other', limits }),
      new RegExp(NOT_SAVED),
    );
  });
});
