// SPDX-License-Identifier: GPL-3.0-or-later
// Toolkits and yt-dlp as methods: who may see and change them, and that
// nothing a job under way needs is removed, or switched, under it. Installs
// run against a local fake release; nothing real is downloaded.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import type { CallContext } from '../../../main/api/method';
import { Registry } from '../../../main/api/registry';
import {
  externalMethods,
  inUseWords,
  installParams,
  pathParams,
  type RunNeeds,
  runNeeds,
  toolkitMethods,
} from '../../../main/methods/toolkits';
import type { ToolkitRelease } from '../../../main/toolkits/catalog';
import { Toolkits } from '../../../main/toolkits/service';
import { ToolkitStore } from '../../../main/toolkits/store';
import { ToolQueue, type ToolHandler } from '../../../main/tools/queue';
import type { ExternalToolsStatus } from '../../../shared/externalTools';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import {
  grantDefaultScopes,
  type Scope,
  scopes,
} from '../../../shared/core/scopes';
import type { ToolkitId } from '../../../shared/toolkits';

const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'toolkit-methods-')));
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
// A grant as a new one is made: the tool list, runs and its own jobs.
const grant = context(
  grantPrincipal,
  scopesFor(grantPrincipal, grantDefaultScopes),
);
// Handed every scope by mistake: the registry must still refuse what a
// grant may never hold.
const greedyGrant = context(grantPrincipal, new Set(scopes));
const launcher = context({ kind: 'launcher' }, new Set(scopes));

const status: ExternalToolsStatus = {
  ytdlp: {
    found: {
      path: '/opt/homebrew/bin/yt-dlp',
      version: '2026.10.26',
      chosen: false,
    },
    problem: null,
    enabled: false,
  },
  scanning: false,
};

/** The methods over fakes, with what each fake was asked. */
function made() {
  const asked: string[] = [];
  const registry = new Registry({ hidden: [] });
  const methods = [
    ...toolkitMethods({
      toolkits: {
        list: () => [],
        install: async (id, variant) => {
          asked.push(`install ${id} ${variant ?? ''}`.trim());
        },
        cancel: (id) => void asked.push(`cancel ${id}`),
        remove: async (id) => void asked.push(`remove ${id}`),
        checkForUpdates: async () => void asked.push('check'),
      },
    }),
    ...externalMethods({
      externalTools: {
        status: () => status,
        scan: async () => status,
        choose: async (file) => {
          asked.push(`choose ${file}`);
          return status;
        },
        forgetChosen: async () => status,
        setEnabled: (_id, on) => {
          asked.push(`enabled ${on}`);
          return status;
        },
      },
    }),
  ];
  for (const method of methods) registry.add(method);
  return { registry, asked, methods };
}

describe('who may see and change toolkits', () => {
  test('anyone who reads the tool list sees how toolkits stand', async () => {
    const { registry } = made();
    assert.deepEqual(await registry.call('toolkits.list', grant, {}), {
      result: [],
    });
    assert.deepEqual(await registry.call('toolkits.list', app, undefined), {
      result: [],
    });
  });

  test('only the app installs, cancels, removes or checks for updates', async () => {
    const { registry, asked } = made();
    const calls: [string, unknown][] = [
      ['toolkits.install', { id: 'media' }],
      ['toolkits.cancel', { id: 'media' }],
      ['toolkits.remove', { id: 'media' }],
      ['toolkits.checkUpdates', {}],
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
      'install media',
      'cancel media',
      'remove media',
      'check',
    ]);
  });

  test('yt-dlp is the app’s alone: its status says where it is', async () => {
    const { registry, asked } = made();
    const calls: [string, unknown][] = [
      ['external.status', {}],
      ['external.rescan', {}],
      ['external.setPath', { path: '/usr/local/bin/yt-dlp' }],
      ['external.forget', {}],
      ['external.setEnabled', { id: 'ytdlp', on: true }],
    ];
    for (const ctx of [grant, greedyGrant, launcher]) {
      for (const [name, params] of calls) {
        const outcome = await registry.call(name, ctx, params);
        assert.ok('error' in outcome, name);
        assert.equal(outcome.error.code, errorCodes.forbidden, name);
      }
    }
    assert.deepEqual(asked, []);
    const set = await registry.call('external.setPath', app, {
      path: '/usr/local/bin/yt-dlp',
    });
    assert.ok('result' in set);
    assert.deepEqual(asked, ['choose /usr/local/bin/yt-dlp']);
  });

  test('yt-dlp’s file is set only by the app, even past the scope', async () => {
    const { methods, asked } = made();
    const setPath = methods.find((one) => one.name === 'external.setPath')!;
    // Run directly, as if a grant had reached it: still refused.
    assert.throws(
      () => setPath.run(greedyGrant, { path: '/tmp/yt-dlp' }),
      /Only Offlane/,
    );
    assert.deepEqual(asked, []);
  });

  test('what a page sends is checked before anything is asked', async () => {
    const { registry, asked } = made();
    const refused: [string, unknown][] = [
      ['toolkits.install', { id: 'downloader' }],
      ['toolkits.install', { id: 'media', variant: 'x'.repeat(65) }],
      ['toolkits.install', { id: 'media', variant: 3 }],
      ['toolkits.remove', 'media'],
      ['toolkits.list', { more: true }],
      ['external.setPath', { path: 'yt-dlp' }],
      ['external.setPath', { path: '/bin/yt-dlp\0x' }],
      ['external.setPath', { path: `/${'a'.repeat(4096)}` }],
      ['external.setEnabled', { id: 'ffmpeg', on: true }],
      ['external.setEnabled', { id: 'ytdlp', on: 'yes' }],
    ];
    for (const [name, params] of refused) {
      const outcome = await registry.call(name, app, params);
      assert.ok('error' in outcome, `${name} ${JSON.stringify(params)}`);
      assert.equal(outcome.error.code, errorCodes.badParams, name);
    }
    assert.deepEqual(asked, []);
    assert.deepEqual(installParams({ id: 'media', variant: undefined }), {
      id: 'media',
    });
    assert.deepEqual(pathParams({ path: '/a/yt-dlp' }), { path: '/a/yt-dlp' });
  });
});

describe('what a job under way needs', () => {
  const catalog = [
    { id: 'tesseract', program: null, role: 'program' },
    { id: 'tessdata-fast-eng', program: 'tesseract', role: 'language' },
    { id: 'tessdata-fast-fra', program: 'tesseract', role: 'language' },
    { id: 'whisper-cpp', program: null, role: 'program' },
    { id: 'whisper-small', program: 'whisper-cpp', role: 'model' },
    { id: 'whisper-base', program: 'whisper-cpp', role: 'model' },
  ];
  const needs = (
    toolId: string,
    engine: { area: 'media' | 'speech' | 'text'; id: string } | null,
  ) =>
    runNeeds([{ job: { toolId, input: 'a.mov' }, engine }], {
      nameOf: (id) => (id === 'compress' ? 'Compress Video' : undefined),
      requires: (id): ToolkitId[] =>
        id === 'compress' || id === 'transcribe' ? ['media'] : [],
      catalog,
    })[0];

  test('a tool’s toolkits, by its name', () => {
    assert.deepEqual(needs('compress', null), {
      name: 'Compress Video',
      input: 'a.mov',
      toolkits: ['media'],
      parts: [],
    });
  });

  test('an engine’s parts, but not its program’s other models', () => {
    assert.deepEqual(
      needs('transcribe', { area: 'speech', id: 'whisper-small' }).parts,
      ['whisper-cpp', 'whisper-small'],
    );
  });

  test('every language its program reads', () => {
    const { parts } = needs('extract', { area: 'text', id: 'tesseract' });
    assert.ok(parts.includes('tessdata-fast-eng'));
    assert.ok(parts.includes('tessdata-fast-fra'));
    assert.ok(!parts.includes('whisper-cpp'));
  });

  test('an engine that comes in a toolkit holds that toolkit', () => {
    assert.deepEqual(needs('mute', { area: 'media', id: 'ffmpeg' }).toolkits, [
      'media',
    ]);
    assert.deepEqual(
      needs('mute', { area: 'media', id: 'macos' }).toolkits,
      [],
    );
  });
});

describe('the words for a refusal', () => {
  const run = (name: string, input: string) => ({ name, input });

  test('none when no job needs it', () => {
    assert.equal(inUseWords([]), null);
  });

  test('one job, or several, each named', () => {
    assert.equal(
      inUseWords([run('Compress Video', 'holiday.mov')]),
      'In use by 1 job: Compress Video (holiday.mov). Try again once it ends.',
    );
    assert.equal(
      inUseWords([
        run('Compress Video', 'holiday.mov'),
        run('Transcribe', 'talk.m4a'),
      ]),
      'In use by 2 jobs: Compress Video (holiday.mov) and Transcribe (talk.m4a). Try again once they end.',
    );
  });

  test('many: the first few, and how many more', () => {
    const words = inUseWords(
      ['a', 'b', 'c', 'd', 'e'].map((one) => run('Mute', `${one}.mov`)),
    );
    assert.equal(
      words,
      'In use by 5 jobs: Mute (a.mov), Mute (b.mov), Mute (c.mov) and 2 more. Try again once they end.',
    );
  });

  test('a long name is cut short', () => {
    const words = inUseWords([run('Mute', `${'x'.repeat(200)}.mov`)])!;
    assert.ok(words.length < 120);
    assert.ok(words.includes('…'));
  });
});

describe('the queue’s runs under way', () => {
  test('listed while queued or running, gone once ended', async () => {
    const dir = mkdtempSync(path.join(tmp, 'queue-'));
    const input = path.join(dir, 'in.txt');
    writeFileSync(input, 'x');
    let release!: () => void;
    const tool: ToolHandler = {
      options: {},
      run: () => new Promise<void>((resolve) => (release = resolve)),
    };
    const queue = new ToolQueue({
      handlers: new Map([['tool', tool]]),
      getFfmpeg: () => null,
      getOutputDir: () => dir,
    });
    const [job] = queue.run('tool', { files: [input], links: [], values: {} });
    assert.deepEqual(
      queue.underWay().map((run) => [run.job.id, run.engine]),
      [[job.id, null]],
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await new Promise<void>((resolve) => {
      const check = () => {
        if (queue.list()[0]?.status === 'done') resolve();
      };
      queue.on('job-updated', check);
      check();
    });
    assert.deepEqual(queue.underWay(), []);
  });
});

const zipAvailable = spawnSync('zip', ['-v']).status === 0;

describe(
  'installing and removing toolkits',
  { skip: !zipAvailable && 'needs zip' },
  () => {
    const requests: string[] = [];
    let base = '';
    let server: http.Server;
    /** Answers hold back until this is called, when set. */
    let holdUntil: Promise<void> | null = null;

    before(async () => {
      server = http.createServer(async (request, response) => {
        const name = new URL(request.url ?? '/', 'http://x').pathname.slice(1);
        requests.push(name);
        const file = path.join(tmp, 'served', name);
        if (!existsSync(file)) {
          response.writeHead(404).end();
          return;
        }
        if (holdUntil) await holdUntil;
        response.end(readFileSync(file));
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

    /** A zip of a fake ffmpeg (answering with `config`) and ffprobe. */
    function fakeArchive(name: string, config: string) {
      const dir = path.join(tmp, `src-${name}`, 'bin');
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        path.join(dir, 'ffmpeg'),
        `#!/bin/sh\necho "configuration: ${config}"\n`,
        { mode: 0o755 },
      );
      writeFileSync(
        path.join(dir, 'ffprobe'),
        '#!/bin/sh\necho "ffprobe version 9.9.9 Copyright (c) the FFmpeg developers"\n',
        { mode: 0o755 },
      );
      mkdirSync(path.join(tmp, 'served'), { recursive: true });
      const zip = path.join(tmp, 'served', `${name}.zip`);
      const made = spawnSync('zip', ['-qr', zip, 'bin'], {
        cwd: path.join(tmp, `src-${name}`),
      });
      assert.equal(made.status, 0);
      const sha256 = createHash('sha256')
        .update(readFileSync(zip))
        .digest('hex');
      return { url: `${base}/${name}.zip`, sha256, name: `${name}.zip` };
    }

    const release = (
      archive: { url: string; sha256: string },
      variant: 'gpl' | 'lgpl',
      version = '9.9.9',
    ): ToolkitRelease => ({
      version,
      host: 'localhost',
      archives: [
        {
          ...archive,
          size: 1,
          pick: [{ name: 'ffmpeg' }, { name: 'ffprobe' }],
        },
      ],
      binaries: { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
      checks: [
        variant === 'gpl'
          ? { binary: 'ffmpeg', args: ['-buildconf'], expect: '--enable-gpl' }
          : {
              binary: 'ffmpeg',
              args: ['-buildconf'],
              forbid: '--enable-(gpl|nonfree)\\b',
            },
        { binary: 'ffprobe', args: ['-version'], expect: '^ffprobe version' },
      ],
    });

    let n = 0;
    /** A service over a fresh folder offering a GPL and an LGPL build, with
     *  the jobs under way it is told of. */
    function service(root = path.join(tmp, `root-${++n}`), version = '9.9.9') {
      const gpl = fakeArchive(`gpl-${n}-${version}`, '--enable-gpl');
      const lgpl = fakeArchive(`lgpl-${n}-${version}`, '--disable-gpl');
      const runs: RunNeeds[] = [];
      const toolkits = new Toolkits({
        store: new ToolkitStore(root),
        target: 'test-target',
        overlays: [
          {
            media: {
              gpl: { 'test-target': release(gpl, 'gpl', version) },
              lgpl: { 'test-target': release(lgpl, 'lgpl', version) },
            },
          },
        ],
        inUse: (id) =>
          inUseWords(runs.filter((run) => run.toolkits.includes(id))),
      });
      return { toolkits, runs, root, gpl, lgpl };
    }
    const compressing: RunNeeds = {
      name: 'Compress Video',
      input: 'holiday.mov',
      toolkits: ['media'],
      parts: [],
    };

    test('two installs of one toolkit at once: one download, two answers', async () => {
      const { toolkits, gpl } = service();
      let open!: () => void;
      holdUntil = new Promise<void>((resolve) => (open = resolve));
      const first = toolkits.install('media', 'gpl');
      const second = toolkits.install('media', 'gpl');
      // Another build of it, meanwhile, is refused.
      await assert.rejects(
        toolkits.install('media', 'lgpl'),
        /already being installed/,
      );
      holdUntil = null;
      open();
      await Promise.all([first, second]);
      assert.equal(requests.filter((one) => one === gpl.name).length, 1);
      assert.equal(toolkits.store.installed('media')?.variant, 'gpl');
    });

    test('a remove while a job needs it is refused, and allowed once it ends', async () => {
      const { toolkits, runs } = service();
      await toolkits.install('media', 'gpl');
      runs.push(compressing);
      await assert.rejects(
        toolkits.remove('media'),
        /In use by 1 job: Compress Video \(holiday\.mov\)/,
      );
      assert.ok(toolkits.isInstalled('media'));
      // Through the method too, with the same words.
      const registry = new Registry({ hidden: [] });
      for (const method of toolkitMethods({ toolkits })) registry.add(method);
      const outcome = await registry.call('toolkits.remove', app, {
        id: 'media',
      });
      assert.ok(
        'error' in outcome && /In use by 1 job/.test(outcome.error.message),
      );
      runs.length = 0;
      await toolkits.remove('media');
      assert.equal(toolkits.isInstalled('media'), false);
    });

    test('another variant is refused while a job needs it; an update isn’t', async () => {
      const { toolkits, runs } = service();
      await toolkits.install('media', 'gpl');
      runs.push(compressing);
      await assert.rejects(
        toolkits.install('media', 'lgpl'),
        /In use by 1 job/,
      );
      assert.equal(toolkits.store.installed('media')?.variant, 'gpl');
      // The same variant again is an update, which leaves the job its build.
      await toolkits.install('media', 'gpl');
      runs.length = 0;
      await toolkits.install('media', 'lgpl');
      assert.equal(toolkits.store.installed('media')?.variant, 'lgpl');
    });

    test('an update while a job runs keeps the job’s build until it ends', async () => {
      const first = service();
      await first.toolkits.install('media', 'gpl');
      const old = first.toolkits.store.installed('media')!.dir;
      // The same folder, now offered a newer version.
      const later = service(first.root, '10.0.0');
      later.runs.push(compressing);
      await later.toolkits.install('media', 'gpl');
      const now = later.toolkits.store.installed('media')!;
      assert.equal(now.version, '10.0.0');
      assert.notEqual(now.dir, old);
      assert.ok(existsSync(old), 'the job’s build is still there');
      // Swept while the job still runs: kept.
      await later.toolkits.sweep();
      assert.ok(existsSync(old));
      later.runs.length = 0;
      await later.toolkits.sweep();
      assert.equal(existsSync(old), false);
      assert.ok(existsSync(now.dir));
    });

    test('no status holds a path', async () => {
      const { toolkits, root } = service();
      await toolkits.install('media', 'gpl');
      const said: string[] = [JSON.stringify(toolkits.list())];
      toolkits.on('changed', (list) => said.push(JSON.stringify(list)));
      await toolkits.install('media', 'lgpl');
      for (const text of said) {
        assert.ok(!text.includes(root), text);
        assert.ok(!text.includes(tmp), text);
      }
    });
  },
);
