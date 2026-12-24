// SPDX-License-Identifier: GPL-3.0-or-later
// The core served on a real Unix socket, put together for real with a fake
// tool and a stand-in for Electron: the app lists tools, runs one, follows
// its job, goes away and comes back to find it finished; a client written
// without the client library, framing by hand, says hello and makes calls;
// an AI app's key lets it do only what its grant says, until it is revoked;
// a face holding only the launcher and the tool list reaches the launcher's
// service and nothing else. Every message these tests see is held to the
// generated schema of the API, and the schema is held to the method table.
// The peer check and the app's secret are fakes; on a core run from a
// checkout, the development secret is the real one, read from its file.

import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  type Dirent,
} from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
} from 'node:fs/promises';
import { connect as dial, type Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import sharp from 'sharp';

import {
  apiSchema,
  type ApiSchema,
  BYTES_WORDS,
  conversation,
  messageProblems,
  type Schema,
  SCHEMA_FILE,
  validate,
  writeApiSchema,
} from '../scripts/api-schema';
import { launcherMethodNames } from '../shared/core/launcherApi';
import { connectionOf, LOCAL_CONNECTION, ownerKey } from '../shared/core/owner';
import { type Principal, scopesFor } from '../shared/core/principal';
import { type Scope, scopes as allScopes } from '../shared/core/scopes';
import { CAPTURE_TOPIC } from '../shared/capture/types';
import { LAGGED_TOPIC, topicNames } from '../shared/core/topics';
import {
  MAX_SENT_BYTES,
  type NewSignature,
  type SignatureInfo,
  type SignatureList,
} from '../shared/pdf/signatures';
import type { CallContext } from '../src/api/method';
import {
  type ClientHello,
  connect,
  CoreCallError,
  type CoreClient,
  type CoreEvent,
} from '../src/client/client';
import { composeCore, type Core, type ToolModules } from '../src/compose';
import type { CoreElectron } from '../src/electron/types';
import { addCoreMethods } from '../src/methods/core';
import { addLauncherMethods } from '../src/methods/launcher';
import { addPadMethods } from '../src/methods/pad';
import { addProjectMethods } from '../src/methods/projects';
import { addRecipeMethods } from '../src/methods/recipes';
import { addAppRecipeMethods } from '../src/methods/recipesForApps';
import { addRuleMethods } from '../src/methods/rules';
import { addRecordingSearchMethods } from '../src/methods/recordingSearch';
import { addShortcutMethods } from '../src/methods/shortcuts';
import { addTidyMethods } from '../src/methods/tidy';
import {
  chooseVerifyPeer,
  DEV_SECRET_FILE,
  developmentVerifyPeer,
  peerIdsFrom,
  serveCore,
  type Serving,
  writeDevSecret,
} from '../src/serve';
import type { ToolHandler } from '../src/tools/queue';
import { socketPath } from '../src/transport/folder';
import {
  APP_SECRET_FILE,
  proofFor,
  type Sealer,
} from '../src/transport/handshake';
import type { PeerCode, VerifyPeer } from '../src/transport/peer';
import { fakeLauncherService } from './unit/methods/launcherFake';

const root = path.resolve(__dirname, '..');
const uid = process.getuid?.() ?? 0;
let home = '';
let schema: ApiSchema;
const cleanups: (() => unknown)[] = [];

before(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'olc-srv-')));
  schema = apiSchema(root);
});
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  await rm(home, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
});

// --- A core to serve ---------------------------------------------------------

const unused = () => {
  throw new Error('Not part of this test.');
};

const noKeychain: CoreElectron['keychain'] = {
  available: async () => false,
  encrypt: unused,
  decrypt: unused,
};

/** A Keychain that works, by reversing the bytes. */
const workingKeychain: CoreElectron['keychain'] = {
  available: async () => true,
  encrypt: async (text) => Buffer.from(text).reverse(),
  decrypt: async (data) => Buffer.from(data).reverse().toString(),
};

const fakeElectron = (dir: string, keychain = noKeychain): CoreElectron => ({
  app: {
    version: () => '0.0.0',
    home: dir,
    downloads: path.join(dir, 'Downloads'),
    logs: path.join(dir, 'logs'),
    appPath: dir,
    resourcesPath: dir,
    locale: () => 'en-GB',
    preferredLanguages: () => ['en-GB'],
    systemVersion: () => '15.0.0',
    appForLink: unused,
    quit: () => {},
  },
  keychain,
  fork: unused,
  shell: { trashItem: unused },
  notifier: {} as CoreElectron['notifier'],
  clipboard: {} as CoreElectron['clipboard'],
  images: {} as CoreElectron['images'],
  onWake: () => {},
});

const TOOL = 'test-links';

/** One tool, working on links, that waits until it is let finish. */
function fakeTool() {
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => (finish = resolve));
  const handler: ToolHandler = {
    options: {},
    accepts: 'links',
    inPlace: true,
    run: () => finished,
  };
  const tools: ToolModules = {
    handlers: new Map([[TOOL, handler]]),
    options: new Map([[TOOL, {}]]),
    names: new Map([[TOOL, 'Test Links']]),
    groups: new Map([[TOOL, 'video']]),
    accepts: new Map([
      [
        TOOL,
        { id: TOOL, name: 'Test Links', accepts: [], extensions: ['json'] },
      ],
    ]),
    needs: new Map([[TOOL, []]]),
    requirements: new Map([[TOOL, []]]),
    readiness: [{ id: TOOL }],
    launches: new Map(),
  };
  return { tools, finish };
}

const appSecret = randomBytes(32);
const launcherSecret = randomBytes(32);
let made = 0;

type Served = {
  core: Core;
  serving: Serving;
  finish: () => void;
  lines: string[];
  /** The person's data folder, and the temporary folder given with it. */
  userData: string;
  dir: string;
  /** What the fake peer check takes the next connection for. */
  next: (code: PeerCode) => void;
};

async function serve(
  options: {
    packaged?: boolean;
    verify?: boolean;
    env?: Record<string, string>;
    /** Seals the app's real secret, in place of the fixed one these tests
     *  otherwise give. */
    keychain?: Sealer;
    /** Wraps the keys of what the core seals; none works unless given. */
    dataKeychain?: CoreElectron['keychain'];
    appSecretWaitMs?: number;
    /** Told where things will be, before anything is served. */
    starting?: (where: { userData: string; dir: string }) => void;
  } = {},
): Promise<Served> {
  const packaged = options.packaged ?? true;
  const dir = path.join(home, `c${(made += 1)}`);
  await mkdir(dir);
  const { tools, finish } = fakeTool();
  const core = composeCore({
    dataRoot: path.join(dir, 'userData'),
    isPackaged: packaged,
    target: 'darwin-arm64',
    electron: fakeElectron(dir, options.dataKeychain),
    tools,
    launcher: false,
    // As the core's own process counts them: no page of the app lives here.
    pageOpen: (owner) => connectionOf(owner) !== LOCAL_CONNECTION,
    tempDir: dir,
    feed: null,
    env: {},
  });
  await mkdir(path.join(dir, 'userData'), { recursive: true });
  let code: PeerCode = 'own';
  const verifyPeer: VerifyPeer = () => {
    const now = code;
    code = 'own';
    return { uid, pid: 4321, code: now };
  };
  const lines: string[] = [];
  options.starting?.({ userData: path.join(dir, 'userData'), dir });
  const serving = await serveCore({
    core,
    userData: path.join(dir, 'userData'),
    packaged,
    version: '1.2.0',
    keychain: options.keychain ?? { encrypt: unused, decrypt: unused },
    log: (line) => lines.push(line),
    onLost: () => {},
    tmpdir: dir,
    ...(options.verify !== false && { verifyPeer }),
    ...(!options.keychain && { appSecret: async () => appSecret }),
    launcherSecret: async () => launcherSecret,
    ...(options.env && { env: options.env }),
    ...(options.appSecretWaitMs !== undefined && {
      appSecretWaitMs: options.appSecretWaitMs,
    }),
  });
  cleanups.push(async () => {
    finish();
    await serving.close();
    await core.shutdown();
  });
  return {
    core,
    serving,
    finish,
    lines,
    userData: path.join(dir, 'userData'),
    dir,
    next: (given) => {
      code = given;
    },
  };
}

// --- Holding messages to the schema ------------------------------------------

/** Fails the test when a message doesn't fit the schema. */
function fits(
  from: 'client' | 'core',
  message: unknown,
  seen = conversation(),
) {
  const problems = messageProblems(schema, from, message, seen);
  assert.deepEqual(problems, [], JSON.stringify(message).slice(0, 400));
}

/** A call made through the client library, its params and answer held to
 *  the schema as the messages that carried them. */
async function call<R = unknown>(
  client: CoreClient,
  method: string,
  params?: unknown,
): Promise<R> {
  const seen = conversation();
  fits('client', { jsonrpc: '2.0', id: 1, method, params }, seen);
  try {
    const result = await client.call(method, params);
    fits('core', { jsonrpc: '2.0', id: 1, result: result ?? null }, seen);
    return result as R;
  } catch (error) {
    if (error instanceof CoreCallError) {
      fits('core', { jsonrpc: '2.0', id: 1, error: error.toCoreError() }, seen);
    }
    throw error;
  }
}

const appHello = (challenge: { nonce: string; connection: string }) => ({
  client: 'app',
  version: '1.0.0',
  build: 'packaged' as const,
  proof: proofFor(
    appSecret,
    Buffer.from(challenge.nonce, 'hex'),
    challenge.connection,
  ).toString('hex'),
});

/** The launcher's hello, answered with its own secret. */
const launcherHello = (challenge: { nonce: string; connection: string }) => ({
  ...appHello(challenge),
  client: 'launcher',
  proof: proofFor(
    launcherSecret,
    Buffer.from(challenge.nonce, 'hex'),
    challenge.connection,
  ).toString('hex'),
});

async function appClient(file: string): Promise<CoreClient> {
  const client = await connect(
    file,
    (challenge) => {
      fits('core', { jsonrpc: '2.0', method: 'challenge', params: challenge });
      const hello = appHello(challenge);
      // As the library sends it, with the versions it speaks.
      fits('client', {
        jsonrpc: '2.0',
        id: 0,
        method: 'hello',
        params: { protocol: [1, 1], ...hello },
      });
      return hello;
    },
    { verifyServer: () => true, reconnect: false },
  );
  cleanups.push(() => client.close());
  fits('core', { jsonrpc: '2.0', id: 0, result: client.welcome }, helloSeen());
  return client;
}

/** A conversation in which `hello` was asked, for holding its answer. */
const helloSeen = () => {
  const seen = conversation();
  seen.calls.set(0, 'hello');
  return seen;
};

const until = async (check: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('Waited too long.');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

type Job = { id: string; status: string; toolId: string };

// --- The app -----------------------------------------------------------------

describe('the core served on its socket', { timeout: 60_000 }, () => {
  test('lets the app list tools, run one and follow it; the job outlives the app and is there when it comes back', async () => {
    const { core, serving, finish } = await serve();
    const joined: string[] = [];
    serving.onJoin((principal) => joined.push(principal.kind));
    const app = await appClient(serving.file);
    assert.equal(app.welcome?.principal.kind, 'app');
    // The core's status and its life hear of the app as it is let in.
    await until(() => joined.length === 1);
    assert.deepEqual(joined, ['app']);
    assert.deepEqual(serving.clients(), [{ kind: 'app' }]);

    const listed = await call<{ id: string; extensions?: string[] }[]>(
      app,
      'catalog.list',
    );
    // The extensions a tool lists reach the app with it.
    assert.deepEqual(listed.find((entry) => entry.id === TOOL)?.extensions, [
      'json',
    ]);

    const events: CoreEvent[] = [];
    app.on('event', (event) => {
      fits('core', { jsonrpc: '2.0', method: 'event', params: event });
      events.push(event);
    });
    fits('client', {
      jsonrpc: '2.0',
      id: 2,
      method: 'subscribe',
      params: { topics: ['tools:job-updated'] },
    });
    await app.subscribe(['tools:job-updated']);

    const [job] = await call<Job[]>(app, 'tools.run', {
      toolId: TOOL,
      links: ['https://example.com/a'],
      values: {},
    });
    assert.equal(job.toolId, TOOL);
    await until(() =>
      events.some(
        (event) =>
          (event.data as Job).id === job.id &&
          (event.data as Job).status === 'running',
      ),
    );

    // The app goes; its job doesn't.
    app.close();
    await until(() => serving.sessions.size === 0);
    const after = core.local.tools.list().find((each) => each.id === job.id);
    assert.equal(after?.status, 'running');
    finish();
    await until(
      () =>
        core.local.tools.list().find((each) => each.id === job.id)?.status ===
        'done',
    );

    const back = await appClient(serving.file);
    const jobs = await call<Job[]>(back, 'jobs.list');
    assert.equal(jobs.find((each) => each.id === job.id)?.status, 'done');
  });

  test('serves a client written without the client library, framing by hand', async () => {
    const { serving } = await serve();
    const raw = await handClient(serving.file);
    const challenge = (await raw.next()) as {
      method: string;
      params: { nonce: string; connection: string };
    };
    assert.equal(challenge.method, 'challenge');
    // The proof, worked out here with nothing of the core's.
    const proof = createHmac('sha256', appSecret)
      .update(
        Buffer.concat([
          Buffer.from(challenge.params.nonce, 'hex'),
          Buffer.from(challenge.params.connection, 'utf8'),
        ]),
      )
      .digest('hex');
    raw.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'hello',
      params: {
        protocol: [1, 1],
        client: 'app',
        version: '0.1.0',
        build: 'packaged',
        proof,
      },
    });
    const welcome = (await raw.next()) as {
      id: number;
      result: { scopes: string[] };
    };
    assert.equal(welcome.id, 1);
    assert.ok(welcome.result.scopes.includes('catalog.read'));

    raw.send({ jsonrpc: '2.0', id: 2, method: 'catalog.list' });
    const listed = (await raw.next()) as { id: number; result: unknown[] };
    assert.equal(listed.id, 2);
    assert.ok(listed.result.length > 0);

    raw.send({
      jsonrpc: '2.0',
      id: 3,
      method: 'subscribe',
      params: { topics: ['toolkits:changed'] },
    });
    assert.deepEqual(((await raw.next()) as { result: unknown }).result, {
      topics: ['toolkits:changed'],
    });

    raw.send({ jsonrpc: '2.0', id: 4, method: 'no.such' });
    assert.equal(
      ((await raw.next()) as { error: { code: number } }).error.code,
      -32601,
    );
    raw.send({ jsonrpc: '2.0', method: 'cancel', params: { id: 99 } });
    raw.send({ jsonrpc: '2.0', id: 5, method: 'toolkits.list' });
    assert.equal(((await raw.next()) as { id: number }).id, 5);
    raw.socket.destroy();
  });

  test('lets an AI app do only what its grant says, and cuts it off when revoked', async () => {
    const { core, serving, next } = await serve();
    const { grant, key } = core.grants.create(
      core.grants.parseDraft({ name: 'Claude' }),
    );
    // The bridge carries the key; the peer check finds the bridge. An AI
    // app's MCP connection leaves frames behind once let in, so the same
    // grant is held here by the kind that stays on them.
    next('bridge');
    const hello: ClientHello = {
      client: 'cli',
      version: '1.0.0',
      build: 'packaged',
      key,
    };
    fits('client', {
      jsonrpc: '2.0',
      id: 0,
      method: 'hello',
      params: { protocol: [1, 1], ...hello },
    });
    const states: string[] = [];
    const client = await connect(serving.file, hello, {
      verifyServer: () => true,
      reconnect: false,
    });
    cleanups.push(() => client.close());
    client.on('state', (state) => states.push(state));
    assert.equal(client.welcome?.principal.kind, 'grant');
    assert.equal(client.welcome?.principal.grant, grant.id);
    fits(
      'core',
      { jsonrpc: '2.0', id: 0, result: client.welcome },
      helloSeen(),
    );

    await call(client, 'catalog.list');
    for (const [method, params] of [
      ['sessions.list', undefined],
      ['settings.get', undefined],
      ['grants.list', undefined],
      ['toolkits.install', { id: 'media' }],
      ['storage.report', undefined],
    ] as const) {
      await assert.rejects(call(client, method, params), (error) => {
        assert.ok(error instanceof CoreCallError);
        assert.equal(error.code, -32003);
        return true;
      });
    }
    await assert.rejects(client.subscribe(['sessions:changed']));

    core.grants.revoke(grant.id);
    await until(() => states.includes('gone'));
    assert.equal(serving.sessions.size, 0);
  });

  test('lets Offlane’s launcher in as the launcher, holding only its service and the tool list', async () => {
    const { core, serving, next } = await serve();
    const { service, screens } = fakeLauncherService();
    addLauncherMethods(core.registry, { service, screens });
    next('launcher');
    const launcher = await connect(serving.file, launcherHello, {
      verifyServer: () => true,
      reconnect: false,
    });
    cleanups.push(() => launcher.close());
    assert.deepEqual(launcher.welcome?.principal, {
      kind: 'launcher',
      name: 'Offlane Launcher',
    });
    assert.deepEqual(launcher.welcome?.scopes, ['catalog.read', 'launcher']);
    fits(
      'core',
      { jsonrpc: '2.0', id: 0, result: launcher.welcome },
      helloSeen(),
    );

    await call(launcher, 'launcher.search', { requestId: 1, query: 'comp' });
    await call(launcher, 'catalog.list');
    await launcher.subscribe(['launcher:results']);
    for (const [method, params] of [
      ['settings.get', undefined],
      ['sessions.list', undefined],
      ['grants.list', undefined],
      ['core.status', undefined],
      ['tools.run', { toolId: 'compress-video', inputs: [] }],
      ['storage.report', undefined],
    ] as const) {
      await assert.rejects(call(launcher, method, params), (error) => {
        assert.ok(error instanceof CoreCallError, method);
        // Forbidden, or not in this core's table at all: never answered.
        assert.ok([-32003, -32601].includes(error.code), method);
        return true;
      });
    }
    await assert.rejects(launcher.subscribe(['sessions:changed']));
    await assert.rejects(launcher.subscribe(['tools:job-updated']));
    // The app still reaches everything it did.
    const app = await appClient(serving.file);
    assert.ok(app.welcome?.scopes.includes('grants.manage'));
    await call(app, 'settings.get');
  });

  test('turns away the launcher answering with the app’s secret, and the app with the launcher’s', async () => {
    const { serving, next } = await serve();
    next('launcher');
    await assert.rejects(
      connect(
        serving.file,
        (challenge) => ({ ...appHello(challenge), client: 'launcher' }),
        { verifyServer: () => true, reconnect: false },
      ),
    );
    await assert.rejects(
      connect(
        serving.file,
        (challenge) => ({ ...launcherHello(challenge), client: 'app' }),
        { verifyServer: () => true, reconnect: false },
      ),
    );
    // Each with its own is let in.
    next('launcher');
    const launcher = await connect(serving.file, launcherHello, {
      verifyServer: () => true,
      reconnect: false,
    });
    cleanups.push(() => launcher.close());
    assert.equal(launcher.welcome?.principal.kind, 'launcher');
  });

  test('turns away the launcher from the app’s own binary, and without the proof', async () => {
    const { serving, next } = await serve();
    next('launcher');
    await assert.rejects(
      connect(
        serving.file,
        (challenge) => ({
          ...appHello(challenge),
          client: 'launcher',
          proof: undefined,
        }),
        { verifyServer: () => true, reconnect: false },
      ),
    );

    const raw = await handClient(serving.file);
    const challenge = (await raw.next()) as {
      params: { nonce: string; connection: string };
    };
    raw.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'hello',
      params: {
        ...appHello(challenge.params),
        client: 'launcher',
        protocol: [1, 1],
      },
    });
    const refused = (await raw.next()) as { error: { code: number } };
    assert.equal(refused.error.code, -32001);
    await raw.closed;
  });
});

// --- A face with only the launcher and the tool list --------------------------

describe(
  'a face holding only the launcher and the tool list',
  { timeout: 60_000 },
  () => {
    test('searches and runs a launcher action, and is refused everything else', async () => {
      const { core, serving } = await serve();
      const { service, screens, calls } = fakeLauncherService();
      addLauncherMethods(core.registry, { service, screens });
      const principal: Principal = { kind: 'launcher' };
      const held = scopesFor(principal);
      assert.deepEqual([...held].sort(), ['catalog.read', 'launcher']);
      const ctx: CallContext = {
        principal,
        scopes: held,
        owner: ownerKey('face', '0'),
        signal: new AbortController().signal,
        audit: () => {},
      };
      const reach = async (method: string, params?: unknown) => {
        const seen = conversation();
        fits('client', { jsonrpc: '2.0', id: 1, method, params }, seen);
        const outcome = await core.registry.call(method, ctx, params);
        fits('core', { jsonrpc: '2.0', id: 1, ...withNull(outcome) }, seen);
        return outcome;
      };

      const searched = await reach('launcher.search', {
        requestId: 1,
        query: 'comp',
      });
      assert.ok('result' in searched, JSON.stringify(searched));
      const ran = await reach('launcher.run', {
        itemId: 'tool:compress-video',
        action: 'open',
        query: '',
      });
      assert.ok('result' in ran, JSON.stringify(ran));
      assert.deepEqual(
        calls
          .map((each) => each.name)
          .filter((name) => !name.startsWith('screens.')),
        ['search', 'run'],
      );
      assert.ok('result' in (await reach('catalog.list')));

      // Everything outside its two scopes, whatever the method.
      let refused = 0;
      for (const name of core.registry.names()) {
        const scope = schema.methods[name].scope as Scope;
        if (scope === 'launcher' || scope === 'catalog.read') continue;
        const outcome = await core.registry.call(name, ctx, {});
        assert.ok('error' in outcome && outcome.error.code === -32003, name);
        refused += 1;
      }
      assert.ok(refused > 50);

      // And it follows the launcher's topics, never the person's jobs.
      const sent: unknown[] = [];
      const events = serving.router.attach(
        { connection: 'face', principal, scopes: held },
        {
          closed: false,
          unsent: 0,
          send: (message) => (sent.push(message), true),
        },
      );
      assert.ok(
        'result' in events.call('subscribe', { topics: ['launcher:results'] })!,
      );
      for (const topic of [
        'tools:job-updated',
        'sessions:changed',
        'dl:job-updated',
      ]) {
        const outcome = events.call('subscribe', { topics: [topic] })!;
        assert.ok('error' in outcome && outcome.error.code === -32003, topic);
      }
      serving.router.publish({
        topic: 'launcher:results',
        data: { requestId: 1, source: 'file', items: [], done: true },
      });
      events.close();
      for (const message of sent) fits('core', message);
      assert.equal(sent.length, 1);
    });
  },
);

const withNull = (outcome: { result: unknown } | { error: unknown }) =>
  'result' in outcome ? { result: outcome.result ?? null } : outcome;

// --- Choosing how peers are checked, and the development secret --------------

describe('how peers are checked', () => {
  test('a packaged core with no check of code serves no one', () => {
    assert.throws(
      () =>
        chooseVerifyPeer({ packaged: true, native: null, addon: null, uid }),
      /can't check which programs connect/,
    );
    const native: VerifyPeer = () => null;
    assert.equal(
      chooseVerifyPeer({ packaged: true, native, addon: null, uid }),
      native,
    );
    assert.equal(
      chooseVerifyPeer({ packaged: false, native, addon: null, uid }),
      native,
    );
  });

  test('a core from a checkout never takes a peer for a signed program', async () => {
    const verify = developmentVerifyPeer(null, uid);
    assert.deepEqual(await verify({} as Socket), {
      uid,
      pid: 0,
      code: 'unknown',
    });
    const asked: number[] = [];
    const addon = {
      peerOf: async (fd: number) => {
        asked.push(fd);
        return { uid: 501, pid: 77, valid: true, passes: [] };
      },
      check: unused,
      self: unused,
      checkSelf: unused,
    };
    const socket = { _handle: { fd: 9 } } as unknown as Socket;
    assert.deepEqual(await developmentVerifyPeer(addon, uid)(socket), {
      uid: 501,
      pid: 77,
      code: 'unknown',
    });
    assert.deepEqual(asked, [9]);
    // No descriptor, or an answer that can't be read, lets no one in.
    assert.equal(await developmentVerifyPeer(addon, uid)({} as Socket), null);
    assert.equal(peerIdsFrom({ uid: -1, pid: 2 }), null);
    assert.equal(peerIdsFrom({ uid: 1, pid: '2' }), null);
    assert.equal(peerIdsFrom(null), null);
  });

  test('a packaged core that can’t check its peers doesn’t listen at all', async () => {
    const dir = path.join(home, 'no-check');
    await mkdir(path.join(dir, 'userData'), { recursive: true });
    const { tools } = fakeTool();
    const core = composeCore({
      dataRoot: path.join(dir, 'userData'),
      isPackaged: true,
      target: 'darwin-arm64',
      electron: fakeElectron(dir),
      tools,
      launcher: false,
      pageOpen: () => true,
      tempDir: dir,
      feed: null,
      env: {},
    });
    cleanups.push(() => core.shutdown());
    await assert.rejects(
      serveCore({
        core,
        userData: path.join(dir, 'userData'),
        packaged: true,
        version: '1.2.0',
        keychain: { encrypt: unused, decrypt: unused },
        log: () => {},
        onLost: () => {},
        tmpdir: dir,
        // Not a Mac: the native check never loads.
        platform: 'linux',
      }),
      /can't check which programs connect/,
    );
    assert.equal(
      existsSync(path.join(dir, 'userData', 'run', 'core.sock')),
      false,
    );
  });

  test('a development secret is written whole, for the person alone', async () => {
    const dir = await mkdtemp(path.join(home, 'secret-'));
    const secret = await writeDevSecret(dir);
    const file = path.join(dir, DEV_SECRET_FILE);
    assert.deepEqual(await readFile(file), secret);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const again = await writeDevSecret(dir);
    assert.notDeepEqual(again, secret);
    assert.deepEqual(readdirSync(dir), [DEV_SECRET_FILE]);
  });

  test('a core from a checkout lets in only a client with its development secret, and takes the secret away when it closes', async () => {
    const { serving, lines } = await serve({ packaged: false, verify: false });
    const secretFile = path.join(path.dirname(serving.file), DEV_SECRET_FILE);
    const secret = await readFile(secretFile);
    assert.equal(secret.length, 32);
    assert.equal(statSync(secretFile).mode & 0o777, 0o600);

    const devHello = {
      client: 'app',
      version: '1.0.0',
      build: 'development' as const,
      dev: secret.toString('hex'),
    };
    const app = await connect(serving.file, devHello, {
      verifyServer: () => true,
      reconnect: false,
    });
    cleanups.push(() => app.close());
    assert.equal(app.welcome?.principal.kind, 'app');
    await call(app, 'catalog.list');

    await assert.rejects(
      connect(
        serving.file,
        { ...devHello, dev: randomBytes(32).toString('hex') },
        { verifyServer: () => true, reconnect: false },
      ),
    );
    await assert.rejects(
      connect(
        serving.file,
        { ...devHello, build: 'packaged' },
        { verifyServer: () => true, reconnect: false },
      ),
    );
    assert.ok(lines.some((line) => /refused: dev-secret/.test(line)));

    await serving.close();
    assert.equal(existsSync(secretFile), false);
    assert.equal(existsSync(serving.file), false);
  });

  test('a core from a checkout takes its development secret from the environment, for a development launcher', async () => {
    const given = randomBytes(32);
    const { serving } = await serve({
      packaged: false,
      verify: false,
      env: { OFFLANE_DEV_SECRET: given.toString('hex') },
    });
    const secretFile = path.join(path.dirname(serving.file), DEV_SECRET_FILE);
    // Written beside the socket too, so the development app finds it.
    assert.deepEqual(await readFile(secretFile), given);
    const devLauncher = {
      client: 'launcher',
      version: '0.4.0',
      build: 'development' as const,
      dev: given.toString('hex'),
    };
    const launcher = await connect(serving.file, devLauncher, {
      verifyServer: () => true,
      reconnect: false,
    });
    cleanups.push(() => launcher.close());
    assert.equal(launcher.welcome?.principal.kind, 'launcher');
    assert.deepEqual(launcher.welcome?.scopes, ['catalog.read', 'launcher']);
    await assert.rejects(
      connect(
        serving.file,
        { ...devLauncher, dev: undefined },
        { verifyServer: () => true, reconnect: false },
      ),
    );
  });

  test('a secret in the environment that isn’t 64 hex digits stops a core from a checkout before it listens', async () => {
    const dir = await mkdtemp(path.join(home, 'badenv-'));
    const { core } = await serve();
    await assert.rejects(
      serveCore({
        core,
        userData: path.join(dir, 'userData'),
        packaged: false,
        version: '1.2.0',
        keychain: { encrypt: unused, decrypt: unused },
        log: () => {},
        onLost: () => {},
        tmpdir: dir,
        verifyPeer: () => ({ uid, pid: 1, code: 'unknown' }),
        env: { OFFLANE_DEV_SECRET: 'not-a-secret' },
      }),
      /must be 64 hex digits/,
    );
    assert.equal(
      existsSync(path.join(dir, 'userData', 'run', 'core.sock')),
      false,
    );
  });

  test('a packaged core never reads a development secret from the environment', async () => {
    const { serving } = await serve({
      packaged: true,
      // Not even a malformed one stops it: it isn't looked at.
      env: { OFFLANE_DEV_SECRET: 'not-a-secret' },
    });
    const secretFile = path.join(path.dirname(serving.file), DEV_SECRET_FILE);
    assert.equal(existsSync(secretFile), false);
  });

  test('a second core finds the first running, and leaves its secret alone', async () => {
    const { serving, core } = await serve({ packaged: false, verify: false });
    const secretFile = path.join(path.dirname(serving.file), DEV_SECRET_FILE);
    const before = await readFile(secretFile);
    const userData = path.join(path.dirname(path.dirname(serving.file)));
    await assert.rejects(
      serveCore({
        core,
        userData,
        packaged: false,
        version: '1.2.0',
        keychain: { encrypt: unused, decrypt: unused },
        log: () => {},
        onLost: () => {},
        tmpdir: home,
        verifyPeer: () => ({ uid, pid: 1, code: 'unknown' }),
      }),
      /already running/,
    );
    assert.deepEqual(await readFile(secretFile), before);
  });
});

// --- The app's secret, made as the core starts --------------------------------

describe('the app’s secret at the core’s start', { timeout: 60_000 }, () => {
  /** A Keychain that marks what it seals, and counts what it is asked. */
  const fakeKeychain = (
    over: Partial<Sealer> = {},
  ): Sealer & { sealed: number; opened: number } => {
    const fake = {
      sealed: 0,
      opened: 0,
      encrypt: async (text: string) => {
        fake.sealed += 1;
        return Buffer.from(`sealed:${text}`, 'utf8');
      },
      decrypt: async (data: Buffer) => {
        fake.opened += 1;
        const text = data.toString('utf8');
        if (!text.startsWith('sealed:')) throw new Error('not ours');
        return text.slice('sealed:'.length);
      },
      ...over,
    };
    return fake;
  };

  const secretFile = (userData: string) =>
    path.join(userData, 'core', APP_SECRET_FILE);

  /** The app as it starts: it opens the secret's file when it is challenged,
   *  and with none there answers with random bytes, as the app does. */
  const freshApp = (served: Served, keychain: Sealer) =>
    connect(
      served.serving.file,
      async (challenge) => {
        let secret: Buffer;
        try {
          secret = Buffer.from(
            await keychain.decrypt(await readFile(secretFile(served.userData))),
            'base64',
          );
        } catch {
          secret = randomBytes(32);
        }
        return {
          client: 'app',
          version: '1.0.0',
          build: 'packaged' as const,
          proof: proofFor(
            secret,
            Buffer.from(challenge.nonce, 'hex'),
            challenge.connection,
          ).toString('hex'),
        };
      },
      { verifyServer: () => true, reconnect: false },
    );

  test('a new core makes the secret before its socket answers, and the app’s first hello is let in', async () => {
    let socket = '';
    let secret = '';
    /** Whether the secret was there each time the socket was seen. */
    const seen: boolean[] = [];
    const look = () => {
      if (socket && existsSync(socket)) seen.push(existsSync(secret));
    };
    let watching: NodeJS.Timeout | undefined;
    const socketWhenSealed: boolean[] = [];
    const keychain = fakeKeychain({
      encrypt: async (text) => {
        // Slow enough that a socket bound first would be seen without it.
        socketWhenSealed.push(existsSync(socket));
        await new Promise((resolve) => setTimeout(resolve, 60));
        socketWhenSealed.push(existsSync(socket));
        return Buffer.from(`sealed:${text}`, 'utf8');
      },
    });
    const served = await serve({
      keychain,
      starting: ({ userData, dir }) => {
        socket = socketPath(userData, dir, uid);
        secret = secretFile(userData);
        watching = setInterval(look, 1);
      },
    }).finally(() => clearInterval(watching));
    look();
    assert.equal(served.serving.file, socket);
    assert.deepEqual(socketWhenSealed, [false, false]);
    assert.ok(seen.length > 0);
    assert.ok(seen.every(Boolean), 'the socket was never there without it');
    assert.equal((await stat(secret)).mode & 0o777, 0o600);

    // The app that started this core connects at once, and gets in.
    const client = await freshApp(served, keychain);
    cleanups.push(() => client.close());
    assert.equal(client.welcome?.principal.kind, 'app');
    assert.deepEqual(served.lines, []);
  });

  test('a core that finds another running doesn’t touch the secret', async () => {
    const first = fakeKeychain();
    const served = await serve({ keychain: first });
    const file = secretFile(served.userData);
    const before = await readFile(file);
    const was = await stat(file);

    // A second core whose Keychain couldn't open the first's secret: had it
    // looked, it would have made a new one over it.
    const second = fakeKeychain({
      decrypt: async () => {
        second.opened += 1;
        throw new Error('not ours');
      },
    });
    const lines: string[] = [];
    await assert.rejects(
      serveCore({
        core: served.core,
        userData: served.userData,
        packaged: true,
        version: '1.2.0',
        keychain: second,
        log: (line) => lines.push(line),
        onLost: () => {},
        tmpdir: served.dir,
        verifyPeer: () => ({ uid, pid: 1, code: 'own' }),
      }),
      /already running/,
    );
    assert.equal(second.opened, 0);
    assert.equal(second.sealed, 0);
    assert.deepEqual(lines, []);
    assert.deepEqual(await readFile(file), before);
    const now = await stat(file);
    assert.equal(now.ino, was.ino);
    assert.equal(now.mtimeMs, was.mtimeMs);

    // And the first core's app still gets in with it.
    const client = await freshApp(served, first);
    cleanups.push(() => client.close());
    assert.equal(client.welcome?.principal.kind, 'app');
  });

  test('a secret that can’t be made leaves the core running, and the first proof check makes it', async () => {
    let fail = true;
    const keychain = fakeKeychain({
      encrypt: async (text) => {
        if (fail) {
          throw Object.assign(new Error(`no key for ${home}`), {
            code: -25308,
          });
        }
        return Buffer.from(`sealed:${text}`, 'utf8');
      },
    });
    const served = await serve({ keychain });
    const file = secretFile(served.userData);
    assert.equal(existsSync(file), false);
    assert.deepEqual(served.lines, [
      "The app's secret couldn't be made at start (code -25308); it is made when the app next connects.",
    ]);

    // As before: the first hello finds no secret, is refused, and its check
    // makes one; the app's next try is let in.
    fail = false;
    await assert.rejects(freshApp(served, keychain));
    await until(() => served.lines.length === 2);
    assert.equal(served.lines[1], 'A hello from pid 4321 was refused: proof.');
    assert.equal(existsSync(file), true);
    const client = await freshApp(served, keychain);
    cleanups.push(() => client.close());
    assert.equal(client.welcome?.principal.kind, 'app');
    assert.ok(served.lines.every((line) => !line.includes(home)));
  });

  test('a secret slow to make doesn’t hold the socket back for long', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const keychain = fakeKeychain({
      encrypt: async (text) => {
        await held;
        return Buffer.from(`sealed:${text}`, 'utf8');
      },
    });
    const served = await serve({ keychain, appSecretWaitMs: 20 });
    const file = secretFile(served.userData);
    assert.equal(existsSync(file), false);
    assert.deepEqual(served.lines, [
      "The app's secret is taking a while to make; not waiting for it.",
    ]);
    // Still being made: a hello waits for that same secret, not another.
    release();
    await until(() => existsSync(file));
    const client = await freshApp(served, keychain);
    cleanups.push(() => client.close());
    assert.equal(client.welcome?.principal.kind, 'app');
    assert.equal(served.lines.length, 1);
  });

  test('a secret still being made when the core closes is never written', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const keychain = fakeKeychain({
      encrypt: async (text) => {
        await held;
        return Buffer.from(`sealed:${text}`, 'utf8');
      },
    });
    const served = await serve({ keychain, appSecretWaitMs: 20 });
    const closing = served.serving.close();
    release();
    await closing;
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Another core may have the socket by now, and its own secret there.
    assert.equal(existsSync(secretFile(served.userData)), false);
    assert.equal(served.lines.length, 1);
  });

  test('a development core makes no secret for the app', async () => {
    const keychain = fakeKeychain();
    const served = await serve({ packaged: false, keychain });
    assert.equal(existsSync(secretFile(served.userData)), false);
    assert.equal(keychain.sealed + keychain.opened, 0);
  });
});

// --- Saved signatures ---------------------------------------------------------

describe('saved signatures over the socket', { timeout: 60_000 }, () => {
  const drawn = () =>
    sharp({
      create: {
        width: 300,
        height: 100,
        channels: 4,
        background: { r: 10, g: 20, b: 120, alpha: 0.5 },
      },
    })
      .png()
      .toBuffer();
  const newOne = (png: string, keep = true): { signature: NewSignature } => ({
    signature: { label: 'Jo Bloggs', kind: 'typed', png, keep },
  });

  test('one is added, listed, shown and removed, kept or not', async () => {
    const served = await serve({ dataKeychain: workingKeychain });
    const app = await appClient(served.serving.file);
    const sent = (await drawn()).toString('base64');
    const folder = path.join(served.userData, 'signatures');
    for (const keep of [true, false]) {
      const added = await call<SignatureInfo>(
        app,
        'signatures.add',
        newOne(sent, keep),
      );
      assert.equal(added.kept, keep);
      assert.equal(added.label, 'Jo Bloggs');
      assert.deepEqual([added.width, added.height], [300, 100]);
      assert.equal(
        existsSync(path.join(folder, `${added.id}.sig`)),
        keep,
        'only one kept is on disk',
      );
      const list = await call<SignatureList>(app, 'signatures.list');
      assert.deepEqual(list, { items: [added], keeps: true, note: null });
      const shown = await call<string>(app, 'signatures.picture', {
        id: added.id,
      });
      const start = 'data:image/png;base64,';
      assert.ok(shown.startsWith(start));
      const picture = await sharp(
        Buffer.from(shown.slice(start.length), 'base64'),
      ).metadata();
      assert.deepEqual(
        [picture.format, picture.width, picture.height],
        ['png', 300, 100],
      );
      const left = await call<SignatureList>(app, 'signatures.remove', {
        id: added.id,
      });
      assert.deepEqual(left.items, []);
      assert.equal(existsSync(path.join(folder, `${added.id}.sig`)), false);
    }
    // Nothing of a signature is logged.
    const logged = served.lines.join('\n');
    assert.ok(!logged.includes('Jo Bloggs'));
    assert.ok(!logged.includes(sent.slice(0, 24)));
  });

  test('one that re-encoding makes larger is refused, or can be shown', async () => {
    const { serving } = await serve({ dataKeychain: workingKeychain });
    const app = await appClient(serving.file);
    // Noise of two colours is sent as a bit a pixel, and made again as more.
    const outcomes = new Set<string>();
    for (const side of [1500, 1800, 2000]) {
      const pixels = randomBytes(side * side).map((byte) =>
        byte & 1 ? 255 : 0,
      );
      const png = await sharp(pixels, {
        raw: { width: side, height: side, channels: 1 },
      })
        .png({ palette: true, colours: 2, dither: 0, compressionLevel: 9 })
        .toBuffer();
      assert.ok(png.length < MAX_SENT_BYTES);
      try {
        const { id } = await call<SignatureInfo>(
          app,
          'signatures.add',
          newOne(png.toString('base64')),
        );
        const shown = await call<string>(app, 'signatures.picture', { id });
        assert.ok(shown.startsWith('data:image/png;base64,'));
        outcomes.add('shown');
      } catch (error) {
        assert.match((error as Error).message, /too detailed to keep/);
        outcomes.add('refused');
      }
    }
    assert.deepEqual([...outcomes].sort(), ['refused', 'shown']);
  });

  test('what can’t be kept is refused in words, and the connection carries on', async () => {
    const { serving } = await serve({ dataKeychain: workingKeychain });
    const app = await appClient(serving.file);
    const good = (await drawn()).toString('base64');
    const jpeg = await sharp(await drawn())
      .flatten()
      .jpeg()
      .toBuffer();
    const zeros = (bytes: number) => Buffer.alloc(bytes).toString('base64');
    const tooLarge = 'This picture is too large to keep.';
    const notPng =
      'A signature must be a PNG picture, at most 4,096 pixels across.';
    for (const [what, png, message] of [
      ['a JPEG', jpeg.toString('base64'), notPng],
      ['the most that is sent, not a PNG', zeros(MAX_SENT_BYTES), notPng],
      ['a byte too large', zeros(MAX_SENT_BYTES + 1), tooLarge],
      ['too large for one message', zeros(2 * 1024 * 1024), tooLarge],
      [
        'broken base64',
        `${good.slice(0, -5)}!`,
        'This signature can’t be kept.',
      ],
      [
        'a data: URL',
        `data:image/png;base64,${good}`,
        'This signature can’t be kept.',
      ],
    ] as const) {
      await assert.rejects(
        call(app, 'signatures.add', newOne(png)),
        (error: unknown) =>
          error instanceof CoreCallError && error.message === message,
        what,
      );
      assert.equal(app.state, 'connected', what);
    }
    const list = await call<SignatureList>(app, 'signatures.list');
    assert.deepEqual(list.items, []);
  });
});

// --- The schema --------------------------------------------------------------

describe('the API schema', { timeout: 60_000 }, () => {
  test('names every method in the method table, each with its scope, and no others', async () => {
    const { core } = await serve();
    const { service, screens } = fakeLauncherService();
    // The launcher's service runs in the core once it moves there; its
    // methods are part of the API already.
    addLauncherMethods(core.registry, { service, screens });
    // And Pad's, which come with the launcher's service.
    addPadMethods(core.registry, {
      pad: new Proxy({} as Parameters<typeof addPadMethods>[1]['pad'], {
        get: () => () => assert.fail('never run'),
      }),
    });
    // And the recipes', kept in the same database.
    addRecipeMethods(core.registry, {
      store: new Proxy({} as Parameters<typeof addRecipeMethods>[1]['store'], {
        get: () => () => assert.fail('never run'),
      }),
      fileOfToken: () => assert.fail('never run'),
      saveFolder: () => assert.fail('never run'),
    });
    // And those an AI app reaches them by.
    addAppRecipeMethods(core.registry, {
      store: new Proxy(
        {} as Parameters<typeof addAppRecipeMethods>[1]['store'],
        { get: () => () => assert.fail('never run') },
      ),
      grantOf: () => assert.fail('never run'),
      optionsOf: () => assert.fail('never run'),
      grantFiles: new Proxy(
        {} as Parameters<typeof addAppRecipeMethods>[1]['grantFiles'],
        { get: () => () => assert.fail('never run') },
      ),
    });
    // And the projects', kept beside it.
    addProjectMethods(core.registry, {
      store: new Proxy({} as Parameters<typeof addProjectMethods>[1]['store'], {
        get: () => () => assert.fail('never run'),
      }),
      opener: new Proxy(
        {} as Parameters<typeof addProjectMethods>[1]['opener'],
        {
          get: () => () => assert.fail('never run'),
        },
      ),
    });
    // And the folder rules', kept beside it.
    addRuleMethods(core.registry, {
      rules: new Proxy({} as Parameters<typeof addRuleMethods>[1]['rules'], {
        get: () => () => assert.fail('never run'),
      }),
    });
    // And Search Recordings', whose words are kept beside it.
    addRecordingSearchMethods(core.registry, {
      index: new Proxy(
        {} as Parameters<typeof addRecordingSearchMethods>[1]['index'],
        { get: () => () => assert.fail('never run') },
      ),
      library: { fileOf: () => assert.fail('never run') },
    });
    // And Shortcuts' actions, which run recipes.
    addShortcutMethods(core.registry, {
      tasks: new Proxy(
        {} as Parameters<typeof addShortcutMethods>[1]['tasks'],
        {
          get: () => () => assert.fail('never run'),
        },
      ),
      recipes: { list: () => assert.fail('never run') },
    });
    // And Disk Tidy's, which come with it too.
    const never = new Proxy(
      {},
      { get: () => () => assert.fail('never run') },
    ) as never;
    addTidyMethods(core.registry, {
      tidy: { disk: never, duplicates: never, apps: never },
    });
    // So are the core's own, which its process adds with its life.
    addCoreMethods(core.registry, {
      life: {
        status: () => assert.fail('never run'),
        stop: () => assert.fail('never run'),
        quit: () => assert.fail('never run'),
      },
      restartWhenIdle: () => assert.fail('never run'),
    });
    const names = core.registry.names();
    assert.deepEqual(Object.keys(schema.methods).sort(), [...names].sort());
    for (const name of launcherMethodNames)
      assert.ok(schema.methods[name], name);

    // The scope each states: refused when every scope but that one is held,
    // which is checked before params, so nothing runs.
    const app: Principal = { kind: 'app' };
    const grant: Principal = { kind: 'grant', grant: 'g', name: 'G' };
    const shortcuts: Principal = { kind: 'shortcuts' };
    for (const name of names) {
      const scope = schema.methods[name].scope as Scope;
      assert.ok(allScopes.includes(scope), name);
      const ctx = (held: Scope[]): CallContext => ({
        principal:
          scope === 'files.granted'
            ? grant
            : scope === 'shortcuts'
              ? shortcuts
              : app,
        scopes: new Set(held),
        owner: ownerKey('schema', '0'),
        signal: AbortSignal.abort(),
        audit: () => {},
      });
      const outcome = await core.registry.call(
        name,
        ctx(allScopes.filter((each) => each !== scope)),
        Symbol('never read'),
      );
      assert.ok('error' in outcome && outcome.error.code === -32003, name);
      // With only that one, the scope passes: what fails is the params.
      const allowed = await core.registry.call(
        name,
        ctx([scope]),
        Symbol('never read'),
      );
      assert.ok(
        !('error' in allowed) || allowed.error.code !== -32003,
        `${name} needs more than ${scope}`,
      );
    }
  });

  test('no method takes bytes in its params, which JSON can’t carry', async () => {
    // Bytes reach a method as base64. Where its check gives bytes, what is
    // sent is said in WIRE_PARAMS.
    const holdsBytes = (value: unknown, seen: Set<string>): boolean => {
      if (Array.isArray(value)) {
        return value.some((each) => holdsBytes(each, seen));
      }
      if (typeof value !== 'object' || value === null) return false;
      const { $ref, description } = value as Schema;
      if (description === BYTES_WORDS) return true;
      if ($ref && !seen.has($ref)) {
        seen.add($ref);
        const def = schema.$defs[$ref.replace('#/$defs/', '')];
        if (holdsBytes(def, seen)) return true;
      }
      return Object.values(value).some((each) => holdsBytes(each, seen));
    };
    // It is found where there is some.
    assert.ok(
      holdsBytes(
        { properties: { png: { description: BYTES_WORDS } } },
        new Set(),
      ),
    );
    for (const [name, { params }] of Object.entries(schema.methods)) {
      assert.ok(!holdsBytes(params, new Set()), `${name} takes raw bytes`);
    }

    // Params checked elsewhere say nothing of their type, so the checks for
    // bytes themselves are counted. Each file here either takes base64 too,
    // or looks at what never came from a client.
    const known: Record<string, number> = {
      // From a client, as base64 too.
      'shared/pdf/signatures.ts': 1,
      'src/methods/pad.ts': 1,
      'src/methods/recordings.ts': 2,
      // From the clipboard, the native parts and the PDF worker.
      'src/launcher/features/windowList.ts': 1,
      'src/native/keychain.ts': 1,
      'src/pdf/messages.ts': 2,
      'src/tweaks/finderKeys.ts': 1,
    };
    const check =
      /instanceof\s+(?:Uint8Array|Uint8ClampedArray|ArrayBuffer|DataView|Buffer)\b|\b(?:isBuffer|isView|isUint8Array|isArrayBuffer|isAnyArrayBuffer)\(/g;
    const found: Record<string, number> = {};
    for (const folder of ['shared', 'src']) {
      const names = await readdir(path.join(root, folder), {
        recursive: true,
      });
      for (const name of names) {
        if (!name.endsWith('.ts')) continue;
        const file = path.posix.join(folder, name);
        const text = await readFile(path.join(root, file), 'utf8');
        const count = text.match(check)?.length ?? 0;
        if (count > 0) found[file] = count;
      }
    }
    assert.deepEqual(
      found,
      known,
      'A check for bytes was added or removed. JSON carries none: what a client sends must be taken as base64 too.',
    );
  });

  test('says which text is base64, and how large a signature may be', () => {
    const { SignaturesAddParams, RecordingsAppendParams } = schema.$defs;
    const png =
      SignaturesAddParams.properties?.signature.properties?.png.description;
    assert.match(png ?? '', /^Bytes as standard base64, padded\. A PNG/);
    assert.ok(png?.includes(`at most ${MAX_SENT_BYTES} bytes`));
    assert.match(
      RecordingsAppendParams.properties?.data.description ?? '',
      /^Bytes as standard base64/,
    );
  });

  test('gives every topic its scope and payload, and the hello exchange', () => {
    assert.deepEqual(
      Object.keys(schema.topics).sort(),
      [...topicNames, LAGGED_TOPIC].sort(),
    );
    for (const topic of topicNames)
      assert.ok(schema.topics[topic].scope, topic);
    assert.ok(schema.connection.hello.params);
    assert.deepEqual(
      Object.values(schema.errors).sort(),
      [-32600, -32602, -32601, -32004, -32003, -32001, -32000].sort(),
    );
    // Every reference it makes is to a type it holds.
    const text = JSON.stringify(schema);
    for (const [, name] of text.matchAll(/"#\/\$defs\/([^"]+)"/g)) {
      assert.ok(schema.$defs[name], name);
    }
  });

  test('a capture says what it was taken of, where a client is given one', () => {
    const capture = { $ref: '#/$defs/Capture' };
    // Optional, as a capture kept before it was noted says nothing of it.
    for (const name of ['Capture', 'CaptureCard']) {
      const def = schema.$defs[name];
      assert.deepEqual(
        def.properties?.taken,
        { enum: ['area', 'window', 'screen'] },
        name,
      );
      assert.equal(def.required?.includes('taken'), false, name);
    }
    // In the push as each is taken, the list, and the cards.
    assert.deepEqual(schema.topics[CAPTURE_TOPIC].data, capture);
    assert.deepEqual(
      schema.methods['capture.list'].result.properties?.captures,
      { type: 'array', items: capture },
    );
    assert.deepEqual(schema.methods['capture.cards'].result, {
      $ref: '#/$defs/CardStack',
    });
    assert.deepEqual(schema.$defs.CardStack.properties?.cards, {
      type: 'array',
      items: { $ref: '#/$defs/CaptureCard' },
    });
    const one = {
      id: '0b6c3f1e-7a1d-4c3e-9f5a-2b8d4e6f1a2c',
      kind: 'picture',
      width: 800,
      height: 600,
      scale: 2,
      at: 1,
    };
    for (const taken of ['area', 'window', 'screen', undefined]) {
      assert.deepEqual(
        validate(schema, capture, { ...one, ...(taken && { taken }) }),
        [],
        String(taken),
      );
    }
    assert.notDeepEqual(
      validate(schema, capture, { ...one, taken: 'last-area' }),
      [],
    );
  });

  test('names every kind of client, the program it must be and the scopes it holds', () => {
    const { clients, development } = schema.connection;
    assert.deepEqual(Object.keys(clients).sort(), [
      'app',
      'cli',
      'launcher',
      'mcp',
      'shortcuts',
    ]);
    assert.deepEqual(clients.shortcuts.scopes, ['catalog.read', 'shortcuts']);
    assert.equal(clients.shortcuts.principal, 'shortcuts');
    assert.equal(clients.shortcuts.key, false);
    assert.equal(clients.shortcuts.proof, true);
    assert.match(clients.shortcuts.program, /\.shortcuts/);
    assert.ok(!clients.app.scopes.includes('shortcuts'));
    assert.deepEqual(clients.launcher.scopes, ['catalog.read', 'launcher']);
    assert.equal(clients.launcher.principal, 'launcher');
    assert.equal(clients.launcher.key, false);
    assert.equal(clients.launcher.proof, true);
    assert.match(clients.launcher.program, /app\.offlane\.launcher/);
    assert.equal(clients.app.proof, true);
    assert.ok(clients.app.scopes.includes('launcher'));
    for (const kind of ['mcp', 'cli']) {
      assert.equal(clients[kind].principal, 'grant');
      assert.equal(clients[kind].key, true);
      assert.equal(clients[kind].proof, false);
      // No grant ever holds the launcher, whatever it lists.
      assert.ok(!clients[kind].scopes.includes('launcher'), kind);
      assert.ok(!clients[kind].scopes.includes('shortcuts'), kind);
    }
    assert.equal(development.variable, 'OFFLANE_DEV_SECRET');
    assert.equal(development.file, DEV_SECRET_FILE);
    // Where a packaged launcher finds its own secret, named exactly: in the
    // login keychain, never in a group it would need a profile for.
    const { launcherSecret } = schema.connection;
    assert.equal(launcherSecret.service, 'app.offlane.launcher-secret');
    assert.equal(launcherSecret.account, 'launcher');
    assert.equal(launcherSecret.keychain, 'login');
    assert.equal(
      launcherSecret.launcher,
      'Contents/Library/LoginItems/Offlane Launcher.app',
    );
    assert.ok(!('group' in launcherSecret));
    assert.match(launcherSecret.description, /never the app's/);
    assert.match(launcherSecret.description, /kSecUseAuthenticationUIFail/);
    const { shortcutsSecret } = schema.connection;
    assert.equal(shortcutsSecret.service, 'app.offlane.shortcuts-secret');
    assert.equal(shortcutsSecret.account, 'shortcuts');
    assert.equal(shortcutsSecret.keychain, 'login');
    assert.equal(
      shortcutsSecret.extension,
      'Contents/Extensions/Offlane Shortcuts.appex',
    );
  });

  test('holds a message to its method, both ways', () => {
    const seen = conversation();
    assert.deepEqual(
      messageProblems(
        schema,
        'client',
        { jsonrpc: '2.0', id: 7, method: 'jobs.cancel', params: { id: 'x' } },
        seen,
      ),
      [],
    );
    assert.notDeepEqual(
      messageProblems(
        schema,
        'core',
        { jsonrpc: '2.0', id: 7, result: 'no' },
        seen,
      ),
      [],
    );
    assert.notDeepEqual(
      messageProblems(
        schema,
        'client',
        { jsonrpc: '2.0', id: 8, method: 'jobs.cancel', params: { id: 3 } },
        conversation(),
      ),
      [],
    );
    assert.notDeepEqual(
      messageProblems(
        schema,
        'client',
        {
          jsonrpc: '2.0',
          id: 9,
          method: 'pdf.close',
          params: { id: 'a', path: '/' },
        },
        conversation(),
      ),
      [],
    );
    assert.notDeepEqual(
      messageProblems(
        schema,
        'core',
        {
          jsonrpc: '2.0',
          method: 'event',
          params: { topic: 'tools:job-removed', data: 4 },
        },
        conversation(),
      ),
      [],
    );
    assert.deepEqual(
      validate(schema, schema.connection.hello.params, {
        protocol: [1, 1],
        client: 'mcp',
        version: '1',
        build: 'packaged',
        key: 'k',
      }),
      [],
    );
  });

  test('is written into dist as the release ships it, the same every time', async () => {
    const dir = await mkdtemp(path.join(home, 'dist-'));
    const file = await writeApiSchema(root, dir);
    assert.equal(path.basename(file), SCHEMA_FILE);
    const written = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(written, JSON.parse(JSON.stringify(schema)));
    // Nothing of this machine's in it: no folder of the person's.
    assert.ok(!readFileSync(file, 'utf8').includes(os.homedir()));
    assert.ok(!readFileSync(file, 'utf8').includes(root));
  });
});

// --- No network port anywhere ------------------------------------------------

describe('the core', () => {
  test('listens on nothing but its Unix socket', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, {
        withFileTypes: true,
      }) as Dirent[]) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.(ts|mts|cts|js|cjs|mjs)$/.test(entry.name))
          files.push(full);
      }
    };
    walk(path.join(root, 'src'));
    assert.ok(files.length > 100);
    const listens: string[] = [];
    for (const file of files) {
      let text = readFileSync(file, 'utf8');
      const where = path.relative(root, file);
      // The certificate check shakes hands with a host as a client: it may
      // take tls's connect, and nothing that serves.
      if (where === path.join('src', 'system', 'certificate.ts')) {
        const client =
          /^import \{ connect as tlsConnect, type ConnectionOptions \} from 'node:tls';$/m;
        assert.match(text, client, where);
        assert.doesNotMatch(text, /\b(createServer|Server|TLSSocket)\b/, where);
        text = text.replace(client, '');
      }
      // No server of any network kind is made.
      assert.doesNotMatch(
        text,
        /from ['"](node:)?(http|https|http2|dgram|tls)['"]/,
        `${where} imports a network server's module`,
      );
      assert.doesNotMatch(text, /\bcreateSocket\(/, where);
      for (const match of text.matchAll(/\.listen\(([^)]*)/g)) {
        const args = match[1];
        // A port, a host, or an options object naming either.
        assert.doesNotMatch(args, /^\s*\d/, `${where}: listen(${args})`);
        assert.doesNotMatch(
          args,
          /\b(port|host)\b/,
          `${where}: listen(${args})`,
        );
        assert.doesNotMatch(args, /^\s*\{/, `${where}: listen(${args})`);
        listens.push(`${where}: ${args.trim()}`);
      }
      if (/\bcreateServer\(/.test(text)) {
        assert.equal(where, path.join('src', 'transport', 'server.ts'));
        assert.match(text, /from 'node:net'/);
      }
    }
    // The socket's own: a path, in the person's folder.
    assert.ok(
      listens.some((each) => /server\.ts: file/.test(each)),
      listens.join('\n'),
    );
  });
});

// --- A client by hand --------------------------------------------------------

type HandClient = {
  socket: Socket;
  send: (message: unknown) => void;
  next: () => Promise<unknown>;
  closed: Promise<void>;
};

/**
 * A client with nothing of the core's: frames are written and read here, a
 * 4-byte big-endian length, a byte of kind and the JSON, and every message
 * either way is held to the schema.
 */
async function handClient(file: string): Promise<HandClient> {
  const socket = dial(file);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('error', reject);
  });
  cleanups.push(() => socket.destroy());
  const seen = conversation();
  const read: unknown[] = [];
  const waiting: ((message: unknown) => void)[] = [];
  let buffer = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 5) {
      const length = buffer.readUInt32BE(0);
      if (buffer.length < 5 + length) break;
      assert.equal(buffer[4], 0, 'the core sent bytes no one asked for');
      const message = JSON.parse(
        buffer.subarray(5, 5 + length).toString('utf8'),
      );
      buffer = buffer.subarray(5 + length);
      fits('core', message, seen);
      const wake = waiting.shift();
      if (wake) wake(message);
      else read.push(message);
    }
  });
  socket.on('error', () => {});
  const closed = new Promise<void>((resolve) =>
    socket.once('close', () => resolve()),
  );
  return {
    socket,
    closed,
    send: (message) => {
      fits('client', message, seen);
      const body = Buffer.from(JSON.stringify(message), 'utf8');
      const header = Buffer.alloc(5);
      header.writeUInt32BE(body.length, 0);
      header[4] = 0;
      socket.write(Buffer.concat([header, body]));
    },
    next: () =>
      read.length > 0
        ? Promise.resolve(read.shift())
        : new Promise((resolve, reject) => {
            const timer = setTimeout(
              () => reject(new Error('No answer.')),
              5_000,
            );
            waiting.push((message) => {
              clearTimeout(timer);
              resolve(message);
            });
          }),
  };
}
