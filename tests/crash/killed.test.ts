// SPDX-License-Identifier: GPL-3.0-or-later
// The core killed outright (SIGKILL: no shutdown of its own runs) in the
// middle of its work: a tool's run, a download, a toolkit install, a History
// save, a connected app being added. Each is a real process, killed while it
// writes; then the core is put together again over the same folder, as it is
// started again after a crash. None may leave a half-written file where the
// person or the core would read it, and no job may be lost that a crash of
// the app's own process would not lose today.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, describe, test } from 'node:test';

import { DownloadManager } from '../../src/downloads/manager';
import { GrantStore } from '../../src/grants/store';
import { defaultSettings } from '../../src/storage/settings';
import { SessionStore } from '../../src/storage/sessions';
import type { ReleaseOverlay } from '../../src/toolkits/catalog';
import { Toolkits } from '../../src/toolkits/service';
import { ToolkitStore } from '../../src/toolkits/store';
import { UNDER_WAY_FILE } from '../../src/tools/queue';
import {
  composeAt,
  halfWritten,
  placeIn,
  sleep,
  startChild,
  statusOf,
  until,
} from './harness';

let base = '';
before(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'olc-k-')));
});
after(() => rm(base, { recursive: true, force: true }));

let made = 0;
const fresh = () => path.join(base, `k${(made += 1)}`);

/** A pause of up to `ms`, different each time, so each kill lands at
 *  another point of the work. */
const somewhen = (ms: number) => sleep(Math.floor(Math.random() * ms));

describe('the core killed mid-run', () => {
  test('a half-made result is deleted at the next start, and a finished one kept', async () => {
    const place = await placeIn(fresh());
    const child = startChild('run', { place });
    const done = await child.heard('done');
    const half = String((await child.heard('half')).file);
    await child.kill();
    // Killed, nothing deleted it: the person would find half a video.
    assert.ok(existsSync(half));
    const [kept] = done.outputs as string[];
    assert.ok(existsSync(kept));

    const { core } = composeAt(place);
    // Put together, not yet the one core: nothing is touched.
    assert.ok(existsSync(half));
    core.start();
    assert.ok(!existsSync(half), 'the half-made result is gone');
    assert.ok(existsSync(kept), 'the finished result stays');
    assert.equal(statusOf(core, String(done.id)), 'done');
    assert.deepEqual(core.local.tools.outputsOf(String(done.id)), [kept]);
    // As today, a run under way when the process ended isn't kept.
    assert.equal(
      statusOf(core, String((await child.heard('half')).id)),
      undefined,
    );
    assert.ok(!existsSync(path.join(place.userData, 'tools', UNDER_WAY_FILE)));
    assert.deepEqual(await halfWritten(place.dir), []);
    await core.shutdown();
  });

  test('a run that made a folder: its pages and the folder go', async () => {
    const place = await placeIn(fresh());
    const child = startChild('pages', { place });
    const folder = String((await child.heard('half')).file);
    await child.kill();
    assert.equal(readdirSync(folder).length, 3);

    const { core } = composeAt(place);
    core.start();
    assert.ok(!existsSync(folder));
    await core.shutdown();
  });

  test('what the person put in a half-made result’s place since is theirs, and stays', async () => {
    const place = await placeIn(fresh());
    const child = startChild('run', { place });
    const half = String((await child.heard('half')).file);
    await child.kill();
    // A copy of an older file of theirs, keeping its time, as Finder does.
    writeFileSync(half, 'mine\n');
    const old = new Date('2020-01-01T00:00:00Z');
    utimesSync(half, old, old);

    const { core } = composeAt(place);
    core.start();
    assert.equal(readFileSync(half, 'utf8'), 'mine\n');
    await core.shutdown();
  });

  test('a link put in a half-made result’s place is not followed', async () => {
    const place = await placeIn(fresh());
    const child = startChild('run', { place });
    const half = String((await child.heard('half')).file);
    await child.kill();
    const elsewhere = path.join(place.dir, 'diary.txt');
    writeFileSync(elsewhere, 'mine\n');
    await rm(half);
    symlinkSync(elsewhere, half);

    const { core } = composeAt(place);
    core.start();
    assert.equal(readFileSync(elsewhere, 'utf8'), 'mine\n');
    await core.shutdown();
  });

  test('a link put in the place of the folder the result was in is not followed', async () => {
    const place = await placeIn(fresh());
    const child = startChild('run', { place });
    const half = String((await child.heard('half')).file);
    await child.kill();
    // The save folder moved away, and a link to another put in its place,
    // holding a new file of the person's with the same name.
    const other = path.join(place.dir, 'Documents');
    mkdirSync(other);
    const theirs = path.join(other, path.basename(half));
    writeFileSync(theirs, 'mine\n');
    await rm(place.saveDir, { recursive: true });
    symlinkSync(other, place.saveDir);

    const { core } = composeAt(place);
    core.start();
    assert.equal(readFileSync(theirs, 'utf8'), 'mine\n');
    await core.shutdown();
  });

  test('a run started before the core’s work starts keeps what it is writing', async () => {
    const place = await placeIn(fresh());
    const child = startChild('run', { place });
    const half = String((await child.heard('half')).file);
    await child.kill();

    const { core, work } = composeAt(place);
    let writing = '';
    work.onHalf = (file) => (writing = file);
    const [job] = core.local.tools.run('half', {
      files: [place.input],
      links: [],
      values: {},
    });
    await until(() => writing !== '');
    core.start();
    assert.ok(!existsSync(half), 'the old half is gone');
    assert.ok(existsSync(writing), 'the run under way keeps its file');
    core.local.tools.cancel(job.id);
    await until(() => statusOf(core, job.id) === 'cancelled');
    assert.ok(!existsSync(writing));
    await core.shutdown();
  });
});

describe('the core killed mid-download', () => {
  test('the download is listed again, queued to carry on from its .part files', async () => {
    for (let round = 0; round < 3; round += 1) {
      const dir = fresh();
      const workDir = path.join(dir, 'downloads');
      const saveDir = path.join(dir, 'Saved');
      const child = startChild('download', { workDir, saveDir });
      const { id } = await child.heard('downloading');
      await somewhen(1500);
      await child.kill();

      // The list is whole, whenever the kill came.
      const listed = JSON.parse(
        readFileSync(path.join(workDir, 'jobs.json'), 'utf8'),
      ) as { id: string }[];
      assert.ok(listed.some((job) => job.id === id));
      const manager = new DownloadManager({
        getBinaries: () => {
          throw new Error('Not started here.');
        },
        getSettings: () => defaultSettings(saveDir),
        workDir,
      });
      const job = manager.get(String(id));
      assert.equal(job?.status, 'queued');
      assert.equal(job?.progress, undefined);
    }
  });
});

const zipAvailable = spawnSync('zip', ['-v']).status === 0;

describe(
  'the core killed mid-toolkit-install',
  { skip: !zipAvailable && 'needs zip' },
  () => {
    let server: http.Server;
    let url = '';
    let zip = Buffer.alloc(0);
    /** Whether answers stop half way and hold. */
    let holding = true;
    let requested = 0;

    before(async () => {
      const dir = path.join(base, 'served');
      const bin = path.join(dir, 'bin');
      mkdirSync(bin, { recursive: true });
      writeFileSync(
        path.join(bin, 'ffmpeg'),
        '#!/bin/sh\necho "configuration: --enable-gpl"\n',
        { mode: 0o755 },
      );
      writeFileSync(
        path.join(bin, 'ffprobe'),
        '#!/bin/sh\necho "ffprobe version 9.9.9 Copyright (c) the FFmpeg developers"\n',
        { mode: 0o755 },
      );
      // Padding, so half of it is something.
      writeFileSync(path.join(bin, 'notes.txt'), 'x'.repeat(256 * 1024));
      const made = spawnSync(
        'zip',
        ['-q0r', path.join(dir, 'media.zip'), 'bin'],
        {
          cwd: dir,
        },
      );
      assert.equal(made.status, 0);
      zip = readFileSync(path.join(dir, 'media.zip'));
      server = http.createServer((_request, response) => {
        requested += 1;
        response.writeHead(200, { 'content-length': zip.length });
        if (holding) response.write(zip.subarray(0, zip.length >> 1));
        else response.end(zip);
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/media.zip`;
    });
    after(() => {
      server.closeAllConnections();
      server.close();
    });

    const overlay = (): ReleaseOverlay => ({
      media: {
        gpl: {
          'test-target': {
            version: '9.9.9',
            host: 'localhost',
            archives: [
              {
                url,
                sha256: createHash('sha256').update(zip).digest('hex'),
                size: zip.length,
                pick: [{ name: 'ffmpeg' }, { name: 'ffprobe' }],
              },
            ],
            binaries: { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
            checks: [
              {
                binary: 'ffmpeg',
                args: ['-buildconf'],
                expect: '--enable-gpl',
              },
              {
                binary: 'ffprobe',
                args: ['-version'],
                expect: '^ffprobe version',
              },
            ],
          },
        },
      },
    });

    /** The toolkits over `root`, offering the served build. */
    const toolkitsAt = (root: string) =>
      new Toolkits({
        store: new ToolkitStore(root),
        target: 'test-target',
        overlays: [overlay()],
      });

    /** Resumes what was cut off over `root`, and checks it ends installed
     *  and tidy. */
    async function resumes(root: string) {
      holding = false;
      const toolkits = toolkitsAt(root);
      await toolkits.resumeInterrupted();
      // Installed, and done with: its marker and its staging folder are
      // taken away as the install ends, just after it is in use.
      const staging = () =>
        readdirSync(path.join(root, 'media')).filter((name) =>
          name.startsWith('.staging-'),
        );
      await until(
        () =>
          toolkits.store.installed('media')?.variant === 'gpl' &&
          !existsSync(path.join(root, '.resume-media')) &&
          staging().length === 0,
      );
      const left = readdirSync(path.join(root, 'media'));
      // One build, and its pointer: no build of an earlier try is left.
      assert.equal(left.filter((name) => name !== 'current.json').length, 1);
      assert.deepEqual(await halfWritten(root), []);
    }

    test('killed while downloading: nothing half installed, and it starts again', async () => {
      holding = true;
      const root = path.join(fresh(), 'toolkits');
      const before = requested;
      const child = startChild('toolkit', { root, overlay: overlay() });
      await child.heard('installing');
      await until(() => requested > before);
      await sleep(50);
      await child.kill();

      const store = new ToolkitStore(root);
      assert.equal(store.installed('media'), null);
      assert.equal(
        readFileSync(path.join(root, '.resume-media'), 'utf8'),
        'gpl',
      );
      await resumes(root);
    });

    test('killed as its marker was written: the cut-off marker and staging go', async () => {
      const root = path.join(fresh(), 'toolkits');
      mkdirSync(path.join(root, 'media', '.staging-1234'), { recursive: true });
      writeFileSync(path.join(root, '.resume-media.1234.tmp'), 'gp');
      await toolkitsAt(root).resumeInterrupted();
      assert.deepEqual(await halfWritten(root), []);
      assert.ok(!existsSync(path.join(root, '.resume-media')));
      assert.equal(new ToolkitStore(root).installed('media'), null);
    });

    test('killed at any point of an install: never half installed, resumed once noted', async () => {
      for (let round = 0; round < 4; round += 1) {
        holding = false;
        const root = path.join(fresh(), 'toolkits');
        const child = startChild('toolkit', { root, overlay: overlay() });
        await child.heard('installing');
        await somewhen(250);
        await child.kill();
        // Either installed whole, or not at all.
        const found = new ToolkitStore(root).installed('media');
        assert.ok(found === null || found.variant === 'gpl');
        if (found) continue;
        if (existsSync(path.join(root, '.resume-media'))) {
          await resumes(root);
          continue;
        }
        // Killed before the install had noted it would resume: as when the
        // app's own process was killed then, it isn't started again, and
        // nothing it began is left.
        await toolkitsAt(root).resumeInterrupted();
        assert.equal(new ToolkitStore(root).installed('media'), null);
        assert.deepEqual(await halfWritten(root), []);
      }
    });
  },
);

describe('the core killed mid-History-save', () => {
  test('the database is whole and holds every session saved', async () => {
    for (let round = 0; round < 3; round += 1) {
      const file = path.join(fresh(), 'sessions.db');
      const child = startChild('history', { file });
      await until(() => child.said.length >= 20);
      await somewhen(30);
      await child.kill();
      const saved = child.said.filter((line) => line.at === 'saved');
      const last = Number(saved.at(-1)?.n);

      const db = new DatabaseSync(file);
      assert.equal(
        db.prepare('PRAGMA integrity_check').get()?.integrity_check,
        'ok',
      );
      db.close();
      const store = new SessionStore(file);
      assert.ok(store.list(100_000).length >= last);
      for (let n = 1; n <= last; n += 1) {
        assert.ok(store.get(`session-${n}`)?.state, `session ${n}`);
      }
      store.close();
    }
  });
});

describe('the core killed mid-grant-write', () => {
  test('the grants file is whole, every app added is there, and the next change saves', async () => {
    for (let round = 0; round < 3; round += 1) {
      const dir = fresh();
      const folder = path.join(dir, 'Movies');
      mkdirSync(folder, { recursive: true });
      const file = path.join(dir, 'core', 'grants.json');
      const child = startChild('grants', { file, folder });
      await until(() => child.said.length >= 10);
      await somewhen(20);
      await child.kill();
      const added = child.said
        .filter((line) => line.at === 'created')
        .map((line) => String(line.id));

      const logs: string[] = [];
      const store = new GrantStore({
        file,
        knownTool: () => true,
        sweepMs: 0,
        log: (line) => logs.push(line),
      });
      // Never set aside as damaged: that would cut off every app.
      assert.deepEqual(logs, []);
      const ids = store.list().map((grant) => grant.id);
      for (const id of added) assert.ok(ids.includes(id), id);
      store.create(
        store.parseDraft({
          name: 'One More',
          tools: ['transcribe'],
          folders: [folder],
        }),
      );
      assert.equal(store.list().length, ids.length + 1);
      assert.deepEqual(
        readdirSync(path.dirname(file)).filter(
          (name) => name !== 'grants.json',
        ),
        [],
      );
      store.close();
    }
  });
});
