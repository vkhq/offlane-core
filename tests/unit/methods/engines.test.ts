// SPDX-License-Identifier: GPL-3.0-or-later
// The engines as methods: who may see them and who may download, remove or
// update them; that a part a job under way needs isn't removed under it,
// nor its old build by an update; and that nothing said holds a path.
// Downloads come from a local fake release; nothing real is downloaded.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import type { CallContext } from '../../../main/api/method';
import { Registry } from '../../../main/api/registry';
import { EngineDownloads } from '../../../main/engines/downloads';
import { InstalledEngines } from '../../../main/engines/installed';
import { engineMethods } from '../../../main/methods/engines';
import { inUseWords, type RunNeeds } from '../../../main/methods/toolkits';
import type { PublishedPart } from '../../../main/toolkits/parts';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import {
  grantDefaultScopes,
  type Scope,
  scopes,
} from '../../../shared/core/scopes';
import type { EngineDownloadsView } from '../../../shared/engineDownloads';
import type { EngineView } from '../../../shared/engines';

const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'engine-methods-')));
after(() => rmSync(tmp, { recursive: true, force: true }));

const context = (
  principal: Principal,
  held: ReadonlySet<Scope> = scopesFor(principal),
): CallContext => ({
  principal,
  scopes: held,
  owner:
    principal.kind === 'app' ? localOwner(1) : ownerKey('c1', principal.kind),
  signal: new AbortController().signal,
  audit: () => {},
});

const app = context({ kind: 'app' });
const grantPrincipal: Principal = {
  kind: 'grant',
  grant: 'g1',
  name: 'An AI App',
};
const grant = context(
  grantPrincipal,
  scopesFor(grantPrincipal, grantDefaultScopes),
);
const greedyGrant = context(grantPrincipal, new Set(scopes));
const launcher = context({ kind: 'launcher' }, new Set(scopes));

const emptyView = { tools: [] } as unknown as EngineView;
const emptyDownloads = {} as EngineDownloadsView;

/** The methods over fakes, with what each fake was asked. */
function made(fail?: Error) {
  const asked: string[] = [];
  const say = (what: string) => {
    if (fail) throw fail;
    asked.push(what);
  };
  const registry = new Registry({ hidden: [] });
  for (const method of engineMethods({
    engines: { view: () => emptyView },
    downloads: {
      view: () => emptyDownloads,
      languages: (area, id) => {
        say(`languages ${String(area)} ${String(id)}`);
        return { engine: { id: '', area: 'text', name: '' }, languages: [] };
      },
      sheet: async (area, id, ...rest) => {
        say(`sheet ${String(area)} ${String(id)} ${rest.length}`);
        return {} as never;
      },
      start: async (area, id, ...rest) =>
        say(`start ${String(area)} ${String(id)} ${rest.map(String).join()}`),
      cancel: (area, id) => say(`cancel ${String(area)} ${String(id)}`),
      remove: async (id) => say(`remove ${String(id)}`),
      update: async (id) => say(`update ${String(id)}`),
    },
  })) {
    registry.add(method);
  }
  return { registry, asked };
}

describe('who may see and download engines', () => {
  test('anyone who reads the tool list sees them and what a download takes', async () => {
    const { registry } = made();
    for (const [name, params] of [
      ['engines.view', {}],
      ['engines.downloads', undefined],
      ['engines.languages', { area: 'text', id: 'tesseract' }],
    ] as const) {
      assert.ok('result' in (await registry.call(name, grant, params)), name);
    }
  });

  test('only the app sees the sheet, downloads, stops, removes or updates them', async () => {
    const { registry, asked } = made();
    const calls: [string, unknown][] = [
      ['engines.sheet', { area: 'speech', id: 'whisper-small' }],
      ['engines.download', { area: 'speech', id: 'whisper-small' }],
      ['engines.cancel', { area: 'speech', id: 'whisper-small' }],
      ['engines.remove', { id: 'whisper-small' }],
      ['engines.update', { id: 'whisper-cpp' }],
    ];
    for (const ctx of [grant, greedyGrant, launcher]) {
      for (const [name, params] of calls) {
        const outcome = await registry.call(name, ctx, params);
        assert.ok('error' in outcome, name);
        assert.equal(outcome.error.code, errorCodes.forbidden, name);
      }
    }
    assert.deepEqual(asked, []);
    for (const [name, params] of calls) {
      assert.ok('result' in (await registry.call(name, app, params)), name);
    }
    assert.deepEqual(asked, [
      'sheet speech whisper-small 0',
      'start speech whisper-small ',
      'cancel speech whisper-small',
      'remove whisper-small',
      'update whisper-cpp',
    ]);
  });

  test('a language goes through only when named', async () => {
    const { registry, asked } = made();
    await registry.call('engines.download', app, {
      area: 'text',
      id: 'tesseract',
      language: 'fra',
    });
    await registry.call('engines.sheet', app, {
      area: 'text',
      id: 'tesseract',
      language: undefined,
    });
    assert.deepEqual(asked, [
      'start text tesseract fra',
      'sheet text tesseract 0',
    ]);
  });

  test('what a page sends is checked before anything is asked', async () => {
    const { registry, asked } = made();
    const refused: [string, unknown][] = [
      ['engines.download', { area: 'speech' }],
      ['engines.download', { area: 'speech', id: 'x'.repeat(65) }],
      ['engines.download', { area: 'speech', id: 'a', language: 3 }],
      ['engines.sheet', ['speech', 'whisper-small']],
      ['engines.remove', { id: 12 }],
      ['engines.update', null],
      ['engines.view', { more: true }],
    ];
    for (const [name, params] of refused) {
      const outcome = await registry.call(name, app, params);
      assert.ok('error' in outcome, `${name} ${JSON.stringify(params)}`);
      assert.equal(outcome.error.code, errorCodes.badParams, name);
    }
    assert.deepEqual(asked, []);
  });

  test('a failure that names a path is said plainly', async () => {
    const { registry } = made(
      new Error(`ENOSPC: no space left, write '${tmp}/engines/a/.download-0'`),
    );
    const outcome = await registry.call('engines.download', app, {
      area: 'speech',
      id: 'whisper-small',
    });
    assert.ok('error' in outcome);
    assert.equal(
      outcome.error.message,
      'The download couldn’t be finished. Try again.',
    );
  });
});

describe('engine parts a job needs', () => {
  const served = new Map<string, Buffer>();
  let base = '';
  let server: http.Server;
  before(async () => {
    server = http.createServer((request, response) => {
      const name = decodeURIComponent(
        new URL(request.url ?? '/', 'http://x').pathname,
      ).slice(1);
      const bytes = served.get(name);
      if (!bytes) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { 'Content-Length': bytes.length });
      response.end(bytes);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => {
    server.closeAllConnections();
    server.close();
  });

  /** A model, published in `release`, served with bytes of its own. */
  const model = (release: string): PublishedPart => {
    const bytes = Buffer.from(`model of ${release}`);
    served.set(`${release}/model.bin`, bytes);
    return {
      id: 'model',
      name: 'A Model',
      role: 'model',
      program: null,
      version: release,
      release,
      licence: { name: 'MIT', url: 'https://spdx.org/licenses/MIT.html' },
      madeBy: 'Tests',
      targets: ['any'],
      files: [
        {
          name: 'model.bin',
          as: 'model.bin',
          size: bytes.length,
          hash: { sha256: createHash('sha256').update(bytes).digest('hex') },
        },
      ],
      contents: ['model.bin'],
    };
  };

  const transcribing: RunNeeds = {
    name: 'Transcribe',
    input: 'talk.m4a',
    toolkits: [],
    parts: ['model'],
  };

  const engines = (root: string, part: PublishedPart, runs: RunNeeds[]) =>
    new InstalledEngines({
      root,
      target: 'mac-arm64',
      catalog: [part],
      url: (release, name) => `${base}/${release}/${name}`,
      freeBytes: async () => 1e15,
      inUse: (id) => inUseWords(runs.filter((run) => run.parts.includes(id))),
    });

  /** The part's build folders, by name. */
  const builds = (root: string) =>
    readdirSync(path.join(root, 'model', 'model')).filter(
      (name) => !name.startsWith('.') && name !== 'current.json',
    );

  test('a remove while a job needs it is refused, and allowed once it ends', async () => {
    const root = mkdtempSync(path.join(tmp, 'remove-'));
    const runs: RunNeeds[] = [];
    const installed = engines(root, model('r1'), runs);
    await installed.install(['model']);
    runs.push(transcribing);
    await assert.rejects(
      installed.remove('model'),
      /In use by 1 job: Transcribe \(talk\.m4a\)/,
    );
    assert.ok(installed.installed('model'));
    runs.length = 0;
    await installed.remove('model');
    assert.equal(installed.installed('model'), null);
  });

  test('an update while a job runs keeps the job’s build until it ends', async () => {
    const root = mkdtempSync(path.join(tmp, 'update-'));
    const runs: RunNeeds[] = [];
    await engines(root, model('r1'), runs).install(['model']);
    const [old] = builds(root);
    const later = engines(root, model('r2'), runs);
    runs.push(transcribing);
    await later.install(['model']);
    assert.equal(later.installed('model')?.release, 'r2');
    assert.equal(builds(root).length, 2);
    assert.ok(builds(root).includes(old));
    await later.sweep();
    assert.ok(builds(root).includes(old));
    runs.length = 0;
    await later.sweep();
    assert.deepEqual(builds(root), [
      path.basename(later.installed('model')!.dir),
    ]);
  });

  test('without a job, an update leaves no old build', async () => {
    const root = mkdtempSync(path.join(tmp, 'plain-'));
    await engines(root, model('r1'), []).install(['model']);
    const later = engines(root, model('r3'), []);
    await later.install(['model']);
    assert.equal(builds(root).length, 1);
  });

  test('no view holds a path', async () => {
    const root = mkdtempSync(path.join(tmp, 'view-'));
    const part = model('r4');
    const installed = engines(root, part, []);
    await installed.install(['model']);
    const downloads = new EngineDownloads({
      parts: installed,
      catalog: [part],
      tools: [],
      offers: () => [],
    });
    const registry = new Registry({ hidden: [] });
    for (const method of engineMethods({
      engines: { view: () => emptyView },
      downloads,
    })) {
      registry.add(method);
    }
    const outcome = await registry.call('engines.downloads', grant, {});
    assert.ok('result' in outcome);
    const text = JSON.stringify(outcome.result);
    assert.ok((outcome.result as EngineDownloadsView).families.length > 0);
    assert.ok(!text.includes(root), text);
    assert.ok(!text.includes(tmp), text);
  });
});
