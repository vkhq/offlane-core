// SPDX-License-Identifier: GPL-3.0-or-later
// Scripts joining the Offlane folder's owner and its keeping in step, with
// a real temporary folder and the launcher's own script commands: their
// only copy is `support/scripts`, so they are counted in `contents.json`
// and covered by Check Folder, and nothing of them is ever written. The
// folder's path is always given, so no test can reach a real one.
import assert from 'node:assert/strict';
import {
  chmod,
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
import { afterEach, beforeEach, describe, test } from 'node:test';

import { QUIT_SAVE_MS } from '../../../shared/folder/saving';
import { scriptsFolderIn } from '../../../shared/folder/scripts';
import { FolderCatalogue } from '../../../src/folder/catalogue';
import { FolderInStep } from '../../../src/folder/inStep';
import { makeFolder } from '../../../src/folder/place';
import { FolderSaver } from '../../../src/folder/saver';
import { folderOps } from '../../../src/folder/writer';
import type { KeySealer } from '../../../src/launcher/db';
import { ScriptCommands } from '../../../src/launcher/features/scripts';
import type { Clock } from '../../../src/launcher/scheduler';
import { Views } from '../../../src/launcher/views';

const MAC = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

/** A clock that moves only when told. */
class FakeClock implements Clock {
  at = Date.UTC(2026, 11, 15, 9, 0, 0);
  readonly timers = new Set<{ due: number; run: () => void }>();
  now = () => this.at;
  wait = (ms: number, then: () => void) => {
    const timer = { due: this.at + ms, run: then };
    this.timers.add(timer);
    return () => {
      this.timers.delete(timer);
    };
  };
  advance(ms: number) {
    this.at += ms;
    for (const timer of Array.from(this.timers)) {
      if (timer.due > this.at) continue;
      this.timers.delete(timer);
      timer.run();
    }
  }
}

const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(`sealed:${text}`, 'utf8'),
  decrypt: async (data) => data.toString('utf8').slice(7),
};

let base: string;
let root: string;
let notes: string;
let scriptsFolder: string;
let runs: { saver: FolderSaver; clock: FakeClock; scripts: ScriptCommands }[] =
  [];

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), 'offlane-scripts-')));
  root = path.join(base, 'Offlane');
  notes = path.join(base, 'notes');
  await makeFolder(root, { writtenBy: '1.0.0' });
  scriptsFolder = scriptsFolderIn(root);
});

afterEach(async () => {
  for (const { saver, clock, scripts } of runs) {
    scripts.stop();
    const stopping = saver.stop();
    clock.advance(QUIT_SAVE_MS);
    await stopping;
  }
  runs = [];
  await rm(base, { recursive: true, force: true });
});

/** One run of the core, with script commands using the folder's. */
function run(folder: () => string | null = () => scriptsFolder) {
  const clock = new FakeClock();
  const catalogue = new FolderCatalogue(notes);
  const saver = new FolderSaver({
    root,
    notes,
    writer: folderOps(root),
    macId: async () => MAC,
    macKey: { read: async () => null },
    sealer,
    clock,
    inStep: catalogue,
  });
  const scripts = new ScriptCommands({
    folder,
    offlaneFolder: () => root,
    home: () => base,
    approved: () => undefined,
    approve: () => {},
    views: new Views(() => {}),
    learnt: () => ({ frecency: {}, affinity: {}, aliases: {} }),
    recordUse: () => {},
    hidePanel: async () => {},
    visible: () => true,
    tell: () => {},
  });
  runs.push({ saver, clock, scripts });
  const inStep = new FolderInStep({ saver, catalogue, notes });
  inStep.joinScripts({
    read: () => scripts.readFolder(),
    ids: () => scripts.ids(),
  });
  return { clock, saver, inStep, scripts };
}

const script = (title: string) =>
  `#!/bin/sh\n# @offlane.title ${title}\necho ${title}\n`;

async function put(name: string, text: string, mode = 0o700) {
  const file = path.join(scriptsFolder, name);
  await writeFile(file, text);
  await chmod(file, mode);
  return file;
}

const contents = async () =>
  (
    JSON.parse(
      await readFile(path.join(root, 'support', 'contents.json'), 'utf8'),
    ) as { parts: Record<string, number> }
  ).parts;

/** Every file in the folder, with what each holds. */
async function snapshot(dir = path.join(root, 'support', 'scripts')) {
  const out: Record<string, string> = {};
  for (const name of (await readdir(dir)).sort()) {
    out[name] = await readFile(path.join(dir, name), 'utf8');
  }
  return out;
}

describe('scripts in step with the folder', () => {
  test('contents.json counts every file in support/scripts, helpers too', async () => {
    await put('a.sh', script('Alpha'));
    await put('b.sh', script('Beta'));
    await put('helper.txt', 'notes\n', 0o600);
    const first = run();
    await first.inStep.start();
    assert.equal((await contents()).scripts, 3);
    // The list is made from the folder, as it was read.
    assert.equal(first.scripts.ids().size, 2);

    await put('c.sh', script('Gamma'));
    await first.saver.saveNow();
    // Read again at the next comparison.
    await first.inStep.check();
    assert.equal((await contents()).scripts, 4);
  });

  test('nothing of a script is ever written: the folder is as the person left it', async () => {
    await put('a.sh', script('Alpha'));
    await put('broken.sh', script('Broken'), 0o777);
    const before = await snapshot();
    const first = run();
    await first.inStep.start();
    await first.inStep.check();
    first.clock.advance(60_000);
    await first.saver.idle();
    assert.deepEqual(await snapshot(), before);
  });

  test('Check Folder makes the list again from the folder, and counts one that can’t be used', async () => {
    await put('a.sh', script('Alpha'));
    const first = run();
    await first.inStep.start();
    assert.equal(first.scripts.ids().size, 1);
    // Added by hand while nothing watched, one gone, and one others can
    // change, which is never run.
    await rm(path.join(scriptsFolder, 'a.sh'));
    await put('b.sh', script('Beta'));
    await put('c.sh', script('Gamma'));
    await put('open.sh', script('Open'), 0o777);
    const report = await first.inStep.check();
    assert.deepEqual(report, {
      state: 'ready',
      takenIn: 0,
      // Alpha out, Beta and Gamma in.
      listsPutRight: 3,
      newer: 0,
      damaged: 1,
    });
    assert.equal(first.scripts.ids().size, 2);
    assert.deepEqual(
      first.scripts
        .search('a')
        .map(({ item }) => item.title)
        .sort(),
      ['Beta', 'Gamma'],
    );
    assert.equal((await contents()).scripts, 3);
    // Named in the status, as the part holding what can't be used.
    assert.deepEqual(first.saver.status().damagedIn, ['scripts']);
    // Put right by the person: no longer counted.
    await chmod(path.join(scriptsFolder, 'open.sh'), 0o700);
    assert.equal((await first.inStep.check()).damaged, 0);
    assert.deepEqual(first.saver.status().damagedIn, []);
  });

  test('while script commands use another folder, the count is left as it was', async () => {
    await put('a.sh', script('Alpha'));
    const first = run();
    await first.inStep.start();
    assert.equal((await contents()).scripts, 1);
    await first.saver.stop();
    runs = runs.filter((each) => each.saver !== first.saver);
    first.scripts.stop();

    const elsewhere = path.join(base, 'bin');
    await mkdir(elsewhere, { mode: 0o700 });
    await put('b.sh', script('Beta'));
    const second = run(() => elsewhere);
    await second.inStep.start();
    assert.equal((await contents()).scripts, 1);
    assert.equal(second.saver.status().damaged, 0);
  });

  test('joined once only', () => {
    const first = run();
    assert.throws(
      () =>
        first.inStep.joinScripts({
          read: async () => null,
          ids: () => new Set(),
        }),
      /have joined/,
    );
  });
});
