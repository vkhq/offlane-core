// SPDX-License-Identifier: GPL-3.0-or-later
// Making a diagnostics file and opening feedback, against a folder of
// fixture logs: only recent entries of real logs go in, nothing personal is
// left in them, the file is the person's alone and never written over
// another, Finder and the email app are asked in the right order, and each
// thing that can't be done is said plainly.
import assert from 'node:assert/strict';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { Diagnostics, LOG_READ_BYTES } from '../../../src/diagnostics';
import { unzip } from './unzip';

const fixtures = path.join(
  import.meta.dirname,
  '..',
  'fixtures',
  'diagnostics',
);
const NOW = new Date('2026-12-07T12:00:00Z');
const OLD = new Date('2026-11-01T12:00:00Z');

function made({
  failOpen = () => false,
}: { failOpen?: (args: string[]) => boolean } = {}) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'diag-')));
  const logs = path.join(dir, 'logs');
  const folder = path.join(dir, 'Downloads');
  mkdirSync(logs);
  mkdirSync(folder);
  // Kept under other names in the repository, which takes in no `.log`.
  for (const name of ['core', 'main']) {
    copyFileSync(
      path.join(fixtures, `${name}-log.txt`),
      path.join(logs, `${name}.log`),
    );
  }
  const opened: string[][] = [];
  const diagnostics = new Diagnostics({
    logs,
    folder: () => folder,
    facts: () => ({
      app: '2.1.0',
      core: '1.7.0',
      macOS: '15.4.1',
      chip: 'Apple M2 Pro',
      permissions: [{ name: 'accessibility', state: 'denied' }],
    }),
    names: () => ['morgan', 'Morgans-MacBook-Pro'],
    open: async (args) => {
      opened.push(args);
      if (failOpen(args)) throw new Error('no');
    },
    now: () => NOW,
  });
  const read = (name: string) => unzip(readFileSync(path.join(folder, name)));
  return { dir, logs, folder, opened, diagnostics, read };
}

describe('Send Diagnostics', () => {
  test('saves a zip of the summary and the recent, redacted logs', async () => {
    const { diagnostics, folder, opened, read } = made();
    const { name } = await diagnostics.send();
    assert.match(
      name,
      /^Offlane Diagnostics \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d\.zip$/,
    );
    assert.deepEqual(readdirSync(folder), [name]);
    // Shown in Finder, selected.
    assert.deepEqual(opened, [['-R', path.join(folder, name)]]);
    // The person's alone to read.
    assert.equal(statSync(path.join(folder, name)).mode & 0o777, 0o600);

    const files = read(name);
    assert.deepEqual(
      [...files.keys()],
      ['summary.txt', 'logs/core.log', 'logs/main.log'],
    );
    const summary = String(files.get('summary.txt'));
    assert.match(summary, /Offlane: 2\.1\.0\nCore: 1\.7\.0\nmacOS: 15\.4\.1\n/);
    assert.match(summary, /Chip: Apple M2 Pro\n/);
    assert.match(summary, /Accessibility: denied\n/);
    assert.match(summary, / {2}core\.log\n {2}main\.log\n/);

    const core = String(files.get('logs/core.log'));
    // Older than three days: gone, with what it said.
    assert.ok(!core.includes('2026-12-01'));
    assert.ok(core.startsWith('2026-12-05T09:15:00.120Z info'));
    const everything = [...files.values()].join('\n');
    for (const word of [
      'morgan',
      'Morgan',
      '/Users',
      'Beach',
      'Quarterly',
      'Tax',
      '@example',
      'olk_Z',
      'eyJ',
      'hunter2',
      'door code',
      'usual place',
      folder,
    ]) {
      assert.ok(!everything.includes(word), word);
    }
  });

  test('reads only plain log files, never through a link', async () => {
    const { diagnostics, dir, logs, read } = made();
    writeFileSync(path.join(dir, 'secret.txt'), 'outside the folder\n');
    symlinkSync(path.join(dir, 'secret.txt'), path.join(logs, 'linked.log'));
    writeFileSync(path.join(logs, 'notes.txt'), 'not a log\n');
    mkdirSync(path.join(logs, 'folder.log'));
    const files = read((await diagnostics.make()).name);
    assert.deepEqual(
      [...files.keys()],
      ['summary.txt', 'logs/core.log', 'logs/main.log'],
    );
  });

  test('takes an undated log only if it was written to lately', async () => {
    const { diagnostics, logs, read } = made();
    writeFileSync(path.join(logs, 'fresh.log'), 'no dates in here\n');
    writeFileSync(path.join(logs, 'stale.log'), 'no dates in here\n');
    utimesSync(path.join(logs, 'stale.log'), OLD, OLD);
    utimesSync(path.join(logs, 'fresh.log'), NOW, NOW);
    const files = read((await diagnostics.make()).name);
    assert.ok(files.has('logs/fresh.log'));
    assert.ok(!files.has('logs/stale.log'));
  });

  test('reads only the newest end of a very large log', async () => {
    const { diagnostics, logs, read } = made();
    const line = '2026-12-06T10:00:00.000Z info  filler line of the log\n';
    const first = '2026-12-06T09:00:00.000Z info  the very first line\n';
    const count = Math.ceil(LOG_READ_BYTES / line.length) + 10;
    writeFileSync(path.join(logs, 'big.log'), first + line.repeat(count));
    const big = String(
      read((await diagnostics.make()).name).get('logs/big.log'),
    );
    assert.ok(!big.includes('the very first line'));
    assert.ok(big.startsWith('2026-12-06T10:00:00.000Z info'));
    assert.ok(big.length <= LOG_READ_BYTES);
  });

  test('still makes a summary where there are no logs', async () => {
    const { dir, read } = made();
    const none = new Diagnostics({
      logs: path.join(dir, 'missing'),
      folder: () => path.join(dir, 'Downloads'),
      facts: () => ({
        app: '2.1.0',
        core: '1.7.0',
        macOS: '15.4.1',
        chip: '',
        permissions: [],
      }),
      names: () => [],
      open: async () => {},
      now: () => NOW,
    });
    const files = read((await none.make()).name);
    assert.deepEqual([...files.keys()], ['summary.txt']);
  });

  test('never writes over a file that is there', async () => {
    const { diagnostics, folder } = made();
    const first = await diagnostics.make();
    const before = readFileSync(first.file);
    const second = await diagnostics.make();
    assert.notEqual(second.name, first.name);
    assert.match(second.name, / 2\.zip$/);
    assert.ok(readFileSync(first.file).equals(before));
    assert.equal(readdirSync(folder).length, 2);
  });

  test('says so when the file can’t be saved, without a path', async () => {
    const { dir, logs } = made();
    const diagnostics = new Diagnostics({
      logs,
      folder: () => path.join(dir, 'no-such-folder'),
      facts: () => ({
        app: '',
        core: '',
        macOS: '',
        chip: '',
        permissions: [],
      }),
      names: () => [],
      open: async () => assert.fail('nothing to show'),
      now: () => NOW,
    });
    await assert.rejects(diagnostics.send(), (error: Error) => {
      assert.equal(
        error.message,
        'The diagnostics file couldn’t be saved in Downloads.',
      );
      return true;
    });
  });

  test('says where the file is when Finder can’t show it', async () => {
    const { diagnostics, dir, folder } = made({ failOpen: () => true });
    await assert.rejects(diagnostics.send(), (error: Error) => {
      const [name] = readdirSync(folder);
      assert.equal(
        error.message,
        `Finder couldn’t show the diagnostics file. It is in Downloads, as “${name}”.`,
      );
      assert.ok(!error.message.includes(dir));
      return true;
    });
  });
});

describe('Send Feedback', () => {
  const linkOf = (opened: string[][]) => new URL(opened.at(-1)?.[0] ?? '');

  test('opens an email to support, written, and makes no file', async () => {
    const { diagnostics, folder, opened } = made();
    const answer = await diagnostics.feedback({
      text: 'The launcher froze.',
      email: 'sam@example.com',
      diagnostics: false,
    });
    assert.deepEqual(answer, { name: null });
    assert.deepEqual(readdirSync(folder), []);
    assert.equal(opened.length, 1);
    const link = linkOf(opened);
    assert.equal(link.protocol, 'mailto:');
    assert.equal(link.pathname, 'offlaneapp@gmail.com');
    assert.equal(link.searchParams.get('subject'), 'Offlane Feedback');
    assert.equal(
      link.searchParams.get('body'),
      [
        'The launcher froze.',
        '',
        'Reply to: sam@example.com',
        'Offlane 2.1.0 (core 1.7.0), macOS 15.4.1, Apple M2 Pro',
      ].join('\r\n'),
    );
  });

  test('with diagnostics, shows the file first and asks for it', async () => {
    const { diagnostics, folder, opened } = made();
    const { name } = await diagnostics.feedback({
      text: 'It froze.',
      email: null,
      diagnostics: true,
    });
    assert.deepEqual(readdirSync(folder), [name]);
    assert.equal(opened.length, 2);
    assert.deepEqual(opened[0], ['-R', path.join(folder, name as string)]);
    const body = linkOf(opened).searchParams.get('body') ?? '';
    assert.ok(body.includes(`Please attach “${name}”`));
    assert.ok(!body.includes('Reply to'));
    // The email names the file, never where it is.
    assert.ok(!body.includes(folder));
  });

  test('says where to write when no email app opens', async () => {
    const { diagnostics } = made({
      failOpen: (args) => args[0]?.startsWith('mailto:') ?? false,
    });
    await assert.rejects(
      diagnostics.feedback({ text: 'x', email: null, diagnostics: false }),
      /Your email app couldn’t be opened\. Write to offlaneapp@gmail\.com instead\./,
    );
  });
});
