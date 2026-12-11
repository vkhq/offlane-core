// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's screen over the socket, with the core put together for real
// as its own process puts it (the launcher's service on, starting with the
// core) and served on a real Unix socket. A connection says it is the
// screen; what the service tells and asks it arrives as events to it alone;
// it answers by method; a second screen replaces the first; and when its
// connection closes, what it held and said goes, and dialogs it was showing
// end as cancelled. The peer check and the app's secret are fakes.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
  apiSchema,
  type ApiSchema,
  conversation,
  messageProblems,
} from '../scripts/api-schema';
import type { LauncherScreenRequest } from '../shared/core/launcherApi';
import { connectionOf, LOCAL_CONNECTION } from '../shared/core/owner';
import type { Topic } from '../shared/core/topics';
import {
  connect,
  CoreCallError,
  type CoreClient,
  type CoreEvent,
} from '../src/client/client';
import { composeCore, type Core, type ToolModules } from '../src/compose';
import type { CoreElectron } from '../src/electron/types';
import type { LauncherFace } from '../src/launcher';
import { serveCore, type Serving } from '../src/serve';
import { proofFor } from '../src/transport/handshake';
import type { PeerCode } from '../src/transport/peer';

const root = path.resolve(__dirname, '..');
const uid = process.getuid?.() ?? 0;
let home = '';
let schema: ApiSchema;
/** Events that didn't fit the API's schema, with why. */
const misfits: string[] = [];
const cleanups: (() => unknown)[] = [];

before(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'olc-scr-')));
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

const unused = () => {
  throw new Error('Not part of this test.');
};

/** A sealer that stands in for the Keychain's: what it seals, it opens. */
const sealer = {
  encrypt: async (text: string) => Buffer.from(text, 'utf8').reverse(),
  decrypt: async (data: Buffer) => Buffer.from(data).reverse().toString('utf8'),
};

const noTools: ToolModules = {
  handlers: new Map(),
  options: new Map(),
  names: new Map(),
  groups: new Map(),
  accepts: new Map(),
  needs: new Map(),
  requirements: new Map(),
  readiness: [],
  launches: new Map(),
};

const appSecret = randomBytes(32);
const launcherSecret = randomBytes(32);
let made = 0;

type Served = {
  core: Core;
  serving: Serving;
  dir: string;
  /** Wakes the Mac from sleep: due timers are looked at again. */
  wake: () => void;
};

/** The core as its own process puts it together, served on a socket. Its
 *  notifications are refused, as when macOS won't show them. Each peer is
 *  taken for Offlane's own binary, or for what `code` says. */
async function served(code: () => PeerCode = () => 'own'): Promise<Served> {
  const dir = path.join(home, `c${(made += 1)}`);
  mkdirSync(path.join(dir, 'userData'), { recursive: true });
  const wakes: (() => void)[] = [];
  const electron: CoreElectron = {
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
    keychain: { available: async () => true, ...sealer },
    fork: unused,
    shell: { trashItem: unused },
    notifier: { show: (_note, refused) => refused(), make: unused },
    clipboard: {
      has: async () => false,
      filePaths: () => [],
      readPng: async () => null,
      readText: async () => '',
      changeCount: () => null,
      readImage: async () => null,
    },
    images: {
      thumbnail: unused,
      appIcon: unused,
      clipThumbnail: unused,
      aspectOf: () => null,
    },
    onWake: (fn) => void wakes.push(fn),
  };
  const core = composeCore({
    dataRoot: path.join(dir, 'userData'),
    isPackaged: true,
    target: 'darwin-arm64',
    electron,
    tools: noTools,
    launcher: true,
    launcherAlone: true,
    pageOpen: (owner) => connectionOf(owner) !== LOCAL_CONNECTION,
    tempDir: dir,
    feed: null,
    env: {},
  });
  core.start();
  const serving = await serveCore({
    core,
    userData: path.join(dir, 'userData'),
    packaged: true,
    version: '1.4.0',
    keychain: { encrypt: unused, decrypt: unused },
    log: () => {},
    onLost: () => {},
    tmpdir: dir,
    verifyPeer: () => ({ uid, pid: 4321, code: code() }),
    appSecret: async () => appSecret,
    launcherSecret: async () => launcherSecret,
  });
  cleanups.push(async () => {
    await serving.close();
    await core.shutdown();
  });
  return { core, serving, dir, wake: () => wakes.forEach((fn) => fn()) };
}

/** Every launcher topic a screen follows. */
const SCREEN_TOPICS: Topic[] = [
  'launcher:screen',
  'launcher:detached',
  'launcher:context',
  'launcher:held',
  'launcher:menu',
  'launcher:settings',
];

type Screen = {
  client: CoreClient;
  events: CoreEvent[];
  /** The requests the core made of it, in order. */
  requests: () => LauncherScreenRequest[];
  /** The first request of this kind not yet looked at, once it comes. */
  next: <K extends LauncherScreenRequest['request']>(
    kind: K,
  ) => Promise<Extract<LauncherScreenRequest, { request: K }>>;
};

/** The desktop app on a connection of its own, following the launcher's
 *  topics; with `answer`, it answers hotkeys and effects as given. */
async function appOn(
  file: string,
  answer = true,
  kind: 'app' | 'launcher' = 'app',
): Promise<Screen> {
  const client = await connect(
    file,
    (challenge) => ({
      client: kind,
      version: '1.0.0',
      build: 'packaged' as const,
      // Each of Offlane's programs answers with its own secret.
      proof: proofFor(
        kind === 'launcher' ? launcherSecret : appSecret,
        Buffer.from(challenge.nonce, 'hex'),
        challenge.connection,
      ).toString('hex'),
    }),
    { verifyServer: () => true, reconnect: false },
  );
  cleanups.push(() => client.close());
  const events: CoreEvent[] = [];
  const taken = new Set<CoreEvent>();
  client.on('event', (event) => {
    events.push(event);
    // Every event, and every request in it, is as the contract says.
    const problems = messageProblems(
      schema,
      'core',
      { jsonrpc: '2.0', method: 'event', params: event },
      conversation(),
    );
    if (problems.length > 0) {
      misfits.push(`${event.topic}: ${problems.join('; ')}`);
    }
    if (!answer || event.topic !== 'launcher:screen') return;
    const request = event.data as LauncherScreenRequest;
    if (
      request.request === 'holdHotkey' ||
      request.request === 'registerHotkey'
    ) {
      void client
        .call('launcher.hotkeyResult', { id: request.id, ok: true })
        .catch(() => {});
    }
    if (request.request === 'effects') {
      void client
        .call('launcher.carriedOut', { id: request.id, ok: true })
        .catch(() => {});
    }
  });
  await client.subscribe(SCREEN_TOPICS);
  const requests = () =>
    events
      .filter((event) => event.topic === 'launcher:screen')
      .map((event) => event.data as LauncherScreenRequest);
  const next = async <K extends LauncherScreenRequest['request']>(kind: K) => {
    let found: CoreEvent | undefined;
    await until(() => {
      found = events.find(
        (event) =>
          !taken.has(event) &&
          event.topic === 'launcher:screen' &&
          (event.data as LauncherScreenRequest).request === kind,
      );
      return !!found;
    });
    taken.add(found as CoreEvent);
    return (found as CoreEvent).data as Extract<
      LauncherScreenRequest,
      { request: K }
    >;
  };
  return { client, events, requests, next };
}

const until = async (check: () => boolean, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('Waited too long.');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const refusal = async (call: Promise<unknown>) => {
  try {
    await call;
  } catch (error) {
    assert.ok(error instanceof CoreCallError);
    return error.toCoreError();
  }
  assert.fail('It was not refused.');
};

describe('the launcher’s screen over the socket', { timeout: 60_000 }, () => {
  after(() => assert.deepEqual(misfits, []));

  test('a connection that attaches is told to turn on and take the hotkey, and is told the menu and settings', async () => {
    const { serving } = await served();
    const screen = await appOn(serving.file);
    await screen.client.call('launcher.attach');
    await screen.next('turnOn');
    const hotkey = await screen.next('holdHotkey');
    assert.ok(hotkey.accelerator.length > 0);
    await until(() =>
      screen.events.some((event) => event.topic === 'launcher:menu'),
    );
    const settings = screen.events.find(
      (event) => event.topic === 'launcher:settings',
    );
    assert.ok(settings);
    assert.equal((settings.data as { enabled: boolean }).enabled, true);
    // Until the screen says otherwise, nothing opens at login as far as the
    // core knows, and macOS gave the hotkey once the screen said so.
    const state = await screen.client.call<{
      hotkeyOk: boolean;
      openAtLogin: unknown;
    }>('launcher.settings.get');
    assert.equal(state.openAtLogin, null);
    assert.equal(state.hotkeyOk, true);
  });

  test('what the service says goes to the screen alone, not to another that follows the same topics', async () => {
    const { serving } = await served();
    const other = await appOn(serving.file);
    const screen = await appOn(serving.file);
    await screen.client.call('launcher.attach');
    await screen.client.call('launcher.context', { visible: true });
    await other.client.call('launcher.say', { note: 'Copied' });
    await until(() =>
      screen.events.some(
        (event) =>
          event.topic === 'launcher:context' &&
          (event.data as { note?: string }).note === 'Copied',
      ),
    );
    await wait(100);
    assert.deepEqual(
      other.events.filter((event) => event.topic.startsWith('launcher:')),
      [],
    );
    // Nor may the other answer for the screen.
    const refused = await refusal(
      other.client.call('launcher.context', { trusted: true }),
    );
    assert.equal(refused.code, -32000);
  });

  test('a second screen replaces the first, which is told it is detached', async () => {
    const { serving } = await served();
    const first = await appOn(serving.file);
    const second = await appOn(serving.file);
    await first.client.call('launcher.attach');
    await first.next('turnOn');
    await second.client.call('launcher.attach');
    await until(() =>
      first.events.some((event) => event.topic === 'launcher:detached'),
    );
    await second.next('turnOn');
    await second.next('holdHotkey');
    const before = first.events.length;
    await second.client.call('launcher.context', { visible: true });
    await second.client.call('launcher.say', { note: 'Hello' });
    await until(() =>
      second.events.some(
        (event) =>
          event.topic === 'launcher:context' &&
          (event.data as { note?: string }).note === 'Hello',
      ),
    );
    await wait(100);
    assert.equal(first.events.length, before);
    const refused = await refusal(
      first.client.call('launcher.context', { visible: true }),
    );
    assert.match(refused.message, /isn't the launcher's screen/);
  });

  test('a timer the core ends reaches the screen as effects to carry out', async () => {
    const { core, serving, wake } = await served();
    const screen = await appOn(serving.file);
    await screen.client.call('launcher.attach');
    await screen.next('turnOn');
    assert.ok(core.launcher);
    core.launcher.service.store.saveJobs([
      {
        id: 'tea',
        at: Date.now() - 1000,
        kind: 'timer',
        payload: { name: 'Tea', duration: 60_000 },
      },
    ]);
    // Due while it runs, it is said at the next wake; macOS won't show the
    // notification, so the screen is asked to beep and say so instead.
    wake();
    const asked = await screen.next('effects');
    assert.deepEqual(asked.effects, [
      { kind: 'beep' },
      { kind: 'menuBarNote', text: 'Time’s up: Tea' },
    ]);
  });

  test('a dialog the core asks for resumes with what the screen chose', async () => {
    const { serving, dir } = await served();
    const screen = await appOn(serving.file);
    await screen.client.call('launcher.attach');
    await screen.next('turnOn');
    const file = path.join(dir, 'clip.mp4');
    writeFileSync(file, 'not really a video');

    const choosing = screen.client.call('launcher.choose');
    const asked = await screen.next('choose');
    assert.equal(asked.choice, 'files');
    // An answer to something never asked changes nothing.
    const refused = await refusal(
      screen.client.call('launcher.chosen', { id: '999', paths: [file] }),
    );
    assert.equal(refused.code, -32000);
    await screen.client.call('launcher.chosen', {
      id: asked.id,
      paths: [file],
    });
    await choosing;
    await until(() =>
      screen.events.some(
        (event) =>
          event.topic === 'launcher:held' &&
          event.data !== null &&
          JSON.stringify(event.data).includes('clip.mp4'),
      ),
    );
    // Answered once: a second answer is refused.
    await refusal(
      screen.client.call('launcher.chosen', { id: asked.id, cancelled: true }),
    );
  });

  test('the screen’s state goes with its connection, and its dialog ends as cancelled', async () => {
    const { core, serving } = await served();
    const app = await appOn(serving.file);
    const screen = await appOn(serving.file);
    await screen.client.call('launcher.attach');
    await screen.next('turnOn');
    await screen.client.call('launcher.context', {
      trusted: true,
      canPaste: true,
      openAtLogin: 'on',
    });
    let state = await app.client.call<{
      openAtLogin: unknown;
      clipboardHistory: { excludedApps: unknown[] };
    }>('launcher.settings.get');
    assert.equal(state.openAtLogin, 'on');
    const excluded = state.clipboardHistory.excludedApps;

    // Settings › Launcher asks for an app to leave alone; the screen shows
    // the dialog, then goes before the person chooses.
    const adding = app.client.call<{
      clipboardHistory: { excludedApps: unknown[] };
    }>('launcher.excludedApps.add');
    await screen.next('choose');
    screen.client.close();
    const added = await adding;
    // Nothing was chosen, so nothing was added.
    assert.deepEqual(added.clipboardHistory.excludedApps, excluded);

    state = await app.client.call<typeof state>('launcher.settings.get');
    assert.equal(state.openAtLogin, null);
    // The service carries on without a screen, and asks nothing of one.
    assert.equal(core.launcher?.service.isOn(), true);
    await app.client.call('launcher.say', { note: 'Later' });
  });

  test('a search is answered in order, its later parts to the screen alone, as the contract says', async () => {
    const { serving } = await served();
    const other = await appOn(serving.file);
    const screen = await appOn(serving.file);
    await other.client.subscribe(['launcher:native-results']);
    await screen.client.subscribe(['launcher:native-results']);
    await screen.client.call('launcher.attach');
    await screen.client.call('launcher.shown');
    // Files are looked for once the person has let Offlane list them.
    await screen.client.call('launcher.fileAccess', { choice: 'homeOnly' });
    const asked = (text: string, seq: number) => ({
      jsonrpc: '2.0' as const,
      id: seq,
      method: 'launcher.native.search',
      params: { text, seq },
    });
    for (const [text, seq] of [
      ['', 1],
      ['f report', 2],
    ] as const) {
      const answer = await screen.client.call<{
        seq: number;
        part: number;
        done: boolean;
        sections: { heading: string }[];
      }>('launcher.native.search', { text, seq });
      const seen = conversation();
      assert.deepEqual(
        messageProblems(schema, 'client', asked(text, seq), seen),
        [],
      );
      assert.deepEqual(
        messageProblems(
          schema,
          'core',
          { jsonrpc: '2.0', id: seq, result: answer },
          seen,
        ),
        [],
      );
      assert.equal(answer.seq, seq);
      assert.equal(answer.part, 0);
      if (seq === 1) {
        assert.equal(answer.done, true);
        assert.ok(
          answer.sections.some(({ heading }) => heading === 'Commands'),
        );
      }
    }
    // Files are looked for with Spotlight, which says when it is done,
    // found or not: that last part comes to the screen alone.
    await until(
      () =>
        screen.events.some(
          (event) =>
            event.topic === 'launcher:native-results' &&
            (event.data as { done: boolean }).done,
        ),
      10_000,
    );
    const parts = screen.events
      .filter((event) => event.topic === 'launcher:native-results')
      .map((event) => event.data as { seq: number; part: number });
    assert.ok(parts.every(({ seq }) => seq === 2));
    // In order; a slow reader may be told only the latest of several.
    assert.ok(parts.every(({ part }, at) => part > (parts[at - 1]?.part ?? 0)));
    assert.deepEqual(
      other.events.filter((event) => event.topic.startsWith('launcher:')),
      [],
    );
    // Nor may the other answer for the screen.
    const refused = await refusal(
      other.client.call('launcher.context', { trusted: true }),
    );
    assert.equal(refused.code, -32000);
  });

  test('a second screen replaces the first, which is told it is detached', async () => {
    const { serving } = await served();
    const first = await appOn(serving.file);
    const second = await appOn(serving.file);
    await first.client.call('launcher.attach');
    await first.next('turnOn');
    await second.client.call('launcher.attach');
    await until(() =>
      first.events.some((event) => event.topic === 'launcher:detached'),
    );
    await second.next('turnOn');
    await second.next('holdHotkey');
    const before = first.events.length;
    await second.client.call('launcher.context', { visible: true });
    await second.client.call('launcher.say', { note: 'Hello' });
    await until(() =>
      second.events.some(
        (event) =>
          event.topic === 'launcher:context' &&
          (event.data as { note?: string }).note === 'Hello',
      ),
    );
    await wait(100);
    assert.equal(first.events.length, before);
    const refused = await refusal(
      first.client.call('launcher.context', { visible: true }),
    );
    assert.match(refused.message, /isn't the launcher's screen/);
  });

  test('a timer the core ends reaches the screen as effects to carry out', async () => {
    const { core, serving, wake } = await served();
    const screen = await appOn(serving.file);
    await screen.client.call('launcher.attach');
    await screen.next('turnOn');
    assert.ok(core.launcher);
    core.launcher.service.store.saveJobs([
      {
        id: 'tea',
        at: Date.now() - 1000,
        kind: 'timer',
        payload: { name: 'Tea', duration: 60_000 },
      },
    ]);
    // Due while it runs, it is said at the next wake; macOS won't show the
    // notification, so the screen is asked to beep and say so instead.
    wake();
    const asked = await screen.next('effects');
    assert.deepEqual(asked.effects, [
      { kind: 'beep' },
      { kind: 'menuBarNote', text: 'Time’s up: Tea' },
    ]);
  });

  test('a dialog the core asks for resumes with what the screen chose', async () => {
    const { serving, dir } = await served();
    const screen = await appOn(serving.file);
    await screen.client.call('launcher.attach');
    await screen.next('turnOn');
    const file = path.join(dir, 'clip.mp4');
    writeFileSync(file, 'not really a video');

    const choosing = screen.client.call('launcher.choose');
    const asked = await screen.next('choose');
    assert.equal(asked.choice, 'files');
    // An answer to something never asked changes nothing.
    const refused = await refusal(
      screen.client.call('launcher.chosen', { id: '999', paths: [file] }),
    );
    assert.equal(refused.code, -32000);
    await screen.client.call('launcher.chosen', {
      id: asked.id,
      paths: [file],
    });
    await choosing;
    await until(() =>
      screen.events.some(
        (event) =>
          event.topic === 'launcher:held' &&
          event.data !== null &&
          JSON.stringify(event.data).includes('clip.mp4'),
      ),
    );
    // Answered once: a second answer is refused.
    await refusal(
      screen.client.call('launcher.chosen', { id: asked.id, cancelled: true }),
    );
  });

  test('the screen’s state goes with its connection, and its dialog ends as cancelled', async () => {
    const { core, serving } = await served();
    const app = await appOn(serving.file);
    const screen = await appOn(serving.file);
    await screen.client.call('launcher.attach');
    await screen.next('turnOn');
    await screen.client.call('launcher.context', {
      trusted: true,
      canPaste: true,
      openAtLogin: 'on',
    });
    let state = await app.client.call<{
      openAtLogin: unknown;
      clipboardHistory: { excludedApps: unknown[] };
    }>('launcher.settings.get');
    assert.equal(state.openAtLogin, 'on');
    const excluded = state.clipboardHistory.excludedApps;

    // Settings › Launcher asks for an app to leave alone; the screen shows
    // the dialog, then goes before the person chooses.
    const adding = app.client.call<{
      clipboardHistory: { excludedApps: unknown[] };
    }>('launcher.excludedApps.add');
    await screen.next('choose');
    screen.client.close();
    const added = await adding;
    // Nothing was chosen, so nothing was added.
    assert.deepEqual(added.clipboardHistory.excludedApps, excluded);

    state = await app.client.call<typeof state>('launcher.settings.get');
    assert.equal(state.openAtLogin, null);
    // The service carries on without a screen, and asks nothing of one.
    assert.equal(core.launcher?.service.isOn(), true);
    await app.client.call('launcher.say', { note: 'Later' });
  });

  test('a search is answered in order, its later parts to the screen alone, as the contract says', async () => {
    const { serving } = await served();
    const other = await appOn(serving.file);
    const screen = await appOn(serving.file);
    await other.client.subscribe(['launcher:native-results']);
    await screen.client.subscribe(['launcher:native-results']);
    await screen.client.call('launcher.attach');
    await screen.client.call('launcher.shown');
    // Files are looked for once the person has let Offlane list them.
    await screen.client.call('launcher.fileAccess', { choice: 'homeOnly' });
    const asked = (text: string, seq: number) => ({
      jsonrpc: '2.0' as const,
      id: seq,
      method: 'launcher.native.search',
      params: { text, seq },
    });
    for (const [text, seq] of [
      ['', 1],
      ['f report', 2],
    ] as const) {
      const answer = await screen.client.call<{
        seq: number;
        part: number;
        done: boolean;
        sections: { heading: string }[];
      }>('launcher.native.search', { text, seq });
      const seen = conversation();
      assert.deepEqual(
        messageProblems(schema, 'client', asked(text, seq), seen),
        [],
      );
      assert.deepEqual(
        messageProblems(
          schema,
          'core',
          { jsonrpc: '2.0', id: seq, result: answer },
          seen,
        ),
        [],
      );
      assert.equal(answer.seq, seq);
      assert.equal(answer.part, 0);
      if (seq === 1) {
        assert.equal(answer.done, true);
        assert.ok(
          answer.sections.some(({ heading }) => heading === 'Commands'),
        );
      }
    }
    // Files are looked for with Spotlight, which says when it is done,
    // found or not: that last part comes to the screen alone.
    await until(
      () =>
        screen.events.some(
          (event) =>
            event.topic === 'launcher:native-results' &&
            (event.data as { done: boolean }).done,
        ),
      10_000,
    );
    const parts = screen.events
      .filter((event) => event.topic === 'launcher:native-results')
      .map((event) => event.data as { seq: number; part: number });
    assert.ok(parts.every(({ seq }) => seq === 2));
    assert.deepEqual(
      parts.map(({ part }) => part),
      parts.map((_, at) => at + 1),
    );
    assert.deepEqual(
      other.events.filter((event) => event.topic === 'launcher:native-results'),
      [],
    );
  });

  test('the screen in the app’s process and one on the socket are told the same for the same call', async () => {
    const { core, serving } = await served();
    assert.ok(core.launcher);
    const told: [string, unknown][] = [];
    const face: LauncherFace = {
      publish: (channel, data) => void told.push([channel, data]),
      visible: () => true,
      turnOn: () => {},
      turnOff: () => {},
      holdHotkey: () => true,
      hotkey: () => ({ accelerator: 'Alt+Space', ok: true }),
      registerHotkey: () => ({ ok: true }),
      unregisterHotkey: () => {},
      syncMenuBar: () => {},
      menuBarShown: () => false,
      choose: async () => [],
      canPaste: () => false,
      pasteReady: () => false,
      selectedText: async () => null,
      trusted: () => false,
      openAtLogin: () => null,
      setOpenAtLogin: () => {},
      afterFirstPaint: (fn) => fn(),
      followRun: () => {},
      runsChanged: () => {},
    };
    core.launcher.attach(face, async () => true);
    core.launcher.service.say('Same');
    const local = told.filter(([channel]) => channel === 'launcher:context');

    const screen = await appOn(serving.file);
    await screen.client.call('launcher.attach');
    // The screen in the app's process was replaced, and told so.
    assert.ok(told.some(([channel]) => channel === 'launcher:detached'));
    await screen.client.call('launcher.context', { visible: true });
    core.launcher.service.say('Same');
    await until(() =>
      screen.events.some((event) => event.topic === 'launcher:context'),
    );
    const remote = screen.events
      .filter((event) => event.topic === 'launcher:context')
      .map((event): [string, unknown] => [event.topic, event.data]);
    assert.deepEqual(remote, local);
  });
});

/** The app with a file from the Dock, and Offlane's launcher as the
 *  screen (or none, with `screen` false), which answers nothing itself. */
async function dockOnNative(screen = true) {
  let next: PeerCode = 'launcher';
  const { serving, dir } = await served(() => next);
  /** Offlane's launcher connects, and is the screen. */
  const nativeOn = async () => {
    next = 'launcher';
    const native = await appOn(serving.file, false, 'launcher');
    await native.client.call('launcher.attach');
    await native.next('turnOn');
    next = 'own';
    return native;
  };
  const native = screen ? await nativeOn() : null;
  next = 'own';
  const app = await appOn(serving.file, false);
  const report = path.join(dir, 'Report.pdf');
  writeFileSync(report, '%PDF-1.4');
  return {
    nativeOn,
    app,
    report,
    native: native as Screen,
    give: () =>
      app.client.call('launcher.holdFiles', {
        paths: [report],
        add: false,
        via: 'dock',
        show: true,
      }) as Promise<{ shown: boolean; label?: string }>,
  };
}

/** What the screen was last told is held, if anything. */
const heldTold = (screen: Screen) =>
  screen.events.findLast((event) => event.topic === 'launcher:held')?.data as
    | { label: string }
    | null
    | undefined;

/** Whether the screen's search lists rows for what is held. */
async function heldRows(screen: Screen): Promise<boolean> {
  const answer = await screen.client.call<{
    sections: { items: { id: string }[] }[];
  }>('launcher.native.search', { text: '', seq: 1 });
  return answer.sections.some(({ items }) =>
    items.some(({ id }) => id.startsWith('held:')),
  );
}

describe(
  'Offlane’s launcher on a connection of its own',
  { timeout: 60_000 },
  () => {
    test('is the screen, and what it opened goes when its connection does', async () => {
      const { serving } = await served(() => 'launcher');
      const first = await appOn(serving.file, true, 'launcher');
      assert.equal(first.client.welcome?.principal.kind, 'launcher');
      assert.deepEqual(first.client.welcome?.scopes, [
        'catalog.read',
        'launcher',
      ]);
      await first.client.call('launcher.attach');
      await first.next('turnOn');

      const ran = (await first.client.call('launcher.run', {
        itemId: 'command:create-quicklink',
        action: 'run',
        query: '',
      })) as { value: { kind: string; viewId?: string } };
      assert.equal(ran.value.kind, 'push');
      const viewId = ran.value.viewId as string;
      // The form is open: what is sent is checked against it.
      const open = await refusal(
        first.client.call('launcher.submitForm', { viewId, values: {} }),
      );
      assert.doesNotMatch(open.message, /isn’t open|Not a form that is open/);

      // Gone with its connection: one that comes again starts clean.
      first.client.close();
      await until(() => serving.sessions.size === 0);
      const again = await appOn(serving.file, true, 'launcher');
      const gone = await refusal(
        again.client.call('launcher.submitForm', { viewId, values: {} }),
      );
      assert.match(gone.message, /Not a form that is open/);
      // And it is refused everything that isn't the launcher's or the tool
      // list's.
      for (const method of ['settings.get', 'sessions.list', 'grants.list']) {
        assert.equal((await refusal(again.client.call(method))).code, -32003);
      }
    });

    test('views stay while another connection uses the launcher, and go with the last that did', async () => {
      let next: PeerCode = 'launcher';
      const { serving } = await served(() => next);
      const launcher = await appOn(serving.file, true, 'launcher');
      const ran = (await launcher.client.call('launcher.run', {
        itemId: 'command:create-quicklink',
        action: 'run',
        query: '',
      })) as { value: { viewId?: string } };
      const submit = (screen: Screen) =>
        refusal(
          screen.client.call('launcher.submitForm', {
            viewId: ran.value.viewId,
            values: {},
          }),
        );
      next = 'own';
      const app = await appOn(serving.file, false);
      await app.client.call('launcher.search', { requestId: 1, query: '' });
      // Still open: the form only says what was sent doesn't fit it.
      assert.doesNotMatch((await submit(launcher)).message, /Not a form/);
      // The launcher used them last; they go with its connection.
      launcher.client.close();
      await until(() => serving.sessions.size === 1);
      assert.match((await submit(app)).message, /Not a form that is open/);
    });

    test('files from the Dock show its panel first, then are held there', async () => {
      const given = await dockOnNative();
      const giving = given.give();
      const asked = await given.native.next('effects');
      assert.deepEqual(asked.effects, [{ kind: 'show' }]);
      // Nothing is held before the panel has been shown.
      assert.equal(heldTold(given.native), undefined);
      await given.native.client.call('launcher.shown');
      await given.native.client.call('launcher.carriedOut', {
        id: asked.id,
        ok: true,
      });
      const answer = await giving;
      assert.equal(answer.shown, true);
      assert.equal(answer.label, 'Report.pdf');
      await until(() => heldTold(given.native)?.label === 'Report.pdf');
      assert.ok(await heldRows(given.native));
    });

    test('a panel that says it showed only after the files are held is told them as it does', async () => {
      for (const visibleFirst of [false, true]) {
        const given = await dockOnNative();
        const giving = given.give();
        const asked = await given.native.next('effects');
        // Seen as shown, but not yet said to: then the show is forgotten as
        // it is said, and what is held has to be told again.
        if (visibleFirst) {
          await given.native.client.call('launcher.context', {
            visible: true,
          });
        }
        await given.native.client.call('launcher.carriedOut', {
          id: asked.id,
          ok: true,
        });
        const answer = await giving;
        assert.equal(answer.shown, true);
        assert.equal(answer.label, 'Report.pdf');
        await given.native.client.call('launcher.shown');
        assert.ok(
          await heldRows(given.native),
          `visible first: ${visibleFirst}`,
        );
        assert.equal(heldTold(given.native)?.label, 'Report.pdf');
      }
    });

    test('once the app’s screen has detached, its files from the Dock go to the panel at once', async () => {
      // The app was the screen, and stood down as the launcher took over.
      const given = await dockOnNative(false);
      await given.app.client.call('launcher.attach');
      await given.app.next('turnOn');
      const native = await given.nativeOn();
      await given.app.client.call('launcher.detach');
      const giving = given.give();
      const asked = await native.next('effects');
      assert.deepEqual(asked.effects, [{ kind: 'show' }]);
      await native.client.call('launcher.shown');
      await native.client.call('launcher.carriedOut', {
        id: asked.id,
        ok: true,
      });
      const answer = await giving;
      assert.equal(answer.shown, true);
      assert.equal(answer.label, 'Report.pdf');
      // The app, which shows no panel, was never asked to show one.
      assert.equal(
        given.app.requests().some(({ request }) => request === 'effects'),
        false,
      );
      // Detaching again, or after, changes nothing.
      await given.app.client.call('launcher.detach');
      await native.client.call('launcher.shown');
      assert.ok(await heldRows(native));
    });

    test('with no screen to show it, nothing is held and the answer says so', async () => {
      const given = await dockOnNative(false);
      assert.deepEqual(await given.give(), { shown: false });
      // Nor does it turn up when a panel next shows.
      const native = await given.nativeOn();
      await native.client.call('launcher.shown');
      assert.equal(await heldRows(native), false);
    });

    test('files given without asking for the panel are held as before', async () => {
      const given = await dockOnNative();
      await given.native.client.call('launcher.shown');
      const answer = (await given.app.client.call('launcher.holdFiles', {
        paths: [given.report],
        add: false,
        via: 'dock',
      })) as { label?: string; shown?: boolean };
      assert.equal(answer.label, 'Report.pdf');
      assert.equal('shown' in answer, false);
      assert.ok(await heldRows(given.native));
      assert.equal(
        given.native.requests().some(({ request }) => request === 'effects'),
        false,
      );
    });
  },
);
