// SPDX-License-Identifier: GPL-3.0-or-later
// A tool's preview over a real socket, from a core put together for real:
// one asked for in pieces comes back byte for byte whatever its size, one
// asked for as older clients do is answered as it always was, and whatever
// becomes of a preview, its file never stays in the previews' folder.

import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, realpath, rm, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';

import { connect, type CoreClient } from '../src/client/client';
import { PIECE_BYTES, PREVIEW_MAX_BYTES } from '../src/methods/jobs';
import { type Place, placeIn, serveAt, until } from './crash/harness';

const GONE = /^This preview is no longer there\. Make it again\.$/;

let base = '';
let place: Place;
let served: Awaited<ReturnType<typeof serveAt>>;
const clients: CoreClient[] = [];

before(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'olc-p-')));
  place = await placeIn(path.join(base, 'p'));
  served = await serveAt(place, base);
});
after(async () => {
  for (const client of clients) client.close();
  await served.close();
  await rm(base, { recursive: true, force: true });
});

/** The app, connected and let in, with a token for the file it previews. */
async function appOf(core = served, from = place) {
  const client = await connect(
    core.serving.file,
    {
      client: 'app',
      version: '1.0.0',
      build: 'development',
      dev: core.dev,
    },
    { verifyServer: () => true, reconnect: false },
  );
  clients.push(client);
  const { token } = (await client.call('sessions.addFile', {
    path: from.input,
    file: { name: path.basename(from.input), size: 6, type: 'video/mp4' },
  })) as { token: string };
  /** Asks for a preview, in pieces unless said. */
  const make = (id: string, more: Record<string, unknown> = { pieces: true }) =>
    client.call('jobs.makePreview', {
      id,
      toolId: 'look',
      media: { source: 'file', token },
      values: {},
      ...more,
    });
  const piece = async (id: string, start?: number) => {
    const { result, bytes } = await client.call(
      'jobs.previewBytes',
      { id, ...(start !== undefined && { start }) },
      { binary: true },
    );
    return {
      ...(result as { size: number; start: number; length: number }),
      bytes: bytes!,
    };
  };
  return { client, make, piece };
}

/** The files in the previews' folder now. */
const left = (of = place) => {
  const dir = path.join(of.userData, 'previews');
  return existsSync(dir) ? readdirSync(dir) : [];
};

/** Has the tool's next previews be `bytes`. */
const showing = (bytes: Uint8Array) => {
  served.work.look = async (context) => {
    context.note('As it would be.');
    await writeFile(context.outputPath('', 'png'), bytes);
  };
};

/** Has the tool's next previews go on until they are stopped, with half a
 *  file written; says once one has. */
const waiting = () => {
  let started = false;
  served.work.look = async (context) => {
    await writeFile(context.outputPath('', 'png'), 'Half.');
    started = true;
    await new Promise<void>((resolve) =>
      context.signal.addEventListener('abort', () => resolve(), { once: true }),
    );
  };
  return () => started;
};

beforeEach(() => showing(Buffer.from('A picture.')));

describe('a preview asked for in pieces', () => {
  test('of many megabytes arrives byte for byte, and its file goes', async () => {
    const app = await appOf();
    const whole = randomBytes(2 * PIECE_BYTES + 12_345);
    showing(whole);
    const id = randomUUID();
    assert.deepEqual(await app.make(id), {
      size: whole.length,
      note: 'As it would be.',
    });
    const got: Buffer[] = [];
    for (let start = 0; start < whole.length;) {
      assert.equal(left().length, 1);
      const { size, start: from, length, bytes } = await app.piece(id, start);
      assert.equal(size, whole.length);
      assert.equal(from, start);
      assert.equal(bytes.length, length);
      got.push(bytes);
      start += length;
    }
    assert.equal(got.length, 3);
    assert.ok(Buffer.concat(got).equals(whole));
    assert.deepEqual(left(), []);
    await assert.rejects(app.piece(id), { message: GONE });
  });

  test('is one piece from the start when it is small, and may be empty', async () => {
    const app = await appOf();
    const id = randomUUID();
    await app.make(id);
    assert.equal((await app.piece(id)).bytes.toString(), 'A picture.');
    assert.deepEqual(left(), []);

    showing(new Uint8Array());
    assert.equal(((await app.make(id)) as { size: number }).size, 0);
    assert.equal((await app.piece(id)).bytes.length, 0);
    assert.deepEqual(left(), []);
  });

  test('is only for the client that made it', async () => {
    const app = await appOf();
    const other = await appOf();
    const id = randomUUID();
    await app.make(id);
    await assert.rejects(other.piece(id), { message: GONE });
    // Nor can another cancel it.
    await other.client.call('jobs.cancelPreview', { id });
    assert.equal((await app.piece(id)).bytes.toString(), 'A picture.');
  });

  test('is deleted when it is cancelled, made or not', async () => {
    const app = await appOf();
    const id = randomUUID();
    await app.make(id);
    assert.equal(left().length, 1);
    await app.client.call('jobs.cancelPreview', { id });
    assert.deepEqual(left(), []);
    await assert.rejects(app.piece(id), { message: GONE });

    const started = waiting();
    const making = assert.rejects(app.make(id), { message: 'Cancelled' });
    await until(started);
    assert.equal(left().length, 1);
    await app.client.call('jobs.cancelPreview', { id });
    await making;
    assert.deepEqual(left(), []);
  });

  test('is deleted when another of the same id replaces it', async () => {
    const app = await appOf();
    const id = randomUUID();
    await app.make(id);
    const [first] = left();
    showing(Buffer.from('Another.'));
    await app.make(id);
    assert.equal(left().length, 1);
    assert.notEqual(left()[0], first);
    assert.equal((await app.piece(id)).bytes.toString(), 'Another.');
    assert.deepEqual(left(), []);

    // One still being made stops for the next.
    const started = waiting();
    const making = assert.rejects(app.make(id), { message: 'Cancelled' });
    await until(started);
    showing(Buffer.from('The last.'));
    await app.make(id);
    await making;
    assert.equal(left().length, 1);
    assert.equal((await app.piece(id)).bytes.toString(), 'The last.');
    assert.deepEqual(left(), []);
  });

  test('is deleted when its client goes, before, during and after it is made', async () => {
    // Made, and never fetched.
    const unfetched = await appOf();
    await unfetched.make(randomUUID());
    assert.equal(left().length, 1);
    unfetched.client.close();
    await until(() => left().length === 0);

    // Part fetched.
    const partly = await appOf();
    showing(randomBytes(PIECE_BYTES + 1));
    const id = randomUUID();
    await partly.make(id);
    await partly.piece(id, 0);
    assert.equal(left().length, 1);
    partly.client.close();
    await until(() => left().length === 0);

    // Still being made.
    const making = await appOf();
    const started = waiting();
    const asked = assert.rejects(making.make(randomUUID()));
    await until(started);
    assert.equal(left().length, 1);
    making.client.close();
    await asked;
    await until(() => left().length === 0);
  });

  test('is refused in plain words when it is far too large', async () => {
    const app = await appOf();
    served.work.look = async (context) => {
      // Sparse: its size without its bytes.
      const file = context.outputPath('', 'png');
      await writeFile(file, '');
      await truncate(file, PREVIEW_MAX_BYTES + 1);
    };
    for (const more of [{ pieces: true }, {}]) {
      await assert.rejects(app.make(randomUUID(), more), {
        message: 'This preview is too large to show.',
      });
      assert.deepEqual(left(), []);
    }
  });
});

describe('a preview asked for as older clients do', () => {
  test('is answered with its bytes in the answer, as before', async () => {
    const app = await appOf();
    showing(Buffer.from('GIF'));
    const id = randomUUID();
    assert.deepEqual(await app.make(id, {}), {
      bytes: { 0: 71, 1: 73, 2: 70 },
      size: 3,
      note: 'As it would be.',
    });
    assert.deepEqual(left(), []);
    // There is nothing left to fetch.
    await assert.rejects(app.piece(id), { message: GONE });
  });

  test('is refused as before when it doesn’t fit', async () => {
    const app = await appOf();
    showing(randomBytes(300_000));
    await assert.rejects(app.make(randomUUID(), {}), {
      message: 'The answer was too large to send.',
    });
    assert.deepEqual(left(), []);
  });
});

test('a core that stops leaves no preview behind', async () => {
  const there = await placeIn(path.join(base, 's'));
  const stopping = await serveAt(there, await mkdtemp(path.join(base, 't')));
  const app = await appOf(stopping, there);
  await app.make(randomUUID());
  assert.equal(left(there).length, 1);
  // Its own shutdown deletes it, with the client still connected.
  await stopping.core.shutdown();
  assert.deepEqual(left(there), []);
  await stopping.close();
});
