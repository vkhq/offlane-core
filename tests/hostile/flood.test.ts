// SPDX-License-Identifier: GPL-3.0-or-later
// Clients that try to wear the core down: ten thousand calls a second, a
// hundred connections at once, a process that keeps failing its hello, and
// one that asks and asks but never reads what it is sent. Each is held to
// its limits while the person's app is still served at once, and nothing
// the flood does grows without end in the core's memory or its audit log.

import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { after, before, describe, test } from 'node:test';

import {
  asAiApp,
  asApp,
  asCli,
  auditOf,
  frame,
  grantFor,
  hostileBase,
  Raw,
  type Served,
  serveHostile,
  sleep,
  stillServes,
  until,
} from './harness';

let base = '';
const cores: Served[] = [];

before(async () => {
  base = await hostileBase();
});
after(async () => {
  for (const served of cores) await served.close();
  await rm(base, { recursive: true, force: true });
});

async function core(options: { maxUnsentBytes?: number } = {}) {
  const served = await serveHostile(base, options);
  cores.push(served);
  return served;
}

/**
 * How long the person's app waits for an answer, at best of a few tries:
 * the whole suite runs at once, so one slow try says little.
 */
async function appWait(served: Served): Promise<number> {
  const app = await asApp(served);
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 5; i += 1) {
    const start = performance.now();
    const answer = await app.ask('catalog.list');
    assert.ok(answer?.result);
    best = Math.min(best, performance.now() - start);
  }
  app.close();
  return best;
}

/** Many calls in one write, as fast as the socket takes them. */
const burst = (count: number, method: string, firstId = 1) =>
  Buffer.concat(
    Array.from({ length: count }, (_, i) =>
      frame(JSON.stringify({ jsonrpc: '2.0', id: firstId + i, method })),
    ),
  );

describe('flooding the core', { timeout: 120_000 }, () => {
  test('ten thousand calls a second from an AI app’s key are held to its allowance', async () => {
    const served = await core();
    const { grant, key } = grantFor(served, { name: 'Flood' });
    const cli = await asCli(served, key);
    const count = 10_000;
    const started = performance.now();
    cli.write(burst(count, 'catalog.list', 1_001));
    // Every call is answered, at once: none is queued for later.
    await until(() => cli.received.length >= count + 2, 30_000);
    const answers = cli.received.filter(
      (one) =>
        typeof one.id === 'number' && one.id > 1_000 && one.id <= 1_000 + count,
    );
    assert.equal(answers.length, count);
    const ran = answers.filter((one) => one.result !== undefined).length;
    const tooFast = answers.filter((one) => one.error?.code === -32004).length;
    const seconds = (performance.now() - started) / 1000;
    // No more than the burst and what refills while the flood lasts.
    assert.ok(ran <= 60 + Math.ceil(seconds * 30) + 1, `${ran} ran`);
    assert.equal(ran + tooFast, count);

    // The same over MCP, counting every line it sends.
    const ai = await asAiApp(served, key);
    const lines = Array.from(
      { length: count },
      (_, i) => `{"jsonrpc":"2.0","id":${i + 1},"method":"ping"}\n`,
    ).join('');
    const linesStarted = performance.now();
    ai.write(Buffer.from(lines));
    await until(() => ai.lines.length >= count, 30_000);
    const answered = ai.lines.filter(
      (line) => line.result !== undefined,
    ).length;
    const lineSeconds = (performance.now() - linesStarted) / 1000;
    // The burst, and what refills while these lines last, at most.
    const allowed = 60 + Math.ceil(lineSeconds * 30) + 1;
    assert.ok(answered <= allowed, `${answered} answered of ${allowed}`);
    assert.ok(answered < count / 2, `${answered} answered`);

    // The app is still answered as quickly as ever.
    assert.ok((await appWait(served)) < 500);
    // The flood is in the audit log, but doesn't fill it: a refusal for
    // calling too fast is written once a second at most.
    const refused = auditOf(served, grant.id).filter(
      (entry) => entry.outcome === 'refused',
    );
    assert.ok(refused.length >= 1, 'the flood is not written down');
    assert.ok(refused.length <= 20, `${refused.length} entries for one flood`);
    cli.close();
    ai.close();
  });

  test('a hundred connections at once can’t take more than their share', async () => {
    const served = await core();
    const raws = await Promise.all(
      Array.from({ length: 100 }, () =>
        Raw.open(served.serving.file).catch(() => null),
      ),
    );
    // Past the limit, connections are closed before anything is read.
    await until(
      () => raws.filter((raw) => raw === null || raw.isClosed).length >= 68,
    );
    assert.ok(served.serving.server.connections <= 32);
    for (const raw of raws) raw?.close();
    await until(() => served.serving.server.connections === 0);
    await stillServes(served);

    // One AI app's key opens at most eight; the rest are told so.
    const { key } = grantFor(served, { name: 'Many' });
    const tries = await Promise.all(
      Array.from({ length: 20 }, async () => {
        const raw = await Raw.open(served.serving.file);
        const answer = await raw.hello({ client: 'cli', key, dev: served.dev });
        return { raw, answer };
      }),
    );
    const inside = tries.filter(({ answer }) => answer?.result);
    assert.equal(inside.length, 8);
    for (const { answer } of tries.filter(({ answer }) => !answer?.result)) {
      assert.equal(answer?.error?.code, -32004);
    }
    for (const { raw } of tries) raw.close();
    await stillServes(served);
  });

  test('a process that keeps failing its hello is turned away, and no one else', async () => {
    const served = await core();
    const { key } = grantFor(served, { name: 'Guesser' });
    served.pid = 4242;
    for (let i = 0; i < 3; i += 1) {
      const raw = await Raw.open(served.serving.file);
      const answer = await raw.hello({
        client: 'cli',
        key: `olk_${'A'.repeat(43)}`,
        dev: served.dev,
      });
      assert.equal(answer?.error?.code, -32001);
      await raw.closed;
    }
    // Now even the right key is turned away from that process, unchecked.
    const raw = await Raw.open(served.serving.file);
    const answer = await raw.hello({ client: 'cli', key, dev: served.dev });
    assert.equal(answer?.error?.code, -32004);
    // Another process, the person's app, is let in as ever.
    served.pid = null;
    await stillServes(served);
    const own = await asCli(served, key);
    own.close();
  });

  test('a client that never reads what it asked for is cut off', async () => {
    const served = await core({ maxUnsentBytes: 256 * 1024 });
    const app = await asApp(served);
    // It stops reading, and asks for far more than it will take.
    app.socket.pause();
    let id = 1_000;
    for (
      let round = 0;
      round < 200 && served.serving.sessions.size > 0;
      round += 1
    ) {
      app.write(burst(50, 'catalog.list', (id += 50)));
      await sleep(5);
    }
    await until(() =>
      served.lines.some((line) => /too much unread/.test(line)),
    );
    await until(() => served.serving.sessions.size === 0);
    app.socket.resume();
    await app.closed;
    await stillServes(served);

    // An AI app reading none of its MCP answers is cut off the same way.
    const { key } = grantFor(served, { name: 'Deaf' });
    const ai = await asAiApp(served, key);
    ai.socket.pause();
    const lines = Array.from(
      { length: 40 },
      (_, i) =>
        `{"jsonrpc":"2.0","id":${i + 1},"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}\n`,
    ).join('');
    for (
      let round = 0;
      round < 400 && served.serving.sessions.size > 0;
      round += 1
    ) {
      ai.write(Buffer.from(lines));
      await sleep(20);
    }
    await until(() => served.serving.sessions.size === 0, 30_000);
    ai.socket.resume();
    await ai.closed;
    await stillServes(served);
  });
});
