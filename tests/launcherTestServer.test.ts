// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's test server, as a launcher in another language meets it: on
// a real socket, framed by hand with nothing of the client library, as a
// `launcher` client proving itself with the development secret. It serves the
// scripted session (type and see apps, run a command, fill in and send the
// Create Quicklink form and find the quicklink, a timer reaching the menu,
// copied text becoming a clipboard row), every message fitting the API's
// schema; it refuses a launcher without the secret; it starts as a program
// and goes on SIGTERM, leaving nothing. The fixture messages and golden
// frames in tests/fixtures/launcher are checked here too, and recorded again
// from this session with OFFLANE_RECORD_LAUNCHER_FIXTURES=1.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { connect as dial, type Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
  apiSchema,
  type ApiSchema,
  conversation,
  type FixtureMessage,
  launcherMessages,
  LAUNCHER_MESSAGES,
  messageProblems,
} from '../scripts/api-schema';
import type { Message } from '../shared/core/wire';
import type { NativeSearchAnswer } from '../shared/core/launcherApi';
import type { RunResult } from '../shared/launcher/types';
import type { LauncherView } from '../shared/launcher/views';
import { version } from '../package.json';
import {
  FixturePasteboard,
  fixtureIndex,
  fixtureMdfind,
  LAUNCHER_WORLD,
  readArgs,
  startLauncherTestServer,
  type TestServer,
} from '../src/launcher/testServer';
import {
  nativeVerifyPeer,
  type PeerAddon,
  requirementsFor,
  verifyPeerWith,
} from '../src/native/peer';
import { serveCore } from '../src/serve';
import {
  encodeBinary,
  encodeMessage,
  MessageReader,
} from '../src/transport/frames';
import { peerMayClaim, proofFor } from '../src/transport/handshake';

const root = path.resolve(__dirname, '..');
const FIXTURES = path.join(root, 'tests', 'fixtures', 'launcher');
const RECORD = process.env.OFFLANE_RECORD_LAUNCHER_FIXTURES === '1';

let home = '';
let schema: ApiSchema;
const cleanups: (() => unknown)[] = [];

before(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'olc-lts-')));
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

const newSecret = () => randomBytes(32).toString('hex');
let made = 0;

/** A server on a socket of this test's own, with a clipboard it copies to. */
async function served(peerAddon?: PeerAddon | null): Promise<{
  server: TestServer;
  secret: string;
  pasteboard: FixturePasteboard;
}> {
  const secret = newSecret();
  const pasteboard = new FixturePasteboard();
  const server = await startLauncherTestServer({
    socket: path.join(home, `s${(made += 1)}.sock`),
    env: { OFFLANE_DEV_SECRET: secret },
    pasteboard,
    tmpdir: home,
    ...(peerAddon !== undefined && { peerAddon }),
  });
  cleanups.push(() => server.stop());
  return { server, secret, pasteboard };
}

type Received = Record<string, unknown> & {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
};

/**
 * A client framed by hand, as one written in another language would be,
 * keeping every message both ways in the order they went.
 */
class HandClient {
  readonly log: FixtureMessage[] = [];
  readonly notifications: Received[] = [];
  readonly #answers = new Map<number, (message: Received) => void>();
  readonly #reader = new MessageReader('client');
  #nextId = 1;
  #closed = false;

  private constructor(readonly socket: Socket) {
    socket.on('data', (chunk: Buffer) => {
      for (const incoming of this.#reader.push(chunk)) {
        if (incoming.type === 'binary') continue;
        const message = incoming.message as unknown as Received;
        this.log.push({ from: 'core', message });
        if (incoming.type === 'response') {
          this.#answers.get(message.id as number)?.(message);
          this.#answers.delete(message.id as number);
        } else {
          this.notifications.push(message);
          this.#answerScreen(message);
        }
      }
    });
    socket.on('close', () => {
      this.#closed = true;
    });
  }

  /** As a launcher's screen does: effects the core asks for are carried
   *  out, and item hotkeys taken. */
  #answerScreen(message: Received): void {
    if (
      message.method !== 'event' ||
      message.params?.topic !== 'launcher:screen'
    )
      return;
    const request = message.params.data as { request: string; id?: string };
    const answer =
      request.request === 'effects'
        ? 'launcher.carriedOut'
        : request.request === 'registerHotkey'
          ? 'launcher.hotkeyResult'
          : null;
    if (answer) {
      this.ask(answer, { id: request.id, ok: true }).catch(() => {});
    }
  }

  static open(file: string): Promise<HandClient> {
    return new Promise((resolve, reject) => {
      const socket = dial(file);
      socket.once('connect', () => resolve(new HandClient(socket)));
      socket.once('error', reject);
    });
  }

  get closed(): boolean {
    return this.#closed;
  }

  #send(message: Message): void {
    this.log.push({ from: 'client', message });
    this.socket.write(encodeMessage(message));
  }

  /** Asks, and waits for the answer, an error included. */
  ask(method: string, params?: unknown): Promise<Received> {
    const id = this.#nextId++;
    const answer = new Promise<Received>((resolve, reject) => {
      this.#answers.set(id, resolve);
      setTimeout(
        () =>
          reject(
            new Error(`No answer to ${method} ${JSON.stringify(params)}.`),
          ),
        10_000,
      );
    });
    this.#send({
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined && { params }),
    } as Message);
    return answer;
  }

  /** Asks, and gives the result; an error fails the test. */
  async call<R>(method: string, params?: unknown): Promise<R> {
    const answer = await this.ask(method, params);
    assert.equal(
      answer.error,
      undefined,
      `${method}: ${answer.error?.message}`,
    );
    return answer.result as R;
  }

  /** The first notification not yet taken that `fits`, once it comes. */
  async next(fits: (message: Received) => boolean): Promise<Received> {
    let found: Received | undefined;
    await until(() => {
      found = this.notifications.find((message) => fits(message));
      return !!found;
    });
    this.notifications.splice(this.notifications.indexOf(found!), 1);
    return found!;
  }

  /** The first event on `topic` not yet taken whose data `fits`. */
  async event<T>(topic: string, fits: (data: T) => boolean = () => true) {
    const found = await this.next(
      (message) =>
        message.method === 'event' &&
        message.params?.topic === topic &&
        fits(message.params.data as T),
    );
    return found.params!.data as T;
  }

  /** Says hello as a launcher, with `dev` as its development secret, and
   *  anything else given in place of what a development launcher sends;
   *  `answer` makes a field from the challenge (a packaged launcher's
   *  proof). */
  async hello(
    dev: string | undefined,
    over: Record<string, unknown> = {},
    answer?: (challenge: { nonce: string; connection: string }) => object,
  ): Promise<Received> {
    const challenge = await this.next(
      (message) => message.method === 'challenge',
    );
    assert.equal(typeof challenge.params?.nonce, 'string');
    return this.ask('hello', {
      protocol: [1, 1],
      client: 'launcher',
      version: '0.0.0-e2e',
      build: 'development',
      ...(dev !== undefined && { dev }),
      ...over,
      ...answer?.(challenge.params as { nonce: string; connection: string }),
    });
  }

  close(): void {
    this.socket.destroy();
  }
}

const until = async (check: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('Waited too long.');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The rows' titles of a search's answer, in order. */
const titlesOf = (answer: NativeSearchAnswer) =>
  answer.sections.flatMap((section) => section.items.map((item) => item.title));

/** The rows' titles of a list view. */
const listTitles = (view: LauncherView) =>
  view.type === 'list'
    ? view.sections.flatMap((section) =>
        section.items.map((item) => item.title),
      )
    : [];

/** Each message of a conversation, held to the schema in order. */
function misfitsOf(messages: readonly FixtureMessage[]): string[] {
  const seen = conversation();
  return messages.flatMap(({ from, message }) =>
    messageProblems(schema, from, message, seen).map(
      (problem) => `${from}: ${problem}`,
    ),
  );
}

/** A recorded conversation as the fixture keeps it: the development secret
 *  and the challenge's random bytes as zeros, and the server's temporary
 *  home as a Mac's. */
function forFixture(
  messages: readonly FixtureMessage[],
  server: TestServer,
): FixtureMessage[] {
  const text = JSON.stringify(messages)
    .replace(/"(dev|nonce)":"[0-9a-f]{64}"/g, `"$1":"${'0'.repeat(64)}"`)
    .split(server.home)
    .join('/Users/test');
  return JSON.parse(text) as FixtureMessage[];
}

/** The golden frames: each fixture message as the core's encoder writes
 *  it, and a binary frame. */
function goldenFrames(messages: readonly FixtureMessage[]) {
  const bytes = Buffer.from('89504e470d0a1a0a', 'hex');
  return {
    description:
      'Each message of messages.json as the core’s encoder writes it, as hex (a 4-byte big-endian length, a kind byte of 0 for JSON, then the UTF-8 body), and a binary frame (kind 1) with its bytes.',
    frames: messages.map(({ from, message }) => ({
      from,
      hex: encodeMessage(message as Message).toString('hex'),
    })),
    binary: [
      {
        bytes: bytes.toString('hex'),
        hex: encodeBinary(bytes).toString('hex'),
      },
    ],
  };
}

const WORLD_FILE = path.join(FIXTURES, 'world.json');
const FRAMES_FILE = path.join(FIXTURES, 'frames.json');
const MESSAGES_FILE = path.join(root, LAUNCHER_MESSAGES);

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

describe('the launcher’s test server', { timeout: 120_000 }, () => {
  test('serves the scripted session to a launcher with the development secret, every message as the schema says', async () => {
    const { server, secret, pasteboard } = await served();
    const launcher = await HandClient.open(server.socket);
    cleanups.push(() => launcher.close());

    const welcome = await launcher.hello(secret);
    assert.equal(welcome.error, undefined);
    const hello = welcome.result as {
      principal: { kind: string };
      scopes: string[];
    };
    assert.equal(hello.principal.kind, 'launcher');
    assert.deepEqual([...hello.scopes].sort(), ['catalog.read', 'launcher']);

    await launcher.call('subscribe', {
      topics: [
        'launcher:screen',
        'launcher:menu',
        'launcher:settings',
        'launcher:native-results',
        'launcher:view-patch',
      ],
    });
    // The launcher's screen: told to turn on and to take the hotkey.
    await launcher.call('launcher.attach');
    await launcher.event(
      'launcher:screen',
      (data: { request: string }) => data.request === 'turnOn',
    );
    const hotkey = await launcher.event(
      'launcher:screen',
      (data: { request: string; id?: string }) => data.request === 'holdHotkey',
    );
    await launcher.call('launcher.hotkeyResult', { id: hotkey.id, ok: true });
    await launcher.call('launcher.context', {
      visible: true,
      canPaste: false,
      trusted: false,
      menuBar: true,
      firstPaint: true,
    });

    // Type and see apps.
    const saf = await launcher.call<NativeSearchAnswer>(
      'launcher.native.search',
      { text: 'saf', seq: 1 },
    );
    assert.equal(titlesOf(saf)[0], 'Safari');

    // Main search lists no files and waits for none: its first answer is
    // whole, with Search in Files first among the rows for what was typed.
    const holiday = await launcher.call<NativeSearchAnswer>(
      'launcher.native.search',
      { text: 'holiday', seq: 2 },
    );
    assert.equal(holiday.part, 0);
    assert.equal(holiday.done, true);
    assert.ok(!titlesOf(holiday).includes('Holiday Plans.txt'));
    assert.equal(holiday.sections.at(-1)?.items[0].title, 'Search in Files');

    // In the files view, files arrive later, as a later part to this
    // screen.
    const inFiles = await launcher.call<NativeSearchAnswer>(
      'launcher.native.search',
      { text: 'f holiday', seq: 3 },
    );
    assert.equal(inFiles.part, 0);
    const files = await launcher.event<NativeSearchAnswer>(
      'launcher:native-results',
      (data) => data.seq === 3 && data.done,
    );
    assert.ok(files.part > 0);
    assert.ok(titlesOf(files).includes('Holiday Plans.txt'));
    assert.ok(titlesOf(files).includes('Holiday.mov'));

    // Run a command: its list view.
    const command = await launcher.call<NativeSearchAnswer>(
      'launcher.native.search',
      { text: 'clipboard history', seq: 4 },
    );
    const row = command.sections
      .flatMap((section) => section.items)
      .find((item) => item.title === 'Clipboard History');
    assert.ok(row);
    const opened = await launcher.call<{ value: RunResult }>('launcher.run', {
      itemId: row.id,
      action: 'run',
      query: 'clipboard history',
    });
    assert.equal(opened.value.kind, 'push');

    // The Create Quicklink form, filled in, sent and then found.
    const name = `e2e${randomBytes(3).toString('hex')}`;
    const form = await launcher.call<{ value: RunResult }>('launcher.run', {
      itemId: 'command:create-quicklink',
      action: 'run',
      query: 'create quicklink',
    });
    assert.equal(form.value.kind, 'push');
    const pushed = form.value as Extract<RunResult, { kind: 'push' }>;
    assert.equal(pushed.view.type, 'form');
    const fields =
      pushed.view.type === 'form'
        ? pushed.view.fields.map((field) => field.id)
        : [];
    assert.ok(fields.includes('template') && fields.includes('alias'));
    const sent = await launcher.call<RunResult>('launcher.submitForm', {
      viewId: pushed.viewId,
      values: {
        template: 'https://example.com/?q={query}',
        name: '',
        alias: name,
        icon: '',
        openWith: '',
        tags: '',
      },
    });
    assert.equal(sent.kind, 'done');
    const found = await launcher.call<NativeSearchAnswer>(
      'launcher.native.search',
      { text: name, seq: 5 },
    );
    assert.ok(titlesOf(found).includes(name));

    // A timer, typed and started, reaches the menu.
    const typed = 'timer 5m e2e tea';
    const timerRow = await launcher.call<NativeSearchAnswer>(
      'launcher.native.search',
      { text: typed, seq: 6 },
    );
    const first = timerRow.sections[0]?.items[0];
    assert.equal(first?.id, 'timer:new');
    const started = await launcher.call<{ value: RunResult }>('launcher.run', {
      itemId: first.id,
      action: first.actions[0],
      query: typed,
    });
    assert.equal(started.value.kind, 'done');
    await launcher.event(
      'launcher:menu',
      (menu: { timers: { name: string }[] }) =>
        menu.timers.some((timer) => timer.name === 'e2e tea'),
    );

    // A dialog the core asks the screen for, answered as cancelled.
    const choosing = launcher.call<{ value: RunResult }>('launcher.run', {
      itemId: 'command:choose-file',
      action: 'run',
      query: 'choose',
    });
    const dialog = await launcher.event(
      'launcher:screen',
      (data: { request: string; id?: string }) => data.request === 'choose',
    );
    await launcher.call('launcher.chosen', { id: dialog.id, cancelled: true });
    assert.equal((await choosing).value.kind, 'done');

    // Text copied elsewhere becomes a clipboard row.
    const copied = `offlane e2e ${randomBytes(4).toString('hex')}`;
    pasteboard.copy(copied);
    let rows: string[] = [];
    for (let tries = 0; tries < 40 && !rows.includes(copied); tries += 1) {
      await wait(250);
      const history = await launcher.call<{ value: RunResult }>(
        'launcher.run',
        { itemId: row.id, action: 'run', query: '' },
      );
      if (history.value.kind === 'push') rows = listTitles(history.value.view);
    }
    assert.ok(rows.includes(copied));

    // Every short name and hotkey, through the real service: an alias is
    // given, listed beside the launcher's own hotkey, and removed.
    const named = await launcher.call<{
      page: { rows: { itemId: string; alias?: string }[] };
      errors?: object;
    }>('launcher.keys.set', { itemId: 'command:history', alias: 'hist' });
    assert.equal(named.errors, undefined);
    const keys = await launcher.call<{
      rows: { itemId: string; kind: string; alias?: string; hotkey?: string }[];
      suggestions: unknown[];
    }>('launcher.keys.get');
    assert.equal(keys.rows[0].itemId, 'launcher');
    assert.ok(keys.rows[0].hotkey);
    assert.ok(
      keys.rows.some(
        (row) => row.itemId === 'command:history' && row.alias === 'hist',
      ),
    );
    assert.ok(Array.isArray(keys.suggestions));
    await launcher.call('launcher.keys.set', {
      itemId: 'command:history',
      alias: null,
    });

    await launcher.call('launcher.hidden');
    assert.deepEqual(misfitsOf(launcher.log), []);

    if (RECORD) {
      const messages = forFixture(launcher.log, server);
      writeFileSync(
        MESSAGES_FILE,
        json({
          description:
            'A launcher’s session with the launcher test server, recorded from the socket in order (see the schema’s examples.launcher).',
          messages,
        }),
      );
      writeFileSync(FRAMES_FILE, json(goldenFrames(messages)));
    }
  });

  test('finds the fixture apps, files, quicklinks and snippets, with the timer already running', async () => {
    const { server, secret } = await served();
    const launcher = await HandClient.open(server.socket);
    cleanups.push(() => launcher.close());
    assert.equal((await launcher.hello(secret)).error, undefined);
    for (const [seq, app] of LAUNCHER_WORLD.apps.entries()) {
      const answer = await launcher.call<NativeSearchAnswer>(
        'launcher.native.search',
        { text: app.name, seq: seq + 1 },
      );
      assert.equal(titlesOf(answer)[0], app.name);
    }
    for (const link of LAUNCHER_WORLD.quicklinks) {
      const answer = await launcher.call<NativeSearchAnswer>(
        'launcher.native.search',
        { text: link.alias, seq: 10 },
      );
      assert.ok(titlesOf(answer).includes(link.alias), link.alias);
    }
    const snippets = await launcher.call<{ value: RunResult }>('launcher.run', {
      itemId: 'command:search-snippets',
      action: 'run',
      query: '',
    });
    assert.equal(snippets.value.kind, 'push');
    const names =
      snippets.value.kind === 'push' ? listTitles(snippets.value.view) : [];
    for (const snippet of LAUNCHER_WORLD.snippets) {
      assert.ok(names.includes(snippet.name), snippet.name);
    }
    const menu = await launcher.call<{ timers: { name: string }[] }>(
      'launcher.menu',
      { hotkey: null },
    );
    assert.deepEqual(
      menu.timers.map((timer) => timer.name),
      [LAUNCHER_WORLD.timer.name],
    );
    for (const file of LAUNCHER_WORLD.files) {
      assert.ok(existsSync(path.join(server.home, file.path)), file.path);
    }
  });

  test('refuses a launcher without the development secret, or with another', async () => {
    const { server } = await served();
    for (const dev of [undefined, newSecret()]) {
      const launcher = await HandClient.open(server.socket);
      cleanups.push(() => launcher.close());
      const refused = await launcher.hello(dev);
      assert.equal(refused.error?.code, -32001);
      assert.equal(refused.result, undefined);
      await until(() => launcher.closed);
      assert.deepEqual(misfitsOf(launcher.log), []);
    }
  });

  test('lets a launcher reach its own service and nothing of the person’s', async () => {
    const { server, secret } = await served();
    const launcher = await HandClient.open(server.socket);
    cleanups.push(() => launcher.close());
    assert.equal((await launcher.hello(secret)).error, undefined);
    for (const method of [
      'settings.get',
      'sessions.list',
      'grants.list',
      'storage.report',
      'tools.run',
      'jobs.list',
    ]) {
      const answer = await launcher.ask(method);
      assert.equal(answer.error?.code, -32003, method);
    }
  });

  test('won’t start without the development secret, with one that isn’t one, or over something already there, and leaves nothing', async () => {
    // Beside the suite's folder, not in it: a Mac's temporary folder is long,
    // and the server's socket must fit beneath this one.
    const tmpdir = await mkdtemp(path.join(os.tmpdir(), 'oltr-'));
    cleanups.push(() => rm(tmpdir, { recursive: true, force: true }));
    const socket = path.join(home, 'refused.sock');
    for (const env of [{}, { OFFLANE_DEV_SECRET: 'not hex' }]) {
      await assert.rejects(startLauncherTestServer({ socket, env, tmpdir }));
    }
    await writeFile(socket, 'kept');
    await assert.rejects(
      startLauncherTestServer({
        socket,
        env: { OFFLANE_DEV_SECRET: newSecret() },
        tmpdir,
        pasteboard: new FixturePasteboard(),
      }),
      /already where the socket was to go/,
    );
    assert.equal(readFileSync(socket, 'utf8'), 'kept');
    assert.deepEqual(readdirSync(tmpdir), []);
  });

  test('stops once, removing its socket and every file it made', async () => {
    // Beside the suite's folder, not in it: a Mac's temporary folder is long,
    // and the server's socket must fit beneath this one.
    const tmpdir = await mkdtemp(path.join(os.tmpdir(), 'olts-'));
    cleanups.push(() => rm(tmpdir, { recursive: true, force: true }));
    const socket = path.join(home, 'stops.sock');
    const server = await startLauncherTestServer({
      socket,
      env: { OFFLANE_DEV_SECRET: newSecret() },
      tmpdir,
      pasteboard: new FixturePasteboard(),
    });
    assert.ok(existsSync(socket));
    await Promise.all([server.stop(), server.stop(), server.stopped]);
    assert.ok(!existsSync(socket));
    assert.deepEqual(readdirSync(tmpdir), []);
  });

  test('runs as a program: its socket appears once it answers, and goes on SIGTERM', async () => {
    const socket = path.join(home, 'program.sock');
    const secret = newSecret();
    const child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        path.join(root, 'src/launcher/testServer.ts'),
        '--socket',
        socket,
      ],
      {
        cwd: root,
        env: { ...process.env, OFFLANE_DEV_SECRET: secret, TMPDIR: home },
        stdio: 'ignore',
      },
    );
    const exited = new Promise<number | null>((resolve) =>
      child.once('exit', (code) => resolve(code)),
    );
    cleanups.push(() => child.kill('SIGKILL'));
    await until(() => existsSync(socket), 60_000);
    const launcher = await HandClient.open(socket);
    assert.equal((await launcher.hello(secret)).error, undefined);
    const answer = await launcher.call<NativeSearchAnswer>(
      'launcher.native.search',
      { text: 'saf', seq: 1 },
    );
    assert.equal(titlesOf(answer)[0], 'Safari');
    launcher.close();
    child.kill('SIGTERM');
    assert.equal(await exited, 0);
    assert.ok(!existsSync(socket));
  });
});

/** The signer of a `node` its publisher signed, as GitHub's Mac runners
 *  have: a team, and the program's own identifier. */
const SIGNED_NODE = { team: 'ABCDE12345', id: 'node' };

/**
 * The peer addon as it loads on a Mac whose `node` is signed by a team:
 * the core's own code is that team's, and a peer on the same `node` (the
 * test itself) passes the requirement made for the core's own binary, and
 * `launcher` too when `asLauncher` says so. What it was asked is kept.
 */
function signedRuntime(asLauncher = false) {
  const asked = { self: 0, checkSelf: 0, requirements: [] as unknown[] };
  const addon: PeerAddon = {
    peerOf: async (_fd, requirements) => {
      asked.requirements.push(requirements);
      return {
        uid: process.getuid?.() ?? 0,
        pid: process.pid,
        valid: true,
        ...(requirements && {
          passes: requirements.map((_, i) => (asLauncher ? i === 2 : i === 0)),
        }),
      };
    },
    check: async () => true,
    self: async () => {
      asked.self += 1;
      return { valid: true, ...SIGNED_NODE };
    },
    checkSelf: async () => {
      asked.checkSelf += 1;
      return true;
    },
  };
  return { addon, asked };
}

describe(
  'the test server on a runtime signed by a team',
  { timeout: 60_000 },
  () => {
    test('a core that read that signature would take the test’s own peer for the core’s binary, not a launcher', async () => {
      const { addon } = signedRuntime();
      const verify = await nativeVerifyPeer(addon);
      assert.ok(verify);
      const socket = { _handle: { fd: 9 } } as unknown as Socket;
      const peer = await verify(socket);
      assert.equal(peer?.code, 'own');
      assert.equal(peerMayClaim(peer.code, 'launcher', false), false);
    });

    test('still lets a launcher in by the development secret alone, and refuses one without it', async () => {
      const { addon, asked } = signedRuntime();
      const { server, secret } = await served(addon);
      const launcher = await HandClient.open(server.socket);
      cleanups.push(() => launcher.close());
      const welcome = await launcher.hello(secret);
      assert.equal(welcome.error?.message, undefined);
      assert.equal(
        (welcome.result as { principal: { kind: string } }).principal.kind,
        'launcher',
      );
      for (const dev of [undefined, newSecret()]) {
        const refused = await HandClient.open(server.socket);
        cleanups.push(() => refused.close());
        assert.equal((await refused.hello(dev)).error?.code, -32001);
        await until(() => refused.closed);
      }
      // Its peers' ids were read, and never their code: no requirement was
      // asked for, nor the server's own signature.
      assert.ok(asked.requirements.length >= 3);
      assert.ok(asked.requirements.every((each) => each === undefined));
      assert.equal(asked.self, 0);
      assert.equal(asked.checkSelf, 0);
    });

    test('a packaged core on it still refuses the development secret', async () => {
      const { server, secret } = await served();
      const { addon } = signedRuntime(true);
      const appSecret = randomBytes(32);
      const launcherSecret = randomBytes(32);
      const dir = await mkdtemp(path.join(home, 'p-'));
      const packaged = await serveCore({
        core: server.core,
        userData: dir,
        packaged: true,
        version,
        keychain: {
          encrypt: async () => Buffer.alloc(0),
          decrypt: async () => '',
        },
        log: () => {},
        onLost: () => {},
        tmpdir: dir,
        env: { OFFLANE_DEV_SECRET: secret },
        verifyPeer: verifyPeerWith(addon, requirementsFor(SIGNED_NODE)),
        appSecret: async () => appSecret,
        launcherSecret: async () => launcherSecret,
      });
      cleanups.push(() => packaged.close());
      const asked = [
        // As a development launcher would: refused as a development client.
        {},
        // Claiming to be packaged, with the secret in place of the proof.
        { build: 'packaged' },
      ];
      for (const over of asked) {
        const launcher = await HandClient.open(packaged.file);
        cleanups.push(() => launcher.close());
        const refused = await launcher.hello(secret, over);
        assert.equal(refused.error?.code, -32001, JSON.stringify(over));
        await until(() => launcher.closed);
      }
      // The same peer with the launcher's own proof is let in, so it was the
      // secret that was refused and nothing else.
      const proved = await HandClient.open(packaged.file);
      cleanups.push(() => proved.close());
      const welcome = await proved.hello(
        undefined,
        { build: 'packaged' },
        ({ nonce, connection }) => ({
          proof: proofFor(
            launcherSecret,
            Buffer.from(nonce, 'hex'),
            connection,
          ).toString('hex'),
        }),
      );
      assert.equal(welcome.error?.message, undefined);
    });
  },
);

describe('the launcher’s contract', () => {
  test('a search’s seq and part are whole numbers, never below 0', () => {
    const count = { type: 'integer', minimum: 0 };
    const answer = schema.$defs.NativeSearchAnswer;
    assert.deepEqual(answer.properties?.seq, count);
    assert.deepEqual(answer.properties?.part, count);
    const params = schema.methods['launcher.native.search'].params;
    assert.deepEqual(params?.properties?.seq, count);
    // Held to it both ways.
    for (const seq of [1.5, -1]) {
      assert.notDeepEqual(
        messageProblems(
          schema,
          'client',
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'launcher.native.search',
            params: { text: 'a', seq },
          },
          conversation(),
        ),
        [],
        String(seq),
      );
    }
    const part = (value: number) =>
      messageProblems(
        schema,
        'core',
        {
          jsonrpc: '2.0',
          method: 'event',
          params: {
            topic: 'launcher:native-results',
            data: {
              seq: 2,
              part: value,
              done: true,
              sections: [],
              notes: [],
              aliases: {},
              footers: {},
              secondary: {},
            },
          },
        },
        conversation(),
      );
    assert.deepEqual(part(1), []);
    assert.notDeepEqual(part(0.5), []);
    assert.notDeepEqual(part(-1), []);
  });

  test('a view’s rows carry footers, as the search’s do', () => {
    const footers = schema.$defs.ViewSection.properties?.footers;
    assert.ok(footers);
    assert.deepEqual(
      footers.additionalProperties,
      schema.$defs.NativeSearchAnswer.properties?.footers?.additionalProperties,
    );
  });

  test('the recorded session’s welcome names this package’s version', () => {
    const welcome = launcherMessages(root).find(
      ({ from, message }) =>
        from === 'core' &&
        (message as { result?: { core?: unknown } }).result?.core !== undefined,
    );
    assert.ok(welcome, 'the recorded session has a welcome');
    assert.equal(
      (welcome.message as { result: { core: string } }).result.core,
      version,
      'Record the session again: OFFLANE_RECORD_LAUNCHER_FIXTURES=1 node --import tsx --test tests/launcherTestServer.test.ts',
    );
  });
});

describe('its command line', () => {
  test('takes exactly --socket and an absolute path that fits a socket', () => {
    assert.deepEqual(readArgs(['--socket', '/tmp/a.sock']), {
      socket: '/tmp/a.sock',
    });
    for (const argv of [
      [],
      ['--socket'],
      ['--sock', '/tmp/a.sock'],
      ['--socket', '/tmp/a.sock', '--more'],
      ['--socket', 'a.sock'],
      ['--socket', '/tmp/a\0.sock'],
      ['--socket', `/tmp/${'a'.repeat(120)}.sock`],
    ]) {
      assert.ok('problem' in readArgs(argv), argv.join(' '));
    }
  });
});

describe('its stand-in for Spotlight', () => {
  /** What mdfind is given to find files by name. */
  const mdfindArgs = (name: string, dir: string) => [
    '-0',
    '-attr',
    'kMDItemFSContentChangeDate',
    '-attr',
    'kMDItemContentType',
    '-name',
    name,
    '-onlyin',
    dir,
  ];
  const find = (args: string[]) =>
    new Promise<string[]>((resolve) => {
      const child = fixtureMdfind('/Users/test', LAUNCHER_WORLD.files)(args);
      const chunks: Buffer[] = [];
      child.stdout!.on('data', (chunk: Buffer) => chunks.push(chunk));
      child.on('close', () =>
        resolve(
          Buffer.concat(chunks)
            .toString('utf8')
            .split('\0')
            .filter(Boolean)
            .map((record) => record.split('   ')[0]),
        ),
      );
    });

  test('finds files by any part of their name, whatever its case, only under the folder asked, from mdfind’s own arguments', async () => {
    assert.deepEqual(await find(mdfindArgs('HOLIDAY', '/Users/test')), [
      '/Users/test/Documents/Holiday Plans.txt',
      '/Users/test/Movies/Holiday.mov',
    ]);
    assert.deepEqual(await find(mdfindArgs('holiday', '/Users/test/Movies')), [
      '/Users/test/Movies/Holiday.mov',
    ]);
    assert.deepEqual(await find(mdfindArgs('nothing', '/Users/test')), []);
  });

  test('its file index lists every fixture file, inside the folder asked, newest first', () => {
    const index = fixtureIndex('/Users/test', LAUNCHER_WORLD.files);
    assert.equal(
      index.search('holiday', null).found.length,
      LAUNCHER_WORLD.files.length,
    );
    assert.deepEqual(
      index
        .search('holiday', '/Users/test/Movies')
        .found.map((one) => one.path),
      LAUNCHER_WORLD.files
        .filter((file) => file.path.startsWith('Movies/'))
        .map((file) => `/Users/test/${file.path.replace(/\/$/, '')}`),
    );
    const newest = index.newest(2, null);
    assert.equal(newest.length, 2);
    assert.ok((newest[0].mtime ?? 0) >= (newest[1].mtime ?? 0));
    assert.equal(index.note(false), undefined);
  });

  test('matches no file name to an app’s name', () => {
    for (const app of LAUNCHER_WORLD.apps) {
      for (const file of LAUNCHER_WORLD.files) {
        assert.ok(
          !path
            .basename(file.path)
            .toLowerCase()
            .includes(app.name.slice(0, 3).toLowerCase()),
          `${file.path} and ${app.name}`,
        );
      }
    }
  });
});

describe('the launcher’s fixtures in the package', () => {
  test('every fixture message fits the schema, in order, and the schema carries them', () => {
    const messages = launcherMessages(root);
    assert.ok(messages.length > 20);
    assert.deepEqual(misfitsOf(messages), []);
    // Read before they were recorded again, when they are.
    if (!RECORD) assert.deepEqual(schema.examples.launcher.messages, messages);
    // A launcher's whole session: its hello, attaching, a search and a run.
    const asked = messages.flatMap(({ from, message }) =>
      from === 'client' ? [(message as { method: string }).method] : [],
    );
    for (const method of [
      'hello',
      'subscribe',
      'launcher.attach',
      'launcher.native.search',
      'launcher.run',
      'launcher.submitForm',
    ]) {
      assert.ok(asked.includes(method), method);
    }
    // No secret, and nothing of the machine they were recorded on.
    const text = readFileSync(MESSAGES_FILE, 'utf8');
    assert.doesNotMatch(text, /"(dev|nonce)": "(?!0{64})/);
    assert.ok(!text.includes(os.homedir()));
    assert.ok(!text.includes(os.tmpdir() + path.sep));
  });

  test('the golden frames are what the encoder writes for them', () => {
    const golden = JSON.parse(readFileSync(FRAMES_FILE, 'utf8'));
    assert.deepEqual(golden, goldenFrames(launcherMessages(root)));
  });

  test('world.json says what the server holds', async () => {
    if (RECORD) {
      await mkdir(FIXTURES, { recursive: true });
      writeFileSync(WORLD_FILE, json(LAUNCHER_WORLD));
    }
    assert.deepEqual(
      JSON.parse(readFileSync(WORLD_FILE, 'utf8')),
      LAUNCHER_WORLD,
    );
  });
});
