// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher as a hostile client, and everyone but the app asking the core
// to stop. A launcher holds only its own scope and the catalog's: against
// the launcher's test server, as a launcher in another language meets it,
// every other method is refused before its params are read, a launcher
// without the development secret is turned away, and its own methods given
// params of every wrong shape answer with errors while the server goes on.
// `core.stop` and `core.restart`, from a launcher, an AI app's key or a
// connection that never said hello, never stop or restart anything; nor does
// `core.quit`, from an AI app's key or a connection that never said hello,
// though a launcher may quit the core, as its menu bar icon's Quit Offlane
// does.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { grantableScopes, type Scope } from '../../shared/core/scopes';
import {
  FixturePasteboard,
  startLauncherTestServer,
  type TestServer,
} from '../../src/launcher/testServer';
import {
  asCli,
  frame,
  grantFor,
  hostileBase,
  Raw,
  type Served,
  seeded,
  serveHostile,
  stillServes,
  until,
} from './harness';

let base = '';
let server: TestServer;
let served: Served;
const secret = randomBytes(32).toString('hex');
const lines: string[] = [];
const escaped: unknown[] = [];
const onEscape = (error: unknown) => escaped.push(error);
let stopped = false;

before(async () => {
  process.on('uncaughtException', onEscape);
  process.on('unhandledRejection', onEscape);
  base = await hostileBase();
  server = await startLauncherTestServer({
    socket: path.join(base, 'l.sock'),
    env: { OFFLANE_DEV_SECRET: secret },
    pasteboard: new FixturePasteboard(),
    tmpdir: base,
    log: (line) => lines.push(line),
  });
  server.stopped
    .then(() => {
      stopped = true;
    })
    .catch(() => {});
  served = await serveHostile(base);
});
after(async () => {
  process.off('uncaughtException', onEscape);
  process.off('unhandledRejection', onEscape);
  await server.stop();
  await served.close();
  await rm(base, { recursive: true, force: true });
});

/** A launcher on the test server, proving itself with the secret. */
async function asLauncher(file = server.socket, dev = secret): Promise<Raw> {
  const raw = await Raw.open(file);
  const answer = await raw.hello({ client: 'launcher', dev });
  assert.ok(answer?.result, JSON.stringify(answer));
  return raw;
}

/** The scope each method states, from the core's own table. */
function scopesOf(registry: TestServer['core']['registry']) {
  const table = (
    registry as unknown as {
      methods: Map<string, { scope: Scope }>;
    }
  ).methods;
  return new Map([...table].map(([name, method]) => [name, method.scope]));
}

const LAUNCHER_HOLDS: readonly Scope[] = ['launcher', 'catalog.read'];

/** The test server still answers a launcher, and has not stopped. */
async function launcherServed() {
  const raw = await asLauncher();
  const state = await raw.ask('launcher.state');
  assert.ok(state?.result, JSON.stringify(state));
  raw.close();
  assert.equal(stopped, false);
}

describe('a launcher that turns on the person', { timeout: 120_000 }, () => {
  test('is refused every method outside its own scope and the catalog', async () => {
    const raw = await asLauncher();
    const welcome = raw.received.find((one) => one.id === 1)?.result as
      | { scopes: string[] }
      | undefined;
    assert.deepEqual(
      [...(welcome?.scopes ?? [])].sort(),
      [...LAUNCHER_HOLDS].sort(),
    );
    const scopes = scopesOf(server.core.registry);
    let refused = 0;
    for (const [name, scope] of scopes) {
      if (LAUNCHER_HOLDS.includes(scope)) continue;
      // Params that would do harm, were the scope not checked first.
      const answer = await raw.ask(name, {
        path: '/etc/passwd',
        id: 'x',
        key: 'olk_x',
      });
      assert.equal(
        answer?.error?.code,
        -32003,
        `${name}: ${JSON.stringify(answer)}`,
      );
      refused += 1;
    }
    assert.ok(refused > 50, `only ${refused} refused`);
    // What the core serves only to its own app, by name, whether or not
    // this core serves it.
    for (const name of [
      'core.stop',
      'core.restart',
      'core.status',
      'tools.run',
    ]) {
      const answer = await raw.ask(name);
      assert.ok(
        answer?.error?.code === -32003 || answer?.error?.code === -32601,
        `${name}: ${JSON.stringify(answer)}`,
      );
    }
    raw.close();
    await launcherServed();
    assert.deepEqual(escaped, []);
  });

  test('without the secret, or with another, is turned away', async () => {
    // The test server, once: a process failing its hello three times in a
    // minute is turned away for a minute, and this process is the launcher.
    const once = await Raw.open(server.socket);
    const refused = await once.hello({
      client: 'launcher',
      dev: randomBytes(32).toString('hex'),
    });
    assert.equal(refused?.error?.code, -32001);
    await once.closed;
    // The rest against a core where each connection is a process of its own.
    for (const dev of [
      undefined,
      '',
      '0'.repeat(64),
      randomBytes(32).toString('hex'),
      served.dev.toUpperCase(),
      `${served.dev}00`,
      served.dev.slice(2),
    ]) {
      const raw = await Raw.open(served.serving.file);
      const answer = await raw.hello({
        client: 'launcher',
        ...(dev !== undefined && { dev }),
      });
      assert.equal(answer?.error?.code, -32001, String(dev));
      await raw.closed;
    }
    // Nor can it say it is the app, or hand in a key, to get more.
    for (const hello of [
      { client: 'app' },
      { client: 'app', proof: '00'.repeat(32) },
      { client: 'launcher', dev: served.dev, key: `olk_${'B'.repeat(43)}` },
      {
        client: 'launcher',
        dev: served.dev,
        principal: 'app',
        scopes: ['core.control'],
      },
    ]) {
      const raw = await Raw.open(served.serving.file);
      const answer = await raw.hello(hello);
      if (answer?.result) {
        // Let in only as itself, holding no more.
        const scopes = (answer.result as { scopes: string[] }).scopes;
        assert.deepEqual(
          [...scopes].sort(),
          [...LAUNCHER_HOLDS].sort(),
          JSON.stringify(hello),
        );
      } else {
        assert.ok(answer === null || answer.error, JSON.stringify(hello));
      }
      raw.close();
    }
    // The secret is never written to the log.
    assert.ok(lines.every((line) => !line.includes(secret)));
    assert.ok(served.lines.every((line) => !line.includes(served.dev)));
    await launcherServed();
    await stillServes(served);
  });

  test('its own methods, given params of every wrong shape, answer with errors', async () => {
    const random = seeded(11);
    const scopes = scopesOf(server.core.registry);
    // Not those that do something for the person (run a command, send a
    // form, paste, drag, test the connection, set a display), nor those
    // that put up a dialog and wait for the person to choose: a launcher
    // may, and a fuzzer has no business to.
    const acts =
      /\.(run|submitForm|formTool|jobAction|paste|dragOut|undo|holdFiles|holdLink|chosen|choose|excludedApps\.add|chooseFolder|testConnection|setBrightness)$/;
    const names = [...scopes]
      .filter(([name, scope]) => scope === 'launcher' && !acts.test(name))
      .map(([name]) => name);
    // Params that are an object or a list, as the wire has them; anything
    // else breaks its rules, and closes the connection, as below.
    const wrong = [
      [],
      [null, 0, -1, 1e308, 'text'],
      [[[[[]]]]],
      {},
      { query: 7 },
      { query: '\u0000'.repeat(10_000) },
      { query: 'a'.repeat(200_000) },
      { query: '\ud800' },
      { id: { $ne: null } },
      JSON.parse('{"__proto__":{"scope":"core.control"}}'),
      { constructor: { prototype: { admin: true } } },
      { ids: Array.from({ length: 10_000 }, (_, i) => i) },
      { path: '../../../../etc/passwd' },
      { file: '/dev/zero' },
    ];
    const raw = await asLauncher();
    for (let round = 0; round < 400 && !raw.isClosed; round += 1) {
      const name = names[Math.floor(random() * names.length)];
      const params = wrong[Math.floor(random() * wrong.length)];
      raw.send({ jsonrpc: '2.0', id: 1_000 + round, method: name, params });
    }
    await until(
      () =>
        raw.received.filter(
          (one) => typeof one.id === 'number' && one.id >= 1_000,
        ).length >= 400 || raw.isClosed,
      30_000,
    );
    assert.equal(raw.isClosed, false, 'the launcher’s own connection was cut');
    raw.close();
    // Params of no shape the wire has close only that connection.
    for (const params of [null, 0, 'text']) {
      const broken = await asLauncher();
      broken.send({ jsonrpc: '2.0', id: 2, method: 'launcher.state', params });
      await broken.closed;
    }
    // A frame that isn't one closes only that connection.
    const other = await asLauncher();
    other.write(frame('{"jsonrpc":"2.0","id":', 0));
    other.write(Buffer.from([0xff, 0xff, 0xff, 0xff, 0x00]));
    await other.closed;
    await launcherServed();
    assert.deepEqual(escaped, []);
  });
});

describe(
  'asking the core to stop, not being its app',
  { timeout: 60_000 },
  () => {
    test('nobody but the app stops or restarts the core, and nobody but it and the launcher quits it', async () => {
      const asks = ['core.stop', 'core.restart', 'core.quit'] as const;
      // Before hello: nothing is answered but hello.
      for (const method of asks) {
        const raw = await Raw.open(served.serving.file);
        await raw.challenge();
        raw.send({ jsonrpc: '2.0', id: 1, method, params: {} });
        await raw.closed;
      }
      // A launcher let in with the secret: it may quit the core, but not
      // stop or restart it. Its quit is asked last, below.
      const launcher = await asLauncher(served.serving.file, served.dev);
      for (const method of ['core.stop', 'core.restart'] as const) {
        const answer = await launcher.ask(method, {});
        assert.equal(answer?.error?.code, -32003, method);
      }
      // An AI app can't be given the scope to stop the core, or the
      // launcher's...
      for (const scope of ['core.control', 'launcher']) {
        assert.throws(() =>
          grantFor(served, { scopes: ['catalog.read', scope] }),
        );
      }
      // ...and its key, with every scope one can hold, is refused.
      const { grant, key } = grantFor(served, {
        name: 'Stopper',
        scopes: grantableScopes,
      });
      const cli = await asCli(served, key);
      for (const method of asks) {
        const answer = await cli.ask(method, {});
        assert.equal(answer?.error?.code, -32003, method);
      }
      cli.close();
      // As a hello's own method, or with the app's name and no proof.
      const raw = await Raw.open(served.serving.file);
      const answer = await raw.hello({ client: 'app' });
      assert.ok(answer?.error);
      await raw.closed;

      assert.equal(served.stops, 0);
      assert.equal(served.restarts, 0);
      await stillServes(served);
      // Each refusal of the key's is written down.
      const refused = served.core.audit
        .list({ grant: grant.id })
        .entries.filter((entry) => entry.outcome === 'refused')
        .map((entry) => entry.method);
      for (const method of asks) assert.ok(refused.includes(method), method);

      // The launcher's Quit Offlane quits the core.
      const quit = await launcher.ask('core.quit', {});
      assert.deepEqual(quit?.result, { stopped: true }, JSON.stringify(quit));
      assert.equal(served.stops, 1);
      launcher.close();
    });
  },
);
