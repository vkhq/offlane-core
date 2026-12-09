// SPDX-License-Identifier: GPL-3.0-or-later
// Events: who may follow which topic, which jobs each caller hears of, and a
// connection that stops reading. The router is tested first with a fake
// connection whose unsent bytes the test sets, then on a real Unix socket
// with real sessions, where a client that stops reading still gets the
// answers to its calls and is told it lagged.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { ownerKey, type OwnerKey } from '../shared/core/owner';
import { scopesFor, type Principal } from '../shared/core/principal';
import { grantableScopes, type Scope } from '../shared/core/scopes';
import {
  APP_OPEN_TOPIC,
  APP_SHOW_TOPIC,
  CORE_QUITTING_TOPIC,
  isTopic,
  jobIdOf,
  LAGGED_TOPIC,
  topicNames,
  topicRules,
  topicsParam,
} from '../shared/core/topics';
import { ErrorCode, type Message } from '../shared/core/wire';
import { Registry } from '../src/api/registry';
import { CORE_TOPICS } from '../src/compose';
import {
  EventRouter,
  type EventSink,
  type Follower,
  type JobOwner,
  SEND_CAP_BYTES,
} from '../src/transport/events';
import {
  encodeMessage,
  MessageReader,
  type Incoming,
} from '../src/transport/frames';
import { proofFor, type FoundGrant } from '../src/transport/handshake';
import { listen, type CoreServer } from '../src/transport/server';
import { Sessions } from '../src/transport/session';

// ---------------------------------------------------------------------------
// The router alone, with fake connections.

type FakeSink = EventSink & {
  sent: { topic: string; data: unknown }[];
  unsent: number;
  closed: boolean;
};

const fakeSink = (): FakeSink => {
  const sink = {
    sent: [] as { topic: string; data: unknown }[],
    unsent: 0,
    closed: false,
    send(message: Message) {
      const params = (message as { params: { topic: string; data: unknown } })
        .params;
      sink.sent.push(params);
      return true;
    },
  };
  return sink;
};

const APP: Principal = { kind: 'app' };
const grant = (id: string): Principal => ({
  kind: 'grant',
  grant: id,
  name: id,
});

const follower = (
  connection: string,
  principal: Principal,
  scopes: readonly Scope[] | ReadonlySet<Scope> = scopesFor(principal, [
    ...grantableScopes,
  ]),
): Follower => ({ connection, principal, scopes: new Set(scopes) });

const jobId = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

/** A router whose tool jobs belong to the owners the test sets. */
const routerWith = (owners = new Map<string, JobOwner>()) => {
  const log: string[] = [];
  const router = new EventRouter({
    jobOwner: (jobs, id) => (jobs === 'tools' ? owners.get(id) : undefined),
    drainCheckMs: 5,
    log: (line) => log.push(line),
  });
  return { router, owners, log };
};

const subscribe = (
  events: ReturnType<EventRouter['attach']>,
  topics: unknown[],
) => events.call('subscribe', { topics });

const until = async (what: () => boolean, ms = 3_000) => {
  const end = Date.now() + ms;
  while (!what()) {
    if (Date.now() > end) throw new Error('Timed out waiting.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

test('every topic the core says has a rule, and every rule a known scope', () => {
  for (const topic of CORE_TOPICS) assert.ok(isTopic(topic), topic);
  for (const topic of topicNames) {
    assert.ok(topicRules[topic].scope.length > 0);
  }
  assert.ok(!isTopic(LAGGED_TOPIC), 'lagged is told, never followed');
  assert.ok(!isTopic('toString'), 'only the table’s own names');
});

test('says whether the app follows a topic, and tells of each topic newly followed once answered', async () => {
  const { router } = routerWith();
  const followed: string[] = [];
  router.onFollow((topic, principal) =>
    followed.push(`${principal.kind} ${topic}`),
  );
  assert.equal(router.follows(APP_OPEN_TOPIC, 'app'), false);
  // A launcher may not follow it at all; a grant neither.
  const launcher = router.attach(
    follower('c1', { kind: 'launcher' }),
    fakeSink(),
  );
  const refused = subscribe(launcher, [APP_OPEN_TOPIC]);
  assert.equal(
    refused && 'error' in refused && refused.error.code,
    ErrorCode.forbidden,
  );
  const app = router.attach(follower('c2', APP), fakeSink());
  assert.ok(subscribe(app, [APP_OPEN_TOPIC, APP_SHOW_TOPIC]));
  // Only after the answer has gone.
  assert.deepEqual(followed, []);
  assert.equal(router.follows(APP_OPEN_TOPIC, 'app'), true);
  assert.equal(router.follows(APP_OPEN_TOPIC, 'launcher'), false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(followed, [
    `app ${APP_OPEN_TOPIC}`,
    `app ${APP_SHOW_TOPIC}`,
  ]);
  // Following again is nothing new.
  subscribe(app, [APP_OPEN_TOPIC]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(followed.length, 2);
  app.close();
  assert.equal(router.follows(APP_OPEN_TOPIC, 'app'), false);
});

test('the core quitting is told to the app and the launcher, never to an AI app', () => {
  const { router } = routerWith();
  assert.deepEqual(topicRules[CORE_QUITTING_TOPIC], {
    scope: 'launcher',
    kind: 'stream',
  });
  const appSink = fakeSink();
  const launcherSink = fakeSink();
  const app = router.attach(follower('c1', APP), appSink);
  const launcher = router.attach(
    follower('c2', { kind: 'launcher' }),
    launcherSink,
  );
  assert.ok(subscribe(app, [CORE_QUITTING_TOPIC]));
  assert.ok(subscribe(launcher, [CORE_QUITTING_TOPIC]));
  // Not even a grant handed the launcher's scope by mistake.
  const ai = router.attach(
    follower('c3', grant('g1'), [...grantableScopes, 'launcher']),
    fakeSink(),
  );
  const refused = subscribe(ai, [CORE_QUITTING_TOPIC]);
  assert.equal(
    refused && 'error' in refused && refused.error.code,
    ErrorCode.forbidden,
  );
  router.publish({ topic: CORE_QUITTING_TOPIC, data: {} });
  assert.deepEqual(appSink.sent, [{ topic: CORE_QUITTING_TOPIC, data: {} }]);
  assert.deepEqual(launcherSink.sent, [
    { topic: CORE_QUITTING_TOPIC, data: {} },
  ]);
});

test('a grant may follow only topics under scopes a grant may hold', () => {
  const { router } = routerWith();
  // Even a grant handed every scope by mistake.
  const greedy = follower('c1', grant('g1'), [
    'catalog.read',
    'tools.run',
    'jobs.own',
    'jobs.all',
    'files.granted',
    'files.tokens',
    'downloads',
    'history',
    'settings',
    'toolkits',
    'storage',
    'pdf.docs',
    'signatures',
    'grants.manage',
    'core.control',
    'launcher',
  ]);
  const never: Scope[] = [
    'files.tokens',
    'history',
    'settings',
    'toolkits',
    'storage',
    'grants.manage',
    'core.control',
    'launcher',
  ];
  for (const topic of topicNames) {
    const events = router.attach(greedy, fakeSink());
    const answer = subscribe(events, [topic]);
    const scope = topicRules[topic].scope;
    if (never.includes(scope) || !grantableScopes.includes(scope)) {
      assert.equal(
        answer && 'error' in answer && answer.error.code,
        ErrorCode.forbidden,
        topic,
      );
    } else {
      assert.ok(answer && 'result' in answer, topic);
    }
    events.close();
  }
  assert.equal(router.followers, 0);
});

test('a grant never receives sessions:changed, the launcher’s topics or yt-dlp’s', () => {
  const { router } = routerWith();
  const appSink = fakeSink();
  const app = router.attach(follower('app1', APP, scopesFor(APP)), appSink);
  assert.ok(
    'result' in
      subscribe(app, [
        'sessions:changed',
        'launcher:held',
        'external:changed',
      ])!,
  );
  const grantSink = fakeSink();
  const ai = router.attach(follower('c1', grant('g1')), grantSink);
  for (const topic of [
    'sessions:changed',
    'launcher:held',
    'external:changed',
  ]) {
    const answer = subscribe(ai, [topic]);
    assert.equal(
      answer && 'error' in answer && answer.error.code,
      ErrorCode.forbidden,
    );
  }
  router.publish({ topic: 'sessions:changed', data: null });
  router.publish({ topic: 'launcher:held', data: null });
  router.publish({ topic: 'external:changed', data: { ytdlp: {} } });
  assert.equal(appSink.sent.length, 3);
  assert.equal(grantSink.sent.length, 0);
});

test('a list with one topic it may not follow, or one unknown, changes nothing', () => {
  const { router } = routerWith();
  const ai = router.attach(follower('c1', grant('g1')), fakeSink());
  const mixed = subscribe(ai, ['toolkits:changed', 'sessions:changed']);
  assert.equal(
    mixed && 'error' in mixed && mixed.error.code,
    ErrorCode.forbidden,
  );
  const unknown = subscribe(ai, ['toolkits:changed', 'no:such']);
  assert.equal(
    unknown && 'error' in unknown && unknown.error.code,
    ErrorCode.badParams,
  );
  for (const bad of [
    null,
    {},
    { topics: [] },
    { topics: 'x' },
    [],
    { topics: [1] },
  ]) {
    const answer = ai.call('subscribe', bad);
    assert.equal(
      answer && 'error' in answer && answer.error.code,
      ErrorCode.badParams,
    );
  }
  assert.equal(router.followers, 0);
  // Any other method is not the router's to answer.
  assert.equal(ai.call('tools.run', {}), null);
});

test('topics are checked as untrusted, and repeats are counted once', () => {
  assert.deepEqual(topicsParam({ topics: ['mac:changed', 'mac:changed'] }), [
    'mac:changed',
  ]);
  assert.throws(() =>
    topicsParam({ topics: Array.from({ length: 1000 }, () => 'mac:changed') }),
  );
  assert.throws(() => topicsParam({ topics: ['__proto__'] }));
  assert.equal(jobIdOf(topicRules['tools:job-updated'], { id: 'a' }), 'a');
  assert.equal(jobIdOf(topicRules['tools:job-removed'], 'a'), 'a');
  assert.equal(jobIdOf(topicRules['tools:job-removed'], { id: 'a' }), null);
  assert.equal(jobIdOf(topicRules['tools:job-updated'], 'a'), null);
  assert.equal(jobIdOf(topicRules['mac:changed'], { id: 'a' }), null);
});

test('a grant hears only of its own jobs, and of each going; the app of all', () => {
  const { router, owners } = routerWith();
  const mine = jobId(1);
  const theirs = jobId(2);
  const nobodys = jobId(3);
  owners.set(mine, { owner: ownerKey('c1', '0'), held: true });
  owners.set(theirs, { owner: ownerKey('c2', '0'), held: true });

  const appSink = fakeSink();
  const app = router.attach(follower('app1', APP, scopesFor(APP)), appSink);
  const aSink = fakeSink();
  const a = router.attach(follower('c1', grant('g1')), aSink);
  const bSink = fakeSink();
  const b = router.attach(follower('c2', grant('g2')), bSink);
  const topics = ['tools:job-updated', 'tools:job-removed'];
  for (const events of [app, a, b])
    assert.ok('result' in subscribe(events, topics)!);

  for (const id of [mine, theirs, nobodys]) {
    router.publish({
      topic: 'tools:job-updated',
      data: { id, status: 'running' },
    });
  }
  assert.deepEqual(
    aSink.sent.map((e) => (e.data as { id: string }).id),
    [mine],
  );
  assert.deepEqual(
    bSink.sent.map((e) => (e.data as { id: string }).id),
    [theirs],
  );
  assert.equal(appSink.sent.length, 3);

  // Once a job has gone the queue no longer says whose it was; the
  // connection that was told of it still hears it go, and no other does.
  owners.delete(mine);
  owners.delete(theirs);
  router.publish({ topic: 'tools:job-removed', data: mine });
  router.publish({ topic: 'tools:job-removed', data: theirs });
  router.publish({ topic: 'tools:job-removed', data: nobodys });
  assert.deepEqual(aSink.sent.slice(1), [
    { topic: 'tools:job-removed', data: mine },
  ]);
  assert.deepEqual(bSink.sent.slice(1), [
    { topic: 'tools:job-removed', data: theirs },
  ]);
  assert.equal(appSink.sent.length, 6);
  // Heard once: a second removal of the same id is no longer its.
  router.publish({ topic: 'tools:job-removed', data: mine });
  assert.equal(aSink.sent.length, 2);
});

test('a job let go by its connection, or of no known owner, is never a grant’s', () => {
  const { router, owners } = routerWith();
  const id = jobId(7);
  owners.set(id, { owner: ownerKey('c1', '0'), held: false });
  const sink = fakeSink();
  const ai = router.attach(follower('c1', grant('g1')), sink);
  subscribe(ai, ['tools:job-updated', 'dl:job-updated']);
  router.publish({ topic: 'tools:job-updated', data: { id } });
  // Downloads don't say yet who started them: no grant hears of one.
  router.publish({ topic: 'dl:job-updated', data: { id: jobId(8) } });
  router.publish({ topic: 'tools:job-updated', data: { status: 'no id' } });
  assert.equal(sink.sent.length, 0);
});

test('an owner lookup that throws tells no one but those who see every job', () => {
  const router = new EventRouter({
    jobOwner: () => {
      throw new Error('broken');
    },
  });
  const appSink = fakeSink();
  const app = router.attach(follower('app1', APP, scopesFor(APP)), appSink);
  const aiSink = fakeSink();
  const ai = router.attach(follower('c1', grant('g1')), aiSink);
  subscribe(app, ['tools:job-updated']);
  subscribe(ai, ['tools:job-updated']);
  router.publish({ topic: 'tools:job-updated', data: { id: jobId(1) } });
  assert.equal(appSink.sent.length, 1);
  assert.equal(aiSink.sent.length, 0);
});

test('an event addressed to one caller reaches its connection and no other', () => {
  const { router } = routerWith();
  const one = fakeSink();
  const two = fakeSink();
  const a = router.attach(follower('app1', APP, scopesFor(APP)), one);
  const b = router.attach(follower('app2', APP, scopesFor(APP)), two);
  subscribe(a, ['tools:preview-progress']);
  subscribe(b, ['tools:preview-progress']);
  const owner: OwnerKey = ownerKey('app2', '3');
  router.publish({
    topic: 'tools:preview-progress',
    data: { id: jobId(1), percent: 50 },
    owner,
  });
  assert.equal(one.sent.length, 0);
  assert.equal(two.sent.length, 1);
});

test('the same state twice in a row is told once; pings every time', () => {
  const { router } = routerWith();
  const sink = fakeSink();
  const app = router.attach(follower('app1', APP, scopesFor(APP)), sink);
  subscribe(app, ['engines:changed', 'sessions:changed']);
  router.publish({ topic: 'engines:changed', data: { a: 1 } });
  router.publish({ topic: 'engines:changed', data: { a: 1 } });
  router.publish({ topic: 'engines:changed', data: { a: 2 } });
  router.publish({ topic: 'engines:changed', data: { a: 1 } });
  router.publish({ topic: 'sessions:changed', data: null });
  router.publish({ topic: 'sessions:changed', data: null });
  assert.deepEqual(
    sink.sent.map((e) => [e.topic, e.data]),
    [
      ['engines:changed', { a: 1 }],
      ['engines:changed', { a: 2 }],
      ['engines:changed', { a: 1 }],
      ['sessions:changed', null],
      ['sessions:changed', null],
    ],
  );
});

test('an event with no rule is sent to no one, and said once in the log', () => {
  const { router, log } = routerWith();
  const sink = fakeSink();
  const app = router.attach(follower('app1', APP, scopesFor(APP)), sink);
  subscribe(app, ['mac:changed']);
  router.publish({ topic: 'secret:thing', data: 1 });
  router.publish({ topic: 'secret:thing', data: 2 });
  assert.equal(sink.sent.length, 0);
  assert.equal(log.filter((line) => line.includes('secret:thing')).length, 1);
});

test('a connection behind loses steps, keeps the latest state, and is told it lagged', async () => {
  const { router } = routerWith();
  const sink = fakeSink();
  const app = router.attach(follower('app1', APP, scopesFor(APP)), sink);
  subscribe(app, ['tools:job-updated', 'toolkits:changed', 'sessions:changed']);
  router.publish({ topic: 'tools:job-updated', data: { id: jobId(1), n: 0 } });
  sink.unsent = SEND_CAP_BYTES + 1;
  for (let n = 1; n <= 5; n += 1) {
    router.publish({ topic: 'tools:job-updated', data: { id: jobId(1), n } });
    router.publish({ topic: 'toolkits:changed', data: { n } });
    router.publish({ topic: 'sessions:changed', data: null });
  }
  assert.equal(sink.sent.length, 1, 'nothing more while it is behind');
  sink.unsent = 0;
  await until(() => sink.sent.length > 1);
  assert.deepEqual(sink.sent.slice(1), [
    { topic: LAGGED_TOPIC, data: { dropped: 5 } },
    { topic: 'toolkits:changed', data: { n: 5 } },
    { topic: 'sessions:changed', data: null },
  ]);
  // Caught up: events flow again, and nothing is told twice.
  router.publish({ topic: 'tools:job-updated', data: { id: jobId(1), n: 6 } });
  assert.equal(sink.sent.length, 5);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(sink.sent.length, 5);
});

test('a held state is replaced by a newer one sent once it has caught up', () => {
  const { router } = routerWith();
  const sink = fakeSink();
  const app = router.attach(follower('app1', APP, scopesFor(APP)), sink);
  subscribe(app, ['mac:changed']);
  sink.unsent = SEND_CAP_BYTES + 1;
  router.publish({ topic: 'mac:changed', data: { n: 1 } });
  sink.unsent = 0;
  router.publish({ topic: 'mac:changed', data: { n: 2 } });
  assert.deepEqual(sink.sent, [{ topic: 'mac:changed', data: { n: 2 } }]);
  app.close();
});

test('unsubscribing and closing stop every event, and leave nothing behind', async () => {
  const { router } = routerWith();
  const sink = fakeSink();
  const app = router.attach(follower('app1', APP, scopesFor(APP)), sink);
  const answer = subscribe(app, ['mac:changed', 'toolkits:changed']);
  assert.deepEqual(answer && 'result' in answer && answer.result, {
    topics: ['mac:changed', 'toolkits:changed'],
  });
  const left = app.call('unsubscribe', { topics: ['mac:changed'] });
  assert.deepEqual(left && 'result' in left && left.result, {
    topics: ['toolkits:changed'],
  });
  router.publish({ topic: 'mac:changed', data: 1 });
  assert.equal(sink.sent.length, 0);
  // Behind when it closes: its watch stops too.
  sink.unsent = SEND_CAP_BYTES + 1;
  router.publish({ topic: 'toolkits:changed', data: 1 });
  app.close();
  assert.equal(router.followers, 0);
  sink.unsent = 0;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(sink.sent.length, 0);
  const after = subscribe(app, ['mac:changed']);
  assert.ok(after && 'error' in after);
  assert.equal(router.followers, 0);
});

test('an event that can’t be sent is counted as missed, and others still go', async () => {
  const { router } = routerWith();
  const good = fakeSink();
  const bad = fakeSink();
  let fail = true;
  const send = bad.send.bind(bad);
  bad.send = (message) => {
    if (fail) throw new Error('too large');
    return send(message);
  };
  const a = router.attach(follower('app1', APP, scopesFor(APP)), good);
  const b = router.attach(follower('app2', APP, scopesFor(APP)), bad);
  subscribe(a, ['tools:job-updated']);
  subscribe(b, ['tools:job-updated']);
  router.publish({ topic: 'tools:job-updated', data: { id: jobId(1) } });
  assert.equal(good.sent.length, 1);
  fail = false;
  router.publish({ topic: 'tools:job-updated', data: { id: jobId(2) } });
  assert.deepEqual(bad.sent[0], { topic: LAGGED_TOPIC, data: { dropped: 1 } });
  assert.equal(bad.sent.length, 2);
});

// ---------------------------------------------------------------------------
// On a real socket, through real sessions.

const uid = process.getuid?.() ?? 0;
let root = '';
let count = 0;
const servers: CoreServer[] = [];

before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'olc-evt-')));
});
after(async () => {
  await Promise.all(servers.map((server) => server.close()));
  await rm(root, { recursive: true, force: true });
});

const appSecret = randomBytes(32);
const KEY = 'olk_events_test_key';
const grants: Record<string, FoundGrant> = {
  [KEY]: { id: 'g1', name: 'Claude', scopes: [...grantableScopes] },
};

/** What the fake peer check takes the next connection for. */
let nextPeer: 'own' | 'bridge' = 'own';

const serve = async () => {
  const base = path.join(root, `c${(count += 1)}`);
  await mkdir(base);
  const file = path.join(base, 'run', 'core.sock');
  const registry = new Registry({ hidden: [root] });
  registry.add({
    name: 'test.echo',
    scope: 'catalog.read',
    params: (raw) => raw,
    run: (_ctx, params) => params,
  });
  const router = new EventRouter({ drainCheckMs: 10 });
  const sessions = new Sessions({
    call: (name, ctx, params) => registry.call(name, ctx, params),
    handshake: {
      packaged: true,
      version: '1.2.0',
      appSecret: async () => appSecret,
      devSecret: () => null,
      grants: (key) => grants[key] ?? null,
    },
    forgetConnection: () => {},
    events: router.attach,
  });
  const server = await listen(file, {
    uid,
    packaged: true,
    verifyPeer: () => {
      const code = nextPeer;
      nextPeer = 'own';
      return { uid, pid: 4321, code };
    },
    onConnection: sessions.serve,
    onLost: () => {},
  });
  servers.push(server);
  return { file, router, sessions };
};

/** A message the client read: the core never sends these tests bytes. */
type Read = Exclude<Incoming, { type: 'binary' }>;

type Client = {
  socket: Socket;
  read: Read[];
  next: () => Promise<Read>;
  call: (id: number, method: string, params?: unknown) => void;
};

const dial = async (file: string, as: 'app' | 'mcp'): Promise<Client> => {
  // The bridge is the signed program an AI app's key comes through.
  nextPeer = as === 'mcp' ? 'bridge' : 'own';
  const socket = connect(file);
  const reader = new MessageReader('client');
  const read: Read[] = [];
  let taken = 0;
  socket.on('data', (chunk: Buffer) => {
    for (const incoming of reader.push(chunk)) {
      if (incoming.type !== 'binary') read.push(incoming);
    }
  });
  socket.on('error', () => {});
  await new Promise((resolve) => socket.once('connect', resolve));
  const next = async () => {
    await until(() => read.length > taken);
    return read[taken++];
  };
  const call = (id: number, method: string, params?: unknown) =>
    socket.write(encodeMessage({ jsonrpc: '2.0', id, method, params }));
  const challenge = (await next()).message as {
    params: { nonce: string; connection: string };
  };
  const hello =
    as === 'app'
      ? {
          protocol: [1, 1],
          client: 'app',
          version: '2.0.0',
          build: 'packaged',
          proof: proofFor(
            appSecret,
            Buffer.from(challenge.params.nonce, 'hex'),
            challenge.params.connection,
          ).toString('hex'),
        }
      : {
          protocol: [1, 1],
          client: 'mcp',
          version: '1.0.0',
          build: 'packaged',
          key: KEY,
        };
  call(1, 'hello', hello);
  const welcome = (await next()).message as { result?: unknown };
  assert.ok(welcome.result, JSON.stringify(welcome));
  return { socket, read, next, call };
};

type Answer = { id: number; result?: unknown; error?: { code: number } };

test('over the socket, a grant is refused History’s topic and hears only what it may', async (t) => {
  const { file, router } = await serve();
  const app = await dial(file, 'app');
  t.after(() => app.socket.destroy());
  app.call(2, 'subscribe', {
    topics: ['sessions:changed', 'toolkits:changed'],
  });
  const appAnswer = (await app.next()).message as Answer;
  assert.deepEqual(appAnswer.result, {
    topics: ['sessions:changed', 'toolkits:changed'],
  });

  const ai = await dial(file, 'mcp');
  t.after(() => ai.socket.destroy());
  ai.call(2, 'subscribe', { topics: ['sessions:changed'] });
  const refused = (await ai.next()).message as Answer;
  assert.equal(refused.error?.code, ErrorCode.forbidden);
  ai.call(3, 'subscribe', { topics: ['toolkits:changed'] });
  assert.ok(((await ai.next()).message as Answer).result);

  router.publish({ topic: 'sessions:changed', data: null });
  router.publish({ topic: 'toolkits:changed', data: [{ id: 'media' }] });
  const first = (await app.next()).message as {
    method: string;
    params: unknown;
  };
  assert.equal(first.method, 'event');
  assert.deepEqual(first.params, { topic: 'sessions:changed', data: null });
  const told = (await ai.next()).message as { method: string; params: unknown };
  assert.deepEqual(told.params, {
    topic: 'toolkits:changed',
    data: [{ id: 'media' }],
  });
  // A call after the events is answered: the grant never heard of History.
  ai.call(4, 'test.echo', { x: 1 });
  const echo = (await ai.next()).message as Answer;
  assert.equal(echo.id, 4);
});

test('a client that stops reading gets every answer, and is told it lagged', async (t) => {
  const { file, router } = await serve();
  const app = await dial(file, 'app');
  t.after(() => app.socket.destroy());
  app.call(2, 'subscribe', { topics: ['tools:job-updated'] });
  assert.ok(((await app.next()).message as Answer).result);

  // It stops reading, then asks something while the core says a great deal.
  app.socket.pause();
  const pad = 'x'.repeat(64 * 1024);
  const total = 300; // about 19 MiB, far past the cap.
  for (let n = 0; n < total; n += 1) {
    router.publish({ topic: 'tools:job-updated', data: { id: jobId(n), pad } });
  }
  app.call(3, 'test.echo', { still: 'answered' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  app.socket.resume();

  await until(
    () =>
      app.read.some(
        (m) => m.type === 'response' && (m.message as Answer).id === 3,
      ) &&
      app.read.some(
        (m) =>
          m.type === 'notification' &&
          (m.message as { params: { topic: string } }).params.topic ===
            LAGGED_TOPIC,
      ),
    10_000,
  );
  const events = app.read.filter(
    (m) =>
      m.type === 'notification' &&
      (m.message as { method: string }).method === 'event',
  );
  const lagged = events.find(
    (m) =>
      (m.message as { params: { topic: string } }).params.topic ===
      LAGGED_TOPIC,
  )!;
  const { dropped } = (
    lagged.message as { params: { data: { dropped: number } } }
  ).params.data;
  const jobs = events.length - 1;
  assert.ok(dropped > 0, 'some were dropped');
  assert.equal(jobs + dropped, total, 'every event sent or counted');
  assert.ok(jobs * pad.length < SEND_CAP_BYTES * 2, 'the core held little');
  const echo = app.read.find(
    (m) => m.type === 'response' && (m.message as Answer).id === 3,
  )!;
  assert.deepEqual((echo.message as Answer).result, { still: 'answered' });
});

test('closing a connection drops its subscriptions', async () => {
  const { file, router, sessions } = await serve();
  const app = await dial(file, 'app');
  app.call(2, 'subscribe', { topics: ['mac:changed'] });
  await app.next();
  assert.equal(router.followers, 1);
  app.socket.destroy();
  await until(() => sessions.size === 0);
  assert.equal(router.followers, 0);
  router.publish({ topic: 'mac:changed', data: {} });
});
