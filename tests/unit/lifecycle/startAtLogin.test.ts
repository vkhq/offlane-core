// SPDX-License-Identifier: GPL-3.0-or-later
// Start at Login on by default: the first run turns it on, once a face says
// it is off, and remembers that it did; no later run, and no update from a
// version that kept no note, ever turns it back on, so a person's "off"
// stays off.
import assert from 'node:assert/strict';
import {
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import type { OpenAtLogin } from '../../../shared/launcher/types';
import {
  EARLIER_RUN_FILES,
  LOGIN_NOTE,
  LoginDefault,
  ranBefore,
  readLoginNote,
  writeLoginNote,
} from '../../../src/lifecycle/startAtLogin';

let base = '';
let made = 0;

before(async () => {
  // Reached through a link on macOS: the real path, so paths compare.
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'login-')));
});

after(() => rmSync(base, { recursive: true, force: true }));

const fresh = () => {
  const dir = path.join(base, `d${(made += 1)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** A first-run default over a face whose state the test sets. */
function defaulted(dir: string, ran: boolean, state: OpenAtLogin | null) {
  const face = { state, turnedOn: 0 };
  const logged: string[] = [];
  const made = new LoginDefault({
    dir,
    ranBefore: ran,
    state: () => face.state,
    turnOn: () => {
      face.turnedOn += 1;
      face.state = 'on';
    },
    log: (line) => void logged.push(line),
  });
  return { made, face, logged };
}

describe('Start at Login on by default', () => {
  test('the first run turns it on once a face says it is off, and notes it', () => {
    const dir = fresh();
    const { made, face, logged } = defaulted(dir, false, null);
    // Noted at once, so a first run that ends early is still the first.
    assert.equal(readLoginNote(dir), 'pending');
    // No face yet: nothing to do.
    made.reported();
    assert.equal(face.turnedOn, 0);
    assert.equal(made.note, 'pending');
    face.state = 'off';
    made.reported();
    assert.equal(face.turnedOn, 1);
    assert.equal(made.note, 'done');
    assert.equal(readLoginNote(dir), 'done');
    assert.ok(logged.includes('First run: turned Start at Login on.'));
    // Turned off by the person afterwards: never on again.
    face.state = 'off';
    made.reported();
    assert.equal(face.turnedOn, 1);
  });

  test('a first run that finds it on, or waiting for approval, leaves it so', () => {
    for (const state of ['on', 'needs-approval'] as const) {
      const dir = fresh();
      const { made, face } = defaulted(dir, false, state);
      made.reported();
      assert.equal(face.turnedOn, 0);
      assert.equal(readLoginNote(dir), 'done');
      face.state = 'off';
      made.reported();
      assert.equal(face.turnedOn, 0, state);
    }
  });

  test('a first run that ended before a face said anything is still the first', () => {
    const dir = fresh();
    defaulted(dir, false, null).made.reported();
    // The next start finds files of the run before, and the note.
    const { made, face } = defaulted(dir, true, 'off');
    assert.equal(made.note, 'pending');
    made.reported();
    assert.equal(face.turnedOn, 1);
  });

  test('a person’s “off” is remembered across starts', () => {
    const dir = fresh();
    const first = defaulted(dir, false, 'off');
    first.made.reported();
    assert.equal(first.face.turnedOn, 1);
    for (let start = 0; start < 3; start += 1) {
      const later = defaulted(dir, true, 'off');
      later.made.reported();
      assert.equal(later.face.turnedOn, 0);
    }
  });

  test('an update from a version that kept no note never turns it on', () => {
    const dir = fresh();
    const { made, face } = defaulted(dir, true, 'off');
    assert.equal(made.note, 'done');
    assert.equal(readLoginNote(dir), 'done');
    made.reported();
    assert.equal(face.turnedOn, 0);
  });

  test('an earlier run is found by any file it leaves', () => {
    const empty = fresh();
    assert.equal(ranBefore(empty), false);
    // Electron's own profile files are not Offlane's.
    writeFileSync(path.join(empty, 'Preferences'), '{}');
    assert.equal(ranBefore(empty), false);
    for (const file of EARLIER_RUN_FILES) {
      const dir = fresh();
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), '');
      assert.equal(ranBefore(dir), true, file);
    }
  });

  test('a note that can’t be read counts as none; one through a link is never read or written', () => {
    const dir = fresh();
    writeFileSync(path.join(dir, LOGIN_NOTE), 'maybe');
    assert.equal(readLoginNote(dir), null);
    const other = fresh();
    const target = path.join(other, 'elsewhere');
    writeFileSync(target, 'done');
    const linked = fresh();
    symlinkSync(target, path.join(linked, LOGIN_NOTE));
    assert.equal(readLoginNote(linked), null);
    assert.throws(() => writeLoginNote(linked, 'pending'));
    assert.equal(readFileSync(target, 'utf8'), 'done');
  });

  test('a note that can’t be written is only logged: the default still applies this run', () => {
    const dir = fresh();
    // A file where the folder would be.
    const blocked = path.join(dir, 'core');
    writeFileSync(blocked, '');
    const { made, face, logged } = defaulted(blocked, false, 'off');
    made.reported();
    assert.equal(face.turnedOn, 1);
    assert.ok(logged.some((line) => line.includes("couldn't be kept")));
  });
});
