// SPDX-License-Identifier: GPL-3.0-or-later
// The Notes Folder on a real temporary folder, with a fake clock: lines
// only ever go on the end of the day's note, whatever another app does to
// it at the same moment, and never through a link out of the folder.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import {
  NOTES_WORDS,
  NotesFolder,
  type NotesReason,
} from '../../../src/notes/folder';

/** 13 December 2026, 10:42, in the time zone the tests run in. */
const NOW = new Date(2026, 11, 13, 10, 42);
const TODAY = '2026-12-13.md';
const LINE = '- 10:42 ';

/** Root can write to read-only folders, so those tests mean nothing then. */
const asRoot = process.getuid?.() === 0;

let home: string;
let notes: string;
let data: string;

beforeEach(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'notes-')));
  notes = path.join(home, 'Notes');
  data = path.join(home, 'data');
  await mkdir(notes);
  await mkdir(data);
});

afterEach(async () => {
  await chmod(notes, 0o755).catch(() => {});
  await rm(home, { recursive: true, force: true });
});

function folder(beforeWrite?: (file: string) => Promise<void>) {
  return new NotesFolder({
    file: path.join(data, 'notes.json'),
    home,
    now: () => NOW,
    beforeWrite,
  });
}

async function chosen(beforeWrite?: (file: string) => Promise<void>) {
  const made = folder(beforeWrite);
  await made.choose(notes, undefined);
  return made;
}

async function refused(work: Promise<unknown>, reason: NotesReason) {
  await assert.rejects(work, (error: Error & { reason?: string }) => {
    assert.equal(error.reason, reason);
    assert.equal(error.message, NOTES_WORDS[reason]);
    return true;
  });
}

const note = () => readFile(path.join(notes, TODAY), 'utf8');

describe('adding', () => {
  test('is refused until a folder is chosen', async () => {
    await refused(folder().add('hello'), 'off');
    const state = await folder().state();
    assert.equal(state.folder, null);
    assert.equal(state.problem, null);
  });

  test('makes the day’s note, then adds to its end', async () => {
    const notesFolder = await chosen();
    const added = await notesFolder.add('First');
    assert.deepEqual(added, { name: TODAY, at: NOW.getTime() });
    await notesFolder.add('Second\nwith more');
    assert.equal(await note(), `${LINE}First\n${LINE}Second\n  with more\n`);
    const state = await notesFolder.state();
    assert.deepEqual(state, {
      folder: notes,
      pattern: 'YYYY-MM-DD',
      today: TODAY,
      problem: null,
    });
  });

  test('a new note is a plain file anyone may read, as notes are', async () => {
    const notesFolder = await chosen();
    await notesFolder.add('First');
    const made = await stat(path.join(notes, TODAY));
    assert.ok(made.isFile());
    assert.equal(made.nlink, 1);
    // The mode asked for, less what the person's umask takes away.
    const other = path.join(notes, 'other.md');
    await writeFile(other, '', { mode: 0o644 });
    assert.equal(made.mode & 0o777, (await stat(other)).mode & 0o777);
  });

  test('never changes what is there, and starts on a new line', async () => {
    const before = '# Today\n\nWritten by hand, with no line end';
    await writeFile(path.join(notes, TODAY), before);
    await (await chosen()).add('Added');
    assert.equal(await note(), `${before}\n${LINE}Added\n`);
  });

  test('names the note by the pattern chosen', async () => {
    const notesFolder = folder();
    await notesFolder.choose(notes, 'Daily DD.MM.YYYY');
    const { name } = await notesFolder.add('x');
    assert.equal(name, 'Daily 13.12.2026.md');
    assert.equal((await notesFolder.state()).today, name);
  });

  test('refuses nothing to add, and too much', async () => {
    const notesFolder = await chosen();
    await refused(notesFolder.add(' \n\u200B\n'), 'empty');
    await refused(notesFolder.add('x'.repeat(200_001)), 'too-long');
    await assert.rejects(stat(path.join(notes, TODAY)));
  });
});

describe('another app at the same moment', () => {
  test('a note open in another app keeps what both wrote', async () => {
    const notesFolder = await chosen();
    await writeFile(path.join(notes, TODAY), 'start\n');
    const other = await open(path.join(notes, TODAY), 'a');
    try {
      await other.write('theirs before\n');
      await notesFolder.add('ours');
      await other.write('theirs after\n');
    } finally {
      await other.close();
    }
    assert.equal(
      await note(),
      `start\ntheirs before\n${LINE}ours\ntheirs after\n`,
    );
  });

  test('a note added to between reading and writing loses nothing', async () => {
    const notesFolder = await chosen(async (file) => {
      await writeFile(file, 'theirs, just now\n', { flag: 'a' });
    });
    await writeFile(path.join(notes, TODAY), 'start\n');
    await notesFolder.add('ours');
    assert.equal(await note(), `start\ntheirs, just now\n${LINE}ours\n`);
  });

  test('a note saved over by another app gets the line again', async () => {
    let saves = 0;
    const notesFolder = await chosen(async (file) => {
      // An editor saving its own copy by putting a new file in place.
      if (saves++ > 0) return;
      const temp = `${file}.saving`;
      await writeFile(temp, 'start\nedited elsewhere\n');
      await rename(temp, file);
    });
    await writeFile(path.join(notes, TODAY), 'start\n');
    await notesFolder.add('ours');
    assert.equal(await note(), `start\nedited elsewhere\n${LINE}ours\n`);
  });

  test('a note saved over with the line in it gets it once', async () => {
    let saves = 0;
    const notesFolder = await chosen(async (file) => {
      if (saves++ > 0) return;
      // The editor read the line as it went in, and saved it with more.
      const temp = `${file}.saving`;
      await writeFile(temp, `start\n${LINE}ours\nmore\n`);
      await rename(temp, file);
    });
    await writeFile(path.join(notes, TODAY), 'start\n');
    await notesFolder.add('ours');
    assert.equal(await note(), `start\n${LINE}ours\nmore\n`);
  });

  test('a note deleted as the line goes in is made again', async () => {
    let times = 0;
    const notesFolder = await chosen(async (file) => {
      if (times++ === 0) await rm(file);
    });
    await writeFile(path.join(notes, TODAY), 'start\n');
    await notesFolder.add('ours');
    assert.equal(await note(), `${LINE}ours\n`);
  });

  test('a note that never stops changing is given up on', async () => {
    const notesFolder = await chosen(async (file) => {
      const temp = `${file}.saving`;
      await writeFile(temp, 'replaced\n');
      await rename(temp, file);
    });
    await refused(notesFolder.add('ours'), 'busy');
    assert.equal(await note(), 'replaced\n');
  });
});

describe('what is refused', () => {
  test('a folder gone, with the reason in the state', async () => {
    const notesFolder = await chosen();
    await rm(notes, { recursive: true });
    await refused(notesFolder.add('x'), 'missing');
    assert.equal((await notesFolder.state()).problem, NOTES_WORDS.missing);
  });

  test(
    'a read-only folder, and a read-only note',
    { skip: asRoot },
    async () => {
      const notesFolder = await chosen();
      await writeFile(path.join(notes, 'other.md'), '');
      await chmod(notes, 0o555);
      await refused(notesFolder.add('x'), 'read-only');
      await chmod(notes, 0o755);
      await writeFile(path.join(notes, TODAY), 'kept\n');
      await chmod(path.join(notes, TODAY), 0o444);
      await refused(notesFolder.add('x'), 'read-only');
      assert.equal(await note(), 'kept\n');
    },
  );

  test('a note in iCloud and not downloaded is not made again', async () => {
    const notesFolder = await chosen();
    await writeFile(path.join(notes, `.${TODAY}.icloud`), 'stand-in');
    await refused(notesFolder.add('x'), 'in-cloud');
    await assert.rejects(stat(path.join(notes, TODAY)));
  });

  test('a note that is a link is never followed', async () => {
    const notesFolder = await chosen();
    const outside = path.join(home, 'outside.txt');
    await writeFile(outside, 'secret\n');
    await symlink(outside, path.join(notes, TODAY));
    await refused(notesFolder.add('x'), 'link');
    assert.equal(await readFile(outside, 'utf8'), 'secret\n');
  });

  test('a link to nowhere makes nothing where it points', async () => {
    const notesFolder = await chosen();
    const outside = path.join(home, 'made.txt');
    await symlink(outside, path.join(notes, TODAY));
    await refused(notesFolder.add('x'), 'link');
    await assert.rejects(stat(outside));
  });

  test('a note with another name elsewhere is left alone', async () => {
    const notesFolder = await chosen();
    const outside = path.join(home, 'profile');
    await writeFile(outside, 'kept\n');
    await link(outside, path.join(notes, TODAY));
    await refused(notesFolder.add('x'), 'other-name');
    assert.equal(await readFile(outside, 'utf8'), 'kept\n');
  });

  test('a note that isn’t a file, such as a pipe, never waits', async () => {
    const notesFolder = await chosen();
    execFileSync('mkfifo', [path.join(notes, TODAY)]);
    await refused(notesFolder.add('x'), 'not-file');
  });

  test('a folder put back as a link elsewhere has moved', async () => {
    const notesFolder = await chosen();
    const elsewhere = path.join(home, 'Elsewhere');
    await mkdir(elsewhere);
    await rm(notes, { recursive: true });
    await symlink(elsewhere, notes);
    await refused(notesFolder.add('x'), 'moved');
    await assert.rejects(stat(path.join(elsewhere, TODAY)));
  });

  test('a folder chosen through a link is kept where it led', async () => {
    const real = path.join(home, 'Documents', 'Vault');
    await mkdir(real, { recursive: true });
    const linked = path.join(home, 'Vault');
    await symlink(real, linked);
    const notesFolder = folder();
    await notesFolder.choose(linked, undefined);
    await notesFolder.add('x');
    assert.equal(await readFile(path.join(real, TODAY), 'utf8'), `${LINE}x\n`);
    // The link pointed somewhere else later.
    await rm(linked);
    await symlink(notes, linked);
    await refused(notesFolder.add('y'), 'moved');
    await assert.rejects(stat(path.join(notes, TODAY)));
  });
});

describe('choosing', () => {
  test('refuses what can’t hold notes, and keeps the last choice', async () => {
    const notesFolder = await chosen();
    await mkdir(path.join(home, '.hidden'));
    await writeFile(path.join(home, 'file.md'), '');
    const outside = await realpath(
      await mkdtemp(path.join(os.tmpdir(), 'elsewhere-')),
    );
    await symlink(outside, path.join(home, 'Away'));
    try {
      for (const [where, pattern] of [
        [home, undefined],
        [path.join(home, '.hidden'), undefined],
        [path.join(home, 'file.md'), undefined],
        [path.join(home, 'Missing'), undefined],
        [path.join(home, 'Away'), undefined],
        [`${notes}/../.hidden`, undefined],
        ['Notes', undefined],
        [42, undefined],
        [notes, '../x'],
        [notes, ''],
      ] as const) {
        await assert.rejects(
          notesFolder.choose(where, pattern),
          `${String(where)} ${String(pattern)}`,
        );
      }
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
    assert.equal((await notesFolder.state()).folder, notes);
    assert.equal((await folder().state()).folder, notes);
  });

  test('turning it off forgets the choice and keeps every note', async () => {
    const notesFolder = await chosen();
    await notesFolder.add('kept');
    await notesFolder.choose(null, undefined);
    await assert.rejects(stat(path.join(data, 'notes.json')));
    assert.equal(await note(), `${LINE}kept\n`);
    await refused(notesFolder.add('x'), 'off');
    assert.equal((await folder().state()).folder, null);
  });

  test('a damaged choice on disk reads as off', async () => {
    await writeFile(path.join(data, 'notes.json'), '{"v":1,"folder":');
    await refused(folder().add('x'), 'off');
  });
});
