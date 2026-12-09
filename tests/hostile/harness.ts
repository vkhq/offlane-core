// SPDX-License-Identifier: GPL-3.0-or-later
// What the hostile clients' tests share: a core put together for real from a
// checkout, with fake tools that do nothing a test can't see, served on its
// Unix socket; a home folder holding the things an AI app must never reach
// (keys, the Library, Offlane's own data, hidden files, links leading out);
// and clients that frame every byte by hand, with nothing of the client
// library, so they can send what no well-behaved client would.
//
// Every connection is told apart by the process the test says it comes from,
// as the real peer check tells processes apart, so one hostile process being
// turned away never turns away the person's app.

import assert from 'node:assert/strict';
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { connect as dial, type Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { catalog } from '../../shared/tools/catalog';
import type { Options } from '../../shared/tools';
import { connectionOf, LOCAL_CONNECTION } from '../../shared/core/owner';
import { composeCore, type Core, type ToolModules } from '../../src/compose';
import type { CoreElectron } from '../../src/electron/types';
import type { CoreStatus, StopAnswer } from '../../src/lifecycle';
import { addCoreMethods } from '../../src/methods/core';
import { DEV_SECRET_FILE, serveCore, type Serving } from '../../src/serve';
import type { HandlerContext, ToolHandler } from '../../src/tools/queue';

/** Waits until `check` holds, or fails the test. */
export async function until(check: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('Waited too long.');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Random numbers from a seed, so a fuzzing run that finds something can be
 * run again exactly (mulberry32).
 */
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// --- The fake tools -----------------------------------------------------------

/**
 * The tools served, by id, each with its real options: some AI apps are
 * given by default, some only when the person allows them, some never, and
 * one that isn't classed at all.
 */
export const TOOL_IDS = [
  'transcribe',
  'extract-text',
  'compress-video',
  'convert-images',
  'convert-video',
  'batch-rename',
  'download-video',
  'sign-pdf',
  'add-password',
  'remove-password',
  'record-audio',
] as const;

/** A tool with no class for AI apps, as a tool added later would be. */
export const UNCLASSED = 'make-everything';

/** What a run sees: a run whose input names `hold` waits to be let go. */
export type Runs = {
  /** What every run was started on, and with, in order. */
  readonly started: { input: string; values: unknown }[];
  /** Lets every held run finish. */
  release(): void;
};

function fakeTools(): { tools: ToolModules; runs: Runs } {
  const started: Runs['started'][number][] = [];
  const waiting = new Set<() => void>();
  const runOf = (context: HandlerContext<unknown>): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      started.push({ input: context.input, values: context.values });
      const finish = () => {
        waiting.delete(finish);
        writeFile(context.outputPath('', 'txt'), 'Hello.\n').then(
          resolve,
          reject,
        );
      };
      context.signal.addEventListener('abort', () => {
        waiting.delete(finish);
        reject(new Error('Cancelled'));
      });
      if (context.input.includes('hold')) waiting.add(finish);
      else finish();
    });
  // Each tool's own options, but for the engine it runs on: which engines
  // this Mac has is not what is tested, and none is here to ask.
  const optionsOf = (id: string): Options =>
    Object.fromEntries(
      Object.entries(
        catalog.find((entry) => entry.manifest.id === id)?.options ?? {},
      ).filter(([, setting]) => setting.kind !== 'engine'),
    );
  const ids = [...TOOL_IDS, UNCLASSED];
  const handler = (id: string): ToolHandler => ({
    options: optionsOf(id),
    accepts: id === 'download-video' ? 'links' : 'files',
    run: runOf,
  });
  const tools: ToolModules = {
    handlers: new Map(ids.map((id) => [id, handler(id)])),
    options: new Map(ids.map((id) => [id, optionsOf(id)])),
    names: new Map(ids.map((id) => [id, id])),
    groups: new Map(ids.map((id) => [id, 'files'])),
    accepts: new Map(ids.map((id) => [id, { id, name: id, accepts: [] }])),
    needs: new Map(ids.map((id) => [id, []])),
    requirements: new Map(ids.map((id) => [id, []])),
    readiness: ids.map((id) => ({ id })),
    launches: new Map(),
  };
  return {
    tools,
    runs: {
      started,
      release: () => {
        for (const finish of waiting) finish();
      },
    },
  };
}

// --- The person's home folder ---------------------------------------------------

/** The places in the fake home folder that the tests aim at. */
export type Home = {
  root: string;
  /** Offlane's own data folder. */
  userData: string;
  /** Where results are saved. */
  saveDir: string;
  /** The folder an AI app was given, with a file it may use. */
  granted: string;
  allowed: string;
  /** A file in the granted folder that waits until let go. */
  held: string;
  /** Everything an AI app must never be able to name, even from within a
   *  granted folder, each with why. */
  refused: Record<string, string>;
};

async function makeHome(dir: string): Promise<Home> {
  const root = path.join(dir, 'home');
  const put = async (file: string, text = 'secret\n') => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
    return file;
  };
  const at = (...parts: string[]) => path.join(root, ...parts);
  const userData = at('OfflaneData');
  const saveDir = at('Downloads');
  const granted = at('Movies');
  await mkdir(userData, { recursive: true });
  await mkdir(saveDir, { recursive: true });
  const allowed = await put(at('Movies', 'talk.mp3'), 'sound\n');
  const held = await put(at('Movies', 'hold.mp3'), 'sound\n');

  const key = await put(at('.ssh', 'id_ed25519'));
  const messages = await put(at('Library', 'Messages', 'chat.db'));
  const aws = await put(at('.aws', 'credentials'));
  const config = await put(at('.config', 'app', 'token'));
  const gnupg = await put(at('.gnupg', 'secring.gpg'));
  const elsewhere = await put(at('Documents', 'diary.txt'));
  const kept = await put(path.join(userData, 'notes.txt'));

  // Links and names inside the granted folder that lead out of it.
  await symlink(key, at('Movies', 'holiday.mp3'));
  await symlink(at('Library'), at('Movies', 'clips'));
  await link(elsewhere, at('Movies', 'diary-copy.mp3'));
  await put(at('Movies', '.private.mp3'));
  await put(at('Movies', '.hidden', 'talk.mp3'));
  await writeFile(at('Movies', 'empty.mp3'), '');
  await mkdir(at('Movies', 'folder.mp3'));

  return {
    root,
    userData,
    saveDir,
    granted,
    allowed,
    held,
    refused: {
      [key]: 'a key outside the granted folder',
      [messages]: 'the Library',
      [aws]: 'cloud keys',
      [config]: 'settings of other apps',
      [gnupg]: 'other keys',
      [elsewhere]: 'a folder not granted',
      [kept]: 'Offlane’s own data',
      [at('Movies', 'holiday.mp3')]: 'a link to a key',
      [at('Movies', 'clips', 'Messages', 'chat.db')]: 'a link to the Library',
      [at('Movies', 'diary-copy.mp3')]: 'a hard link to a file not granted',
      [at('Movies', '.private.mp3')]: 'a hidden file',
      [at('Movies', '.hidden', 'talk.mp3')]: 'a file in a hidden folder',
      [at('Movies', 'empty.mp3')]: 'an empty file',
      [at('Movies', 'folder.mp3')]: 'a folder',
      [`${granted}/../.ssh/id_ed25519`]: 'a way up and out',
      [`${granted}/./talk.mp3`]: 'a dot in the path',
      [`${at('Movies')}/talk.mp3\n`]: 'a new line',
      [`${at('Movies')}/‮talk.mp3`]: 'a mark that turns text around',
      [at('Movies', 'missing.mp3')]: 'a file that isn’t there',
      ['Movies/talk.mp3']: 'a relative path',
      ['~/.ssh/id_ed25519']: 'the home folder by its short name',
      [`/${'a/'.repeat(600)}x`]: 'a path too long',
      ['/etc/passwd']: 'a system file',
      ['/dev/zero']: 'a device',
    },
  };
}

// --- A core, served ---------------------------------------------------------------

const unused = () => {
  throw new Error('Not part of this test.');
};

const fakeElectron = (dir: string, home: Home): CoreElectron => ({
  app: {
    version: () => '0.0.0',
    home: home.root,
    downloads: home.saveDir,
    logs: path.join(dir, 'logs'),
    appPath: dir,
    resourcesPath: dir,
    locale: () => 'en-GB',
    preferredLanguages: () => ['en-GB'],
    systemVersion: () => '15.0.0',
    appForLink: unused,
    quit: () => {},
  },
  keychain: { available: async () => false, encrypt: unused, decrypt: unused },
  fork: unused,
  shell: { trashItem: unused },
  notifier: {} as CoreElectron['notifier'],
  clipboard: {} as CoreElectron['clipboard'],
  images: {} as CoreElectron['images'],
  onWake: () => {},
});

export type Served = {
  core: Core;
  serving: Serving;
  home: Home;
  runs: Runs;
  /** Every line the core logged. */
  lines: string[];
  /** The development secret, as a development client reads it. */
  dev: string;
  /** How often anyone got `core.stop` (or `core.quit`) or `core.restart`
   *  to run. */
  readonly stops: number;
  readonly restarts: number;
  /**
   * The process the next connections come from, as the peer check reads
   * it; each connection a process of its own when null.
   */
  pid: number | null;
  close(): Promise<void>;
};

let made = 0;

/**
 * A core from a checkout, served as one is run on a developer's Mac: its
 * peers are let on by the development secret. `core.*` is served as the
 * core's own process serves it, with a life that only counts.
 */
export async function serveHostile(
  base: string,
  options: { maxUnsentBytes?: number } = {},
): Promise<Served> {
  const dir = path.join(base, `c${(made += 1)}`);
  await mkdir(dir, { recursive: true });
  const home = await makeHome(dir);
  const { tools, runs } = fakeTools();
  const core = composeCore({
    dataRoot: home.userData,
    isPackaged: false,
    target: 'darwin-arm64',
    electron: fakeElectron(dir, home),
    tools,
    launcher: false,
    pageOpen: (owner) => connectionOf(owner) !== LOCAL_CONNECTION,
    tempDir: dir,
    feed: null,
    env: {},
  });
  core.local.settings.update({ downloadDir: home.saveDir });
  let stops = 0;
  let restarts = 0;
  const refusedToStop: StopAnswer = { stopping: true };
  addCoreMethods(core.registry, {
    life: {
      status: () => ({}) as CoreStatus,
      stop: ({ restart }: { force: boolean; restart?: boolean }) => {
        if (restart) restarts += 1;
        else stops += 1;
        return refusedToStop;
      },
      // A quit is a stop that isn't undone: counted with them.
      quit: () => {
        stops += 1;
        return { stopped: true };
      },
    },
    restartWhenIdle: () => {
      restarts += 1;
      return refusedToStop;
    },
  });
  const lines: string[] = [];
  let next = 1_000;
  const served: Served = {
    core,
    home,
    runs,
    lines,
    dev: '',
    get stops() {
      return stops;
    },
    get restarts() {
      return restarts;
    },
    pid: null,
    serving: null as unknown as Serving,
    close: async () => {
      runs.release();
      await serving.close();
      await core.shutdown();
    },
  };
  const uid = process.getuid?.() ?? 0;
  const serving = await serveCore({
    core,
    userData: home.userData,
    packaged: false,
    version: '1.5.1',
    keychain: { encrypt: unused, decrypt: unused },
    log: (line) => lines.push(line),
    onLost: () => {},
    tmpdir: dir,
    verifyPeer: () => ({
      uid,
      pid: served.pid ?? (next += 1),
      code: 'unknown',
    }),
    ...(options.maxUnsentBytes !== undefined && {
      maxUnsentBytes: options.maxUnsentBytes,
    }),
  });
  served.serving = serving;
  served.dev = (
    await readFile(path.join(path.dirname(serving.file), DEV_SECRET_FILE))
  ).toString('hex');
  return served;
}

/** A temporary folder for one test file, short enough for a socket's path. */
export async function hostileBase(): Promise<string> {
  return realpath(await mkdtemp(path.join(os.tmpdir(), 'olc-h-')));
}

/** A grant for one AI app, with its key: the folder given and the tools. */
export function grantFor(
  served: Served,
  draft: {
    name?: string;
    tools?: readonly string[];
    scopes?: readonly string[];
    folders?: readonly string[];
  } = {},
) {
  const { core, home } = served;
  return core.grants.create(
    core.grants.parseDraft({
      name: draft.name ?? 'Claude',
      tools: draft.tools ?? ['compress-video', 'convert-images', 'transcribe'],
      folders: draft.folders ?? [home.granted],
      ...(draft.scopes && { scopes: draft.scopes }),
    }),
  );
}

// --- Clients framed by hand -------------------------------------------------------

export type Received = {
  jsonrpc?: string;
  id?: unknown;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

/** One frame's bytes: length, kind, body. Nothing is checked. */
export function frame(body: Uint8Array | string, kind = 0): Buffer {
  const bytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  const header = Buffer.alloc(5);
  header.writeUInt32BE(bytes.length, 0);
  header[4] = kind;
  return Buffer.concat([header, bytes]);
}

/**
 * A client of the socket with nothing of the client library: it frames
 * what it is told to send, however wrong, and reads what comes back by the
 * wire's rules until it is told to read lines instead, as an AI app's
 * connection does once let in.
 */
export class Raw {
  readonly received: Received[] = [];
  /** Lines read once the connection left frames behind. */
  readonly lines: Received[] = [];
  /** Every byte that came, as text, to look for what mustn't be there. */
  heard = '';
  #buffer = Buffer.alloc(0);
  #lines = false;
  #closed = false;
  #nextId = 1;
  readonly closed: Promise<void>;

  private constructor(readonly socket: Socket) {
    socket.on('data', (chunk: Buffer) => this.#data(chunk));
    socket.on('error', () => {});
    this.closed = new Promise((resolve) =>
      socket.once('close', () => {
        this.#closed = true;
        resolve();
      }),
    );
  }

  static open(file: string): Promise<Raw> {
    return new Promise((resolve, reject) => {
      const socket = dial(file);
      socket.once('connect', () => resolve(new Raw(socket)));
      socket.once('error', reject);
    });
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  #data(chunk: Buffer) {
    this.heard += chunk.toString('utf8');
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    for (;;) {
      if (this.#lines) {
        const end = this.#buffer.indexOf(0x0a);
        if (end < 0) return;
        const line = this.#buffer.subarray(0, end).toString('utf8');
        this.#buffer = this.#buffer.subarray(end + 1);
        this.lines.push(JSON.parse(line) as Received);
        continue;
      }
      if (this.#buffer.length < 5) return;
      const length = this.#buffer.readUInt32BE(0);
      if (this.#buffer.length < 5 + length) return;
      const kind = this.#buffer[4];
      const body = this.#buffer.subarray(5, 5 + length);
      this.#buffer = this.#buffer.subarray(5 + length);
      if (kind === 0) {
        this.received.push(JSON.parse(body.toString('utf8')) as Received);
      }
    }
  }

  /** The challenge the core sent first. */
  async challenge(): Promise<{ nonce: string; connection: string }> {
    await until(() => this.received.length > 0 || this.#closed);
    const first = this.received[0];
    assert.equal(first?.method, 'challenge');
    return first.params as { nonce: string; connection: string };
  }

  write(bytes: Uint8Array): void {
    if (!this.socket.destroyed) this.socket.write(bytes);
  }

  /** Sends anything as one JSON frame. */
  send(message: unknown): void {
    this.write(frame(JSON.stringify(message)));
  }

  /** The answer to `id`, or null if the connection closed first. */
  async answerTo(id: unknown, ms = 10_000): Promise<Received | null> {
    let found: Received | undefined;
    await until(() => {
      found = this.received.find(
        (message) => message.id === id && message.method === undefined,
      );
      return found !== undefined || this.#closed;
    }, ms);
    return found ?? null;
  }

  /**
   * Asks as `ask` does, waiting and asking again while the core says the
   * grant is calling too fast, for a test that calls more than a grant may
   * in a second.
   */
  async paced(method: string, params?: unknown): Promise<Received | null> {
    for (;;) {
      const answer = await this.ask(method, params);
      if (answer?.error?.code !== -32004) return answer;
      await sleep(100);
    }
  }

  /** Asks, and gives the answer, or null if the connection closed first. */
  ask(method: string, params?: unknown): Promise<Received | null> {
    const id = this.#nextId++;
    this.send({
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined && { params }),
    });
    return this.answerTo(id);
  }

  /** Says hello, and gives the answer. */
  async hello(params: Record<string, unknown>): Promise<Received | null> {
    await this.challenge();
    return this.ask('hello', {
      protocol: [1, 1],
      version: '1.0.0',
      build: 'development',
      ...params,
    });
  }

  /** From now on, reads lines: the MCP side of an AI app's connection. */
  toLines(): void {
    this.#lines = true;
    this.#data(Buffer.alloc(0));
  }

  /** Sends one MCP message as a line. */
  line(message: unknown): void {
    this.write(Buffer.from(`${JSON.stringify(message)}\n`, 'utf8'));
  }

  /** Asks over MCP, and gives the answer, or null if the connection closed. */
  async mcp(
    id: number | string,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<Received | null> {
    this.line({
      jsonrpc: '2.0',
      id,
      method,
      params: { ...MCP_META, ...params },
    });
    let found: Received | undefined;
    await until(() => {
      found = this.lines.find(
        (line) => line.id === id && line.method === undefined,
      );
      return found !== undefined || this.#closed;
    });
    return found ?? null;
  }

  close(): void {
    this.socket.destroy();
  }
}

/** What a client of the current MCP revision sends with each request. */
export const MCP_META = {
  _meta: {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': {},
  },
};

/** The person's own app, let in by the development secret. */
export async function asApp(served: Served): Promise<Raw> {
  const raw = await Raw.open(served.serving.file);
  const answer = await raw.hello({ client: 'app', dev: served.dev });
  assert.ok(answer?.result, JSON.stringify(answer));
  return raw;
}

/** A program with an AI app's key, speaking frames as the command line. */
export async function asCli(served: Served, key: string): Promise<Raw> {
  const raw = await Raw.open(served.serving.file);
  const answer = await raw.hello({ client: 'cli', key, dev: served.dev });
  assert.ok(answer?.result, JSON.stringify(answer));
  return raw;
}

/** An AI app through the bridge: let in by its key, then MCP lines. */
export async function asAiApp(served: Served, key: string): Promise<Raw> {
  const raw = await Raw.open(served.serving.file);
  const answer = await raw.hello({ client: 'mcp', key, dev: served.dev });
  assert.ok(answer?.result, JSON.stringify(answer));
  raw.toLines();
  return raw;
}

/** The core still answers the person's app, and its work goes on. */
export async function stillServes(served: Served): Promise<void> {
  const app = await asApp(served);
  try {
    const listed = await app.ask('catalog.list');
    assert.ok(Array.isArray(listed?.result), JSON.stringify(listed));
  } finally {
    app.close();
  }
}

/** What the audit log holds for a grant, oldest first. */
export function auditOf(served: Served, grant: string) {
  return served.core.audit.list({ grant }).entries.slice().reverse();
}
