// SPDX-License-Identifier: GPL-3.0-or-later
// The app quitting, or Stop being pressed, at the worst moment: the app's
// connection going while it asks for a run, while runs it started are under
// way or waiting, or while the core sends it a picture; and the core's own
// shutdown coming as a job finishes, or while a cancelled one still winds
// down. Quitting the app must never lose a job, and stopping the core must
// leave each job either finished with its file or cancelled without one.

import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import type { ToolJob } from '../../shared/tools';
import { UNDER_WAY_FILE } from '../../src/tools/queue';
import { Raw } from '../hostile/harness';
import {
  composeAt,
  GIF_BYTES,
  placeIn,
  runTool,
  serveAt,
  sleep,
  statusOf,
  until,
} from './harness';

let base = '';
before(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'olc-q-')));
});
after(() => rm(base, { recursive: true, force: true }));

let made = 0;
const fresh = () => path.join(base, `q${(made += 1)}`);

type Served = Awaited<ReturnType<typeof serveAt>>;

/** The app, connected and let in. */
async function appOf(served: Served): Promise<Raw> {
  const raw = await Raw.open(served.serving.file);
  const answer = await raw.hello({ client: 'app', dev: served.dev });
  assert.ok(answer?.result, JSON.stringify(answer?.error));
  return raw;
}

/** A token for `file`, as the app gets one for a file dropped on a page. */
async function tokenFor(raw: Raw, file: string): Promise<string> {
  const added = await raw.ask('sessions.addFile', {
    path: file,
    file: { name: path.basename(file), size: 6, type: 'video/mp4' },
  });
  return (added!.result as { token: string }).token;
}

/** The runs the core lists now. */
const jobsOf = (served: Served): ToolJob[] => served.core.local.tools.list();

/** The runs kept on disk, as the next start reads them. */
function keptRuns(userData: string): { job: ToolJob; outputs: string[] }[] {
  try {
    return JSON.parse(
      readFileSync(path.join(userData, 'tools', 'jobs.json'), 'utf8'),
    ) as { job: ToolJob; outputs: string[] }[];
  } catch {
    return [];
  }
}

describe('the app quitting', () => {
  let served: Served;
  let place: Awaited<ReturnType<typeof placeIn>>;
  before(async () => {
    place = await placeIn(fresh());
    served = await serveAt(place, base);
  });
  after(() => served.close());

  test('as it asks for a run: the run is made once, and finishes', async () => {
    for (const [round, leave] of [
      'end',
      'destroy',
      'end',
      'destroy',
      'end',
      'destroy',
    ].entries()) {
      const app = await appOf(served);
      const token = await tokenFor(app, place.input);
      const before = jobsOf(served).length;
      // The run asked for, and the app gone, with no wait for the answer.
      app.send({
        jsonrpc: '2.0',
        id: 1000 + round,
        method: 'tools.run',
        params: { toolId: 'quick', files: [{ token }], values: {} },
      });
      if (leave === 'end') app.socket.end();
      else app.socket.destroy();
      await app.closed;
      await until(() => jobsOf(served).length > before);
      await sleep(50);
      const made = jobsOf(served).slice(0, jobsOf(served).length - before);
      assert.equal(made.length, 1, `round ${round}`);
      await until(() => statusOf(served.core, made[0].id) === 'done');
      assert.equal(served.core.local.tools.outputsOf(made[0].id).length, 1);
    }
  });

  test('with runs under way and waiting: they go on and finish', async () => {
    const app = await appOf(served);
    const token = await tokenFor(app, place.input);
    const ids: string[] = [];
    // Two run at once; the third waits its turn.
    for (let n = 0; n < 3; n += 1) {
      const answer = await app.ask('tools.run', {
        toolId: 'finish',
        files: [{ token }],
        values: {},
      });
      ids.push(...(answer!.result as ToolJob[]).map((job) => job.id));
    }
    await until(() => served.work.waiting === 2);
    assert.equal(statusOf(served.core, ids[2]), 'queued');
    app.close();
    await app.closed;
    await until(() => served.serving.clients().length === 0);
    await sleep(100);
    for (const id of ids.slice(0, 2)) {
      assert.equal(statusOf(served.core, id), 'running');
    }
    assert.equal(statusOf(served.core, ids[2]), 'queued');
    // The connection's hold on them is let go; the person's runs go on.
    assert.equal(served.core.local.tools.ownerOf(ids[0])?.held, false);
    served.work.finish();
    await until(() => served.work.waiting === 1);
    served.work.finish();
    await until(() => ids.every((id) => statusOf(served.core, id) === 'done'));
    for (const id of ids) {
      const [output] = served.core.local.tools.outputsOf(id);
      assert.equal(readFileSync(output, 'utf8'), 'All of it.\n');
    }
  });

  test('while the core sends a picture: the core goes on, and the file is whole', async () => {
    const app = await appOf(served);
    const token = await tokenFor(app, place.input);
    const answer = await app.ask('tools.run', {
      toolId: 'gif',
      files: [{ token }],
      values: {},
    });
    const [job] = answer!.result as ToolJob[];
    await until(() => statusOf(served.core, job.id) === 'done');
    const [gif] = served.core.local.tools.outputsOf(job.id);
    app.close();

    // Gone at once, part way, and near the end.
    for (const after of [0, 64 * 1024, 4 * 1024 * 1024]) {
      const leaving = await appOf(served);
      const heard = leaving.heard.length;
      leaving.send({
        jsonrpc: '2.0',
        id: 77,
        method: 'jobs.gifBytes',
        params: { id: job.id },
      });
      if (after > 0) {
        await until(() => leaving.heard.length - heard >= after);
      }
      leaving.close();
      await leaving.closed;
    }
    await until(() => served.serving.clients().length === 0);

    // Another connection is answered in full.
    const next = await appOf(served);
    const heard = next.heard.length;
    const sent = await next.ask('jobs.gifBytes', { id: job.id });
    assert.equal((sent!.result as { size: number }).size, GIF_BYTES);
    await until(() => next.heard.length - heard >= GIF_BYTES);
    next.close();
    assert.equal(statSync(gif).size, GIF_BYTES);
    assert.ok(!served.lines.some((line) => /uncaught|unhandled/i.test(line)));
  });
});

describe('Stop pressed', () => {
  /** Ways Stop and a job's end may meet: in either order in one turn, or
   *  a turn apart. */
  const meetings: [string, (finish: () => void, stop: () => void) => void][] = [
    [
      'as the job ends',
      (finish, stop) => {
        finish();
        stop();
      },
    ],
    [
      'just before it ends',
      (finish, stop) => {
        stop();
        finish();
      },
    ],
    [
      'just after it ends',
      (finish, stop) => {
        finish();
        setImmediate(stop);
      },
    ],
    [
      'a moment after it ends',
      (finish, stop) => {
        finish();
        setTimeout(stop, 5);
      },
    ],
  ];

  for (const [when, meet] of meetings) {
    test(`${when}: the job is kept done with its file, or cancelled without one`, async () => {
      const place = await placeIn(fresh());
      const { core, work } = composeAt(place);
      core.start();
      const job = runTool(core, place, 'finish');
      await until(() => work.waiting === 1);
      let stopped!: Promise<void>;
      meet(
        () => work.finish(),
        () => {
          stopped = core.shutdown();
        },
      );
      await until(() => stopped !== undefined);
      await stopped;

      const output = path.join(place.saveDir, 'talk.txt');
      const kept = keptRuns(place.userData).find(
        (run) => run.job.id === job.id,
      );
      if (kept?.job.status === 'done') {
        assert.deepEqual(kept.outputs, [output]);
        assert.equal(readFileSync(output, 'utf8'), 'All of it.\n');
      } else {
        assert.equal(kept?.job.status, 'cancelled');
        assert.ok(!existsSync(output), 'no file of a cancelled job is left');
      }
      assert.ok(
        !existsSync(path.join(place.userData, 'tools', UNDER_WAY_FILE)),
      );
    });
  }

  test('while a cancelled run winds down: its half file is gone before the core ends', async () => {
    const place = await placeIn(fresh());
    const { core, work } = composeAt(place);
    core.start();
    // A program that takes a while to stop once asked, as FFmpeg may.
    work.stopMs = 300;
    let half = '';
    work.onHalf = (file) => (half = file);
    const job = runTool(core, place, 'half');
    await until(() => half !== '');
    await core.shutdown();
    assert.ok(!existsSync(half));
    const kept = keptRuns(place.userData).find((run) => run.job.id === job.id);
    assert.equal(kept?.job.status, 'cancelled');
  });
});
