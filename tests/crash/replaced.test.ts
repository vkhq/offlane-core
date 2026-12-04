// SPDX-License-Identifier: GPL-3.0-or-later
// The app replaced under a running core, and two apps starting together.
//
// A new version of the app put in place makes the core suspend what can
// resume (downloads, installs), stop, and start again from the new bundle
// (see lifecycle/bundle.ts). The core that goes must hand over a whole
// download list and write nothing after it; the one that comes must carry
// each download on.
//
// Two apps starting together each start a core. Exactly one takes the
// socket; any other must stop without touching what the one that runs is
// using: its socket, its secret, or the results its runs are writing.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import type { Job } from '../../shared/types';
import { DownloadManager, type ManagerDeps } from '../../src/downloads/manager';
import { setDemo } from '../../src/engine/demo';
import { DEV_SECRET_FILE } from '../../src/serve';
import { Raw } from '../hostile/harness';
import {
  composeAt,
  halfWritten,
  placeIn,
  sleep,
  startChild,
  until,
} from './harness';

let base = '';
before(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'olc-r-')));
});
after(() => rm(base, { recursive: true, force: true }));

let made = 0;
const fresh = () => path.join(base, `r${(made += 1)}`);

/** Has `manager` look for yt-dlp nowhere, which a demo link never runs. */
function givenNoYtDlp(manager: DownloadManager, dir: string) {
  (manager as unknown as { deps: ManagerDeps }).deps.getBinaries = () => ({
    ytdlp: path.join(dir, 'no-yt-dlp'),
    ffmpegDir: null,
    ffmpeg: null,
    pathDirs: [],
  });
}

describe('the app replaced while the core writes the download list', () => {
  before(() => setDemo(true));
  after(() => setDemo(false));

  test('the list is handed over whole, nothing writes it after, and the download carries on', async () => {
    const place = await placeIn(fresh());
    const { core } = composeAt(place);
    const { manager } = core.local;
    // yt-dlp isn't turned on here, and a demo link needs none: the manager
    // is given a stand-in, as Download Video's own tests give it.
    givenNoYtDlp(manager, place.dir);
    const [job] = manager.enqueue([
      { url: 'https://demo.test/video', quality: 'best', subtitles: false },
    ]);
    // Downloading, with its progress changing the list many times a second.
    await until(() => manager.get(job.id)?.status === 'downloading');
    await sleep(300);

    // What the bundle's watch does once it sees the new version: what can
    // resume is suspended, then the core stops, to start from the new one.
    await core.work.suspendResumable();
    await core.shutdown();
    const file = path.join(place.userData, 'downloads', 'jobs.json');
    const handed = readFileSync(file, 'utf8');
    const at = statSync(file).mtimeMs;
    const listed = (JSON.parse(handed) as Job[]).find(
      (one) => one.id === job.id,
    );
    assert.equal(listed?.status, 'queued');

    // Longer than the list's own wait before it writes: nothing more comes.
    await sleep(1300);
    assert.equal(readFileSync(file, 'utf8'), handed);
    assert.equal(statSync(file).mtimeMs, at);
    assert.deepEqual(await halfWritten(place.userData), []);

    const again = composeAt(place).core;
    givenNoYtDlp(again.local.manager, place.dir);
    assert.equal(again.local.manager.get(job.id)?.status, 'queued');
    again.start();
    await until(() =>
      ['probing', 'downloading'].includes(
        again.local.manager.get(job.id)?.status ?? '',
      ),
    );
    await again.shutdown();
    assert.equal(
      (JSON.parse(readFileSync(file, 'utf8')) as Job[]).find(
        (one) => one.id === job.id,
      )?.status,
      'queued',
    );
  });
});

describe('two apps starting together', () => {
  test('one core serves, the others stop and leave it whole', async () => {
    const place = await placeIn(fresh());
    // More than two, so the moments each puts itself together overlap.
    const startAt = Date.now() + 4000;
    const children = [1, 2, 3, 4, 5].map(() =>
      startChild('serve', { place, tmpdir: base, startAt }),
    );
    try {
      const told = () =>
        children
          .map((child) => `${JSON.stringify(child.said)} ${child.errors}`)
          .join('\n');
      const decided = (child: (typeof children)[number]) =>
        child.said.some((line) =>
          ['serving', 'refused'].includes(String(line.at)),
        );
      await until(() => {
        // One that ended without either couldn't even start: two apps
        // starting together must never cost a core that.
        const failed = children.find(
          (child) => child.process.exitCode !== null && !decided(child),
        );
        if (failed) throw new Error('A core failed to start.');
        return children.every(decided);
      }, 60_000).catch((error: unknown) => {
        throw new Error(`${String(error)}\n${told()}`);
      });
      const serving = children.filter((child) =>
        child.said.some((line) => line.at === 'serving'),
      );
      assert.equal(serving.length, 1, children.map((c) => c.errors).join('\n'));
      const [winner] = serving;
      const losers = children.filter((child) => child !== winner);
      // Every other has stopped, of its own accord.
      await Promise.all(
        losers.map(
          (child) =>
            new Promise<void>((resolve) => {
              if (child.process.exitCode !== null) resolve();
              else child.process.once('exit', () => resolve());
            }),
        ),
      );
      for (const child of losers) assert.equal(child.process.exitCode, 0);
      await sleep(200);
      assert.ok(!winner.said.some((line) => line.at === 'lost'));

      // The one serving is reached with the secret it wrote, and works.
      const file = String(
        winner.said.find((line) => line.at === 'serving')?.file,
      );
      assert.ok(existsSync(file));
      const dev = readFileSync(
        path.join(path.dirname(file), DEV_SECRET_FILE),
      ).toString('hex');
      const app = await Raw.open(file);
      const hello = await app.hello({ client: 'app', dev });
      assert.ok(hello?.result, JSON.stringify(hello?.error));
      const added = await app.ask('sessions.addFile', {
        path: place.input,
        file: { name: 'talk.mp4', size: 6, type: 'video/mp4' },
      });
      const { token } = added!.result as { token: string };
      const ran = await app.ask('tools.run', {
        toolId: 'quick',
        files: [{ token }],
        values: {},
      });
      assert.ok(ran?.result, JSON.stringify(ran?.error));
      await until(() => existsSync(path.join(place.saveDir, 'talk.txt')));
      app.close();
    } finally {
      await Promise.all(children.map((child) => child.kill()));
    }
  });

  test('a core that stops for another never deletes what that one’s run is writing', async () => {
    const place = await placeIn(fresh());
    const first = startChild('run', { place });
    const half = String((await first.heard('half')).file);
    // A second core put together over the same folder while the first runs,
    // that then finds the first serving and stops, as runCore does.
    const { core } = composeAt(place);
    await core.shutdown();
    assert.ok(existsSync(half), 'the running core’s file is untouched');
    await first.kill();
  });
});
