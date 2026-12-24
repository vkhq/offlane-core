// SPDX-License-Identifier: GPL-3.0-or-later
// The last writes as the core quits: waited for together, never for longer
// than the limit, and one that fails holds back none of the others.
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { AgendaStore } from '../../src/agenda/store';
import { CaptureStore } from '../../src/capture/store';
import { LauncherDatabase } from '../../src/launcher/database';
import { PROJECTS_FILE } from '../../src/launcher/db';
import { ProjectStore } from '../../src/projects/store';
import { finishWrites, lastWrite } from '../../src/storage/lastWrites';

let dir = '';
before(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'last-writes-')));
});
after(() => rm(dir, { recursive: true, force: true }));

const turn = () => new Promise((resolve) => setImmediate(resolve));

describe('waiting for the last writes', () => {
  test('all are waited for, and none is named once done', async () => {
    const done: string[] = [];
    const write = (name: string) => async () => {
      await turn();
      done.push(name);
    };
    const left = await finishWrites({ a: write('a'), b: write('b') }, 5_000);
    assert.deepEqual(left, []);
    assert.deepEqual(done.sort(), ['a', 'b']);
  });

  test('one that hangs is given up on at the limit, and named', async () => {
    let done = false;
    const left = await finishWrites(
      {
        stuck: () => new Promise(() => {}),
        fine: async () => void (done = true),
      },
      50,
    );
    assert.deepEqual(left, ['stuck']);
    assert.equal(done, true);
  });

  test('one that fails, at once or later, holds back none', async (t) => {
    const logged = t.mock.method(console, 'error', () => {});
    const left = await finishWrites(
      {
        thrown: () => {
          throw new Error('no');
        },
        rejected: async () => {
          throw new Error('no');
        },
        fine: async () => {},
      },
      5_000,
    );
    assert.deepEqual(left, []);
    assert.equal(logged.mock.callCount(), 2);
  });

  test('a write added while the last is waited for is waited for too', async () => {
    let queue: Promise<unknown> = turn().then(() => {
      queue = turn().then(() => (second = true));
    });
    let second = false;
    await lastWrite(() => queue);
    assert.equal(second, true);
  });

  test('a write that failed is over', async () => {
    const queue = Promise.reject(new Error('full'));
    await lastWrite(() => queue);
  });
});

describe('stores asked just before', () => {
  test('are whole on disk, with nothing half-written beside them', async () => {
    const agendaFile = path.join(dir, 'agenda.json');
    const agenda = new AgendaStore(agendaFile);
    const captures = new CaptureStore(path.join(dir, 'captures'));
    const launcher = path.join(dir, 'launcher');
    const projects = new ProjectStore({
      dir: launcher,
      database: new LauncherDatabase({
        dir: launcher,
        sealer: {
          encrypt: async (text) => Buffer.from(text).reverse(),
          decrypt: async (data) => Buffer.from(data).reverse().toString(),
        },
      }),
    });
    await agenda.choice();
    await captures.load();
    // Asked for, and not waited for.
    const asked = [
      agenda.setChoice(['work']),
      captures.setOptions(await captures.options()),
      projects.allowBrowser('com.apple.Safari', true),
    ];
    // Each has begun its write by the next turn.
    await turn();
    const left = await finishWrites(
      {
        agenda: () => agenda.written(),
        captures: () => captures.written(),
        projects: () => projects.written(),
      },
      10_000,
    );
    assert.deepEqual(left, []);
    assert.deepEqual(JSON.parse(await readFile(agendaFile, 'utf8')), {
      v: 1,
      calendars: ['work'],
    });
    const names = [
      ...(await readdir(dir)),
      ...(await readdir(path.join(dir, 'captures'))),
      ...(await readdir(launcher)),
    ];
    assert.ok(names.includes('captures.json'));
    assert.ok(names.includes(PROJECTS_FILE));
    assert.deepEqual(
      names.filter((name) => name.endsWith('.tmp')),
      [],
    );
    await Promise.all(asked);
  });
});
