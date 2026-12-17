// SPDX-License-Identifier: GPL-3.0-or-later
// The downloaded engines' parts: what is published, and installing,
// checking, updating and removing each part on its own, against a local
// fake release. Nothing real is downloaded.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { ENGINES } from '../../shared/engines';
import { InstalledEngines, NotEnoughSpace } from '../../src/engines/installed';
import { InstallCanceled } from '../../src/toolkits/installer';
import {
  DownloadInterrupted,
  hashFile,
} from '../../src/toolkits/partInstaller';
import {
  PIECE_BYTES,
  type PartFile,
  type PublishedPart,
  SPARE_BYTES,
  downloadPart,
  installOrder,
  partDir,
  pieceAt,
  piecesFit,
  releaseUrl,
  removedWith,
  spaceNeeded,
} from '../../src/toolkits/parts';
import { publishedParts } from '../../src/toolkits/publishedParts';

const sha256 = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');
const gitSha1 = (bytes: Buffer) =>
  createHash('sha1')
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest('hex');

const file = (name: string, bytes: Buffer, extra: Partial<PartFile> = {}) =>
  ({
    name,
    as: name,
    size: bytes.length,
    hash: { sha256: sha256(bytes) },
    ...extra,
  }) satisfies PartFile;

const part = (
  over: Partial<PublishedPart> & { id: string },
): PublishedPart => ({
  name: over.id,
  role: 'model',
  program: null,
  version: '1',
  release: 'r1',
  licence: { name: 'MIT', url: 'https://spdx.org/licenses/MIT.html' },
  madeBy: 'Tests',
  targets: ['any'],
  files: [],
  contents: [],
  ...over,
});

describe('published parts', () => {
  test('every part an engine names is published, once', () => {
    const ids = publishedParts.map((one) => one.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const engine of ENGINES) {
      for (const id of engine.parts ?? []) {
        assert.ok(ids.includes(id), `${engine.id} needs ${id}`);
      }
    }
  });

  test('each model belongs to a published program', () => {
    for (const one of publishedParts) {
      if (one.role === 'program') {
        assert.equal(one.program, null, one.id);
        continue;
      }
      const program = publishedParts.find((other) => other.id === one.program);
      assert.equal(program?.role, 'program', one.id);
    }
  });

  test('every file is pinned, sized, and kept inside its part', () => {
    for (const one of publishedParts) {
      assert.ok(one.files.length > 0, one.id);
      assert.ok(one.contents.length > 0, one.id);
      for (const each of one.files) {
        assert.ok(each.size > 0, each.name);
        if ('sha256' in each.hash) {
          assert.match(each.hash.sha256, /^[a-f0-9]{64}$/, each.name);
        } else {
          assert.match(each.hash.gitSha1, /^[a-f0-9]{40}$/, each.name);
        }
        assert.ok(piecesFit(each), each.name);
        for (const name of [each.as, ...one.contents]) {
          assert.ok(!name.startsWith('/') && !name.split('/').includes('..'));
        }
        assert.ok(
          releaseUrl(one.release, each.name).startsWith(
            'https://github.com/vkhq/offlane-toolkits/releases/download/',
          ),
        );
      }
    }
  });

  test('programs are for Apple silicon, but the WebAssembly ones', () => {
    const everyMac = ['translation-engine', 'pandoc'];
    for (const one of publishedParts.filter((p) => p.role === 'program')) {
      assert.deepEqual(
        one.targets,
        everyMac.includes(one.id) ? ['any'] : ['mac-arm64'],
        one.id,
      );
    }
  });

  test('the document converter is pinned to its release, GPL and all', () => {
    const pandoc = publishedParts.find((one) => one.id === 'pandoc')!;
    assert.equal(pandoc.release, 'pandoc-3.14-r1');
    // pandoc is GPL-2.0-or-later; the build as a whole, GPL-3.0-or-later.
    assert.equal(pandoc.licence.name, 'GPL-3.0-or-later');
    assert.equal(
      pandoc.licence.url,
      'https://spdx.org/licenses/GPL-3.0-or-later.html',
    );
    assert.deepEqual(pandoc.contents, ['pandoc.wasm']);
    const row = downloadPart(pandoc);
    assert.equal(row.bytes, 17_294_326);
    assert.equal(
      row.sha256,
      'd74eb427b14ec0366b8ef7d35d1d641924804b486455a1854c8e976b7f83c94b',
    );
    assert.ok(row.madeBy.length > 0);
  });

  test('a file too big for one is in pieces of the published length', () => {
    const qwen = publishedParts.find((one) => one.id === 'qwen3.5-4b')!;
    const [model] = qwen.files;
    assert.equal(model.pieces?.length, 2);
    assert.equal(pieceAt(model, PIECE_BYTES)?.index, 1);
    assert.equal(pieceAt(model, model.size), null);
  });

  test('languages are named for people, as the sheet shows them', () => {
    const name = (id: string) =>
      publishedParts.find((one) => one.id === id)?.name;
    assert.equal(name('tessdata-fast-eng'), 'English');
    assert.equal(name('tessdata-best-eng'), 'English, Better');
    assert.equal(name('tessdata-fast-chi_sim'), 'Chinese (Simplified)');
    assert.equal(name('translation-en-fr'), 'English → French');
    assert.equal(
      name('translation-en-zh-Hans'),
      'English → Simplified Chinese',
    );
    assert.equal(
      name('translation-zh-Hant-en'),
      'Traditional Chinese → English',
    );
    const french = publishedParts.find(
      (one) => one.id === 'translation-en-fr',
    )!;
    assert.ok(french.files.every((each) => each.name === `en-fr--${each.as}`));
  });

  test('a sheet row gives the first file’s SHA-256, or none for Git’s', () => {
    const whisper = publishedParts.find((one) => one.id === 'whisper-small')!;
    assert.equal(
      downloadPart(whisper).sha256,
      'sha256' in whisper.files[0].hash ? whisper.files[0].hash.sha256 : '',
    );
    assert.equal(downloadPart(whisper).bytes, 487_601_967);
    const eng = publishedParts.find((one) => one.id === 'tessdata-fast-eng')!;
    assert.equal(downloadPart(eng).sha256, '');
    assert.equal(downloadPart(eng).role, 'language');
  });
});

describe('deciding an install', () => {
  const program = part({ id: 'prog', role: 'program', targets: ['mac-arm64'] });
  const model = part({ id: 'mod', program: 'prog' });
  const other = part({ id: 'other', program: 'prog' });
  const catalog = [model, program, other];

  test('programs come first, each once', () => {
    assert.deepEqual(
      installOrder(catalog, ['mod', 'prog', 'mod'], 'mac-arm64').map(
        (one) => one.id,
      ),
      ['prog', 'mod'],
    );
  });

  test('a part made up, or not built for this Mac, is refused', () => {
    assert.throws(() => installOrder(catalog, ['nope'], 'mac-arm64'));
    assert.throws(() => installOrder(catalog, ['prog'], 'mac-x64'));
    assert.doesNotThrow(() => installOrder(catalog, ['mod'], 'mac-x64'));
  });

  test('removing a program takes its models', () => {
    assert.deepEqual(removedWith(catalog, 'prog'), ['prog', 'mod', 'other']);
    assert.deepEqual(removedWith(catalog, 'mod'), ['mod']);
    assert.equal(partDir(model), 'prog/mod');
    assert.equal(partDir(program), 'prog/prog');
  });

  test('space: what is still to come, room to unpack, and a spare', () => {
    const zip = file('a.zip', Buffer.alloc(100), { unpack: true });
    const big = file('b.bin', Buffer.alloc(1000));
    const parts = [
      part({ id: 'p', files: [zip] }),
      part({ id: 'm', files: [big] }),
    ];
    assert.equal(spaceNeeded(parts), SPARE_BYTES + 100 + 400 + 1000);
    assert.equal(
      spaceNeeded(parts, (_part, one) => (one === big ? 600 : 0)),
      SPARE_BYTES + 100 + 400 + 400,
    );
    assert.equal(
      spaceNeeded(parts, () => 5000),
      SPARE_BYTES + 400,
    );
  });

  test('pieces: where an offset falls, and whether they add up', () => {
    const split: PartFile = {
      ...file('x', Buffer.alloc(25)),
      pieces: ['x.part1', 'x.part2', 'x.part3'],
      pieceBytes: 10,
    };
    assert.deepEqual(pieceAt(split, 0), { index: 0, offset: 0 });
    assert.deepEqual(pieceAt(split, 13), { index: 1, offset: 3 });
    assert.deepEqual(pieceAt(split, 24), { index: 2, offset: 4 });
    assert.equal(pieceAt(split, 25), null);
    assert.ok(piecesFit(split));
    assert.ok(!piecesFit({ ...split, size: 31 }));
    assert.ok(!piecesFit({ ...split, size: 20 }));
    assert.deepEqual(pieceAt(file('y', Buffer.alloc(9)), 4), {
      index: 0,
      offset: 4,
    });
  });
});

// --- Installing, against a local fake release ---------------------------

const zipAvailable = spawnSync('zip', ['-v']).status === 0;

type Served = {
  bytes: Buffer;
  /** Sends only this many bytes, then drops the connection, this many
   *  times. */
  dropAfter?: { bytes: number; times: number };
  /** Sends only this many bytes, then nothing more until the client
   *  goes. */
  stallAfter?: number;
  /** Answers with this status instead. */
  status?: number;
  /** Ignores Range and sends it all. */
  noRanges?: boolean;
};

describe('installing parts', { skip: !zipAvailable && 'needs zip' }, () => {
  const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'engine-parts-')));
  const served = new Map<string, Served>();
  const requests: { path: string; range: string | undefined }[] = [];
  let base = '';
  let server: http.Server;

  before(async () => {
    server = http.createServer((request, response) => {
      const name = decodeURIComponent(
        new URL(request.url ?? '/', 'http://x').pathname,
      ).slice(1);
      requests.push({ path: name, range: request.headers.range });
      const item = served.get(name);
      if (!item) {
        response.writeHead(404).end();
        return;
      }
      if (item.status) {
        response.writeHead(item.status).end();
        return;
      }
      let body = item.bytes;
      let status = 200;
      const range = /^bytes=(\d+)-$/.exec(request.headers.range ?? '');
      if (range && !item.noRanges) {
        const from = Number(range[1]);
        if (from >= body.length) {
          response.writeHead(416).end();
          return;
        }
        body = body.subarray(from);
        status = 206;
      }
      if (item.dropAfter && item.dropAfter.times > 0) {
        item.dropAfter.times -= 1;
        response.writeHead(status, { 'Content-Length': body.length });
        response.write(body.subarray(0, item.dropAfter.bytes), () =>
          setTimeout(() => response.socket?.destroy(), 20),
        );
        return;
      }
      response.writeHead(status, { 'Content-Length': body.length });
      if (item.stallAfter !== undefined) {
        response.write(body.subarray(0, item.stallAfter));
        return;
      }
      response.end(body);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  /** A program zip holding bin/fake-cli, which answers "fake-cli 1.0". */
  const makeProgramZip = (version = '1.0') => {
    const dir = mkdtempSync(path.join(tmp, 'zip-'));
    mkdirSync(path.join(dir, 'bin'));
    mkdirSync(path.join(dir, 'licenses'));
    writeFileSync(
      path.join(dir, 'bin', 'fake-cli'),
      `#!/bin/sh\necho "fake-cli ${version}"\n`,
      { mode: 0o755 },
    );
    writeFileSync(path.join(dir, 'licenses', 'LICENSE.txt'), 'MIT\n');
    const out = path.join(dir, 'program.zip');
    const result = spawnSync('zip', ['-qr', out, 'bin', 'licenses'], {
      cwd: dir,
    });
    assert.equal(result.status, 0);
    return readFileSync(out);
  };

  let counter = 0;
  /** A program and a model of it, served under fresh names. */
  const fakeEngine = (
    options: { modelBytes?: number; release?: string } = {},
  ) => {
    const n = ++counter;
    const release = options.release ?? `r${n}`;
    const zip = makeProgramZip(release);
    const model = Buffer.alloc(options.modelBytes ?? 4096, n);
    const zipName = `prog-${n}.zip`;
    const modelName = `model-${n}.bin`;
    served.set(`${release}/${zipName}`, { bytes: zip });
    served.set(`${release}/${modelName}`, { bytes: model });
    const program = part({
      id: `prog${n}`,
      role: 'program',
      release,
      targets: ['mac-arm64'],
      files: [file(zipName, zip, { unpack: true })],
      contents: ['bin/fake-cli', 'licenses/LICENSE.txt'],
      programs: { 'fake-cli': 'bin/fake-cli' },
      checks: [
        { binary: 'fake-cli', args: ['--version'], expect: '^fake-cli ' },
      ],
    });
    const modelPart = part({
      id: `model${n}`,
      program: `prog${n}`,
      release,
      files: [{ ...file(modelName, model), as: 'model.bin' }],
      contents: ['model.bin'],
    });
    return { program, model: modelPart, zip, modelBytes: model, release };
  };

  const engines = (
    catalog: PublishedPart[],
    root = mkdtempSync(path.join(tmp, 'root-')),
    freeBytes = async () => 1e15,
  ) =>
    new InstalledEngines({
      root,
      target: 'mac-arm64',
      catalog,
      url: (release, name) =>
        `${base}/${encodeURIComponent(release)}/${encodeURIComponent(name)}`,
      freeBytes,
    });

  /** Every file and folder under `dir`, as relative paths. */
  const tree = (dir: string) =>
    existsSync(dir)
      ? readdirSync(dir, { recursive: true }).map(String).sort()
      : [];

  test('installs a program and one model, each on its own', async () => {
    const { program, model, modelBytes } = fakeEngine();
    const installed = engines([program, model]);
    assert.deepEqual(installed.part(program.id)?.bytes, program.files[0].size);
    await installed.install([program.id]);
    assert.ok(installed.installed(program.id));
    assert.equal(installed.installed(model.id), null);
    await installed.install([model.id]);
    const got = installed.installed(model.id)!;
    assert.equal(got.release, model.release);
    assert.equal(installed.installedBytes(model.id), modelBytes.length);
    const cli = await installed.file(program.id, 'bin/fake-cli');
    assert.ok(cli && readFileSync(cli, 'utf8').includes('fake-cli'));
    assert.ok(await installed.verify(program.id));
    assert.ok(await installed.verify(model.id));
    // Nothing of the downloads is left beside what was installed.
    const root = path.dirname(path.dirname(path.dirname(got.dir)));
    assert.deepEqual(
      tree(root).filter((name) => /\.(download|staging|resume)-/.test(name)),
      [],
    );
    assert.equal(installed.state(model.id).state, 'idle');
  });

  test('installs both at once, the program first', async () => {
    const { program, model } = fakeEngine();
    const installed = engines([model, program]);
    requests.length = 0;
    await installed.install([model.id, program.id]);
    assert.ok(installed.installed(program.id) && installed.installed(model.id));
    assert.match(requests[0].path, /prog-/);
  });

  test('a file pinned by Git’s hash installs', async () => {
    const bytes = Buffer.from('a language file\n');
    served.set('git/eng.traineddata', { bytes });
    const language = part({
      id: 'lang-git',
      release: 'git',
      role: 'language',
      files: [
        {
          name: 'eng.traineddata',
          as: 'eng.traineddata',
          size: bytes.length,
          hash: { gitSha1: gitSha1(bytes) },
        },
      ],
      contents: ['eng.traineddata'],
    });
    const installed = engines([language]);
    await installed.install([language.id]);
    assert.ok(await installed.file(language.id, 'eng.traineddata'));
  });

  test('a download that doesn’t match its hash is refused and deleted', async () => {
    const { program, model } = fakeEngine();
    const wrong = {
      ...model,
      files: [{ ...model.files[0], hash: { sha256: 'a'.repeat(64) } }],
    };
    const root = mkdtempSync(path.join(tmp, 'root-'));
    const installed = engines([program, wrong], root);
    await assert.rejects(installed.install([wrong.id]), /checksum/);
    assert.equal(installed.installed(wrong.id), null);
    assert.equal(installed.state(wrong.id).state, 'error');
    assert.deepEqual(tree(root), []);
  });

  test('a split file is joined from its pieces and checked whole', async () => {
    const whole = Buffer.from('0123456789abcdefghijklmnopqrstuvwxy');
    served.set('split/big.part1', { bytes: whole.subarray(0, 16) });
    served.set('split/big.part2', { bytes: whole.subarray(16, 32) });
    served.set('split/big.part3', { bytes: whole.subarray(32) });
    const big = part({
      id: 'big',
      release: 'split',
      files: [
        {
          ...file('big', whole),
          pieces: ['big.part1', 'big.part2', 'big.part3'],
          pieceBytes: 16,
        },
      ],
      contents: ['big'],
    });
    const installed = engines([big]);
    await installed.install(['big']);
    const got = await installed.file('big', 'big');
    assert.deepEqual(readFileSync(got!), whole);
  });

  test('an interrupted download picks up where it stopped', async () => {
    const { program, model, modelBytes, release } = fakeEngine({
      modelBytes: 200_000,
    });
    const name = `${release}/${model.files[0].name}`;
    served.get(name)!.dropAfter = { bytes: 50_000, times: 1 };
    const root = mkdtempSync(path.join(tmp, 'root-'));
    const installed = engines([program, model], root);
    await assert.rejects(installed.install([model.id]), DownloadInterrupted);
    // What came is kept, with the marker that says what for.
    assert.ok(existsSync(path.join(root, `.resume-${model.id}`)));
    const partial = tree(root).find((one) => one.includes('.download-'));
    assert.ok(partial);
    assert.ok(readFileSync(path.join(root, partial)).length >= 50_000);
    // Space counts only what is still to come.
    const { needed } = await installed.space([model.id]);
    assert.ok(needed < SPARE_BYTES + modelBytes.length);

    requests.length = 0;
    await installed.install([model.id]);
    assert.ok(installed.installed(model.id));
    const asked = requests.filter((one) => one.path === name);
    assert.equal(asked.length, 1);
    assert.match(asked[0].range ?? '', /^bytes=[1-9]\d*-$/);
    assert.ok(!existsSync(path.join(root, `.resume-${model.id}`)));
  });

  test('a host that ignores where to start sends it all again', async () => {
    const { program, model, release } = fakeEngine({ modelBytes: 100_000 });
    const name = `${release}/${model.files[0].name}`;
    served.get(name)!.dropAfter = { bytes: 30_000, times: 1 };
    const installed = engines([program, model]);
    await assert.rejects(installed.install([model.id]), DownloadInterrupted);
    served.get(name)!.noRanges = true;
    await installed.install([model.id]);
    assert.ok(await installed.verify(model.id));
  });

  test('the next launch carries on a download the app quit in', async () => {
    const { program, model, release } = fakeEngine({ modelBytes: 150_000 });
    const name = `${release}/${model.files[0].name}`;
    served.get(name)!.dropAfter = { bytes: 40_000, times: 1 };
    const root = mkdtempSync(path.join(tmp, 'root-'));
    await assert.rejects(
      engines([program, model], root).install([model.id]),
      DownloadInterrupted,
    );
    // A stale half-made build from before is swept too.
    mkdirSync(path.join(root, program.id, program.id, '.staging-old'), {
      recursive: true,
    });
    const next = engines([program, model], root);
    const changed = new Promise<void>((resolve) =>
      next.on('changed', () => {
        if (next.installed(model.id)) resolve();
      }),
    );
    await next.resumeInterrupted();
    await changed;
    assert.ok(await next.verify(model.id));
    assert.ok(
      !existsSync(path.join(root, program.id, program.id, '.staging-old')),
    );
  });

  test('a marker for another release is dropped with its download', async () => {
    const { program, model, release } = fakeEngine({ modelBytes: 90_000 });
    served.get(`${release}/${model.files[0].name}`)!.dropAfter = {
      bytes: 10_000,
      times: 1,
    };
    const root = mkdtempSync(path.join(tmp, 'root-'));
    await assert.rejects(
      engines([program, model], root).install([model.id]),
      DownloadInterrupted,
    );
    const newer = { ...model, release: 'elsewhere' };
    await engines([program, newer], root).resumeInterrupted();
    assert.deepEqual(
      tree(root).filter((name) => /\.(download|resume)-/.test(name)),
      [],
    );
  });

  test('disk space is checked before anything downloads', async () => {
    const { program, model } = fakeEngine();
    requests.length = 0;
    const installed = engines(
      [program, model],
      undefined,
      async () => SPARE_BYTES,
    );
    await assert.rejects(
      installed.install([program.id, model.id]),
      NotEnoughSpace,
    );
    assert.equal(requests.length, 0);
    assert.equal(installed.installed(program.id), null);
  });

  test('a cancel stops it and leaves nothing', async () => {
    const { program, model, release } = fakeEngine({ modelBytes: 300_000 });
    // The connection stalls after a little, so the cancel lands mid-way.
    served.get(`${release}/${model.files[0].name}`)!.stallAfter = 20_000;
    const root = mkdtempSync(path.join(tmp, 'root-'));
    const installed = engines([program, model], root);
    let stalled = false;
    const slow = new Promise<void>((resolve) =>
      installed.on('changed', () => {
        const state = installed.state(model.id);
        if (!stalled && state.state === 'downloading' && state.received > 0) {
          stalled = true;
          resolve();
        }
      }),
    );
    const job = installed.install([model.id]);
    await slow;
    installed.cancel(model.id);
    await assert.rejects(job, InstallCanceled);
    assert.deepEqual(
      tree(root).filter((name) => /\.(download|resume|staging)-/.test(name)),
      [],
    );
  });

  test('a second install of the same part waits its turn, refused', async () => {
    const { program } = fakeEngine();
    const installed = engines([program]);
    const first = installed.install([program.id]);
    await assert.rejects(installed.install([program.id]), /already/);
    await first;
    // Installed from this release now: nothing to do.
    requests.length = 0;
    await installed.install([program.id]);
    assert.equal(requests.length, 0);
  });

  test('a release that isn’t there yet is said so', async () => {
    const missing = part({
      id: 'missing',
      release: 'not-yet',
      files: [file('nothing.bin', Buffer.from('x'))],
      contents: ['nothing.bin'],
    });
    const root = mkdtempSync(path.join(tmp, 'root-'));
    const installed = engines([missing], root);
    await assert.rejects(installed.install(['missing']), /isn’t available yet/);
    assert.deepEqual(
      tree(root).filter((name) => /\.(download|resume)-/.test(name)),
      [],
    );
  });

  test('a host sending more than pinned is cut off', async () => {
    served.set('long/f.bin', { bytes: Buffer.alloc(5000, 1) });
    const long = part({
      id: 'long',
      release: 'long',
      files: [file('f.bin', Buffer.alloc(100, 1))],
      contents: ['f.bin'],
    });
    const root = mkdtempSync(path.join(tmp, 'root-'));
    await assert.rejects(engines([long], root).install(['long']), /longer/);
    assert.deepEqual(
      tree(root).filter((name) => name.includes('.download-')),
      [],
    );
  });

  test('a program whose check fails isn’t installed', async () => {
    const { program } = fakeEngine();
    const strict = {
      ...program,
      checks: [{ binary: 'fake-cli', args: [], expect: '^another ' }],
    };
    const root = mkdtempSync(path.join(tmp, 'root-'));
    const installed = engines([strict], root);
    await assert.rejects(installed.install([strict.id]), /isn’t the expected/);
    assert.equal(installed.installed(strict.id), null);
    assert.deepEqual(tree(root), []);
  });

  test('a newer release is offered, and installing it replaces the old', async () => {
    const { program, model } = fakeEngine();
    const root = mkdtempSync(path.join(tmp, 'root-'));
    await engines([program, model], root).install([program.id, model.id]);
    const old = engines([program, model], root).installed(program.id)!;
    const zip = makeProgramZip('2.0');
    served.set(`r-new/${program.files[0].name}`, { bytes: zip });
    const newer: PublishedPart = {
      ...program,
      release: 'r-new',
      files: [file(program.files[0].name, zip, { unpack: true })],
    };
    const installed = engines([newer, model], root);
    assert.ok(installed.updateAvailable(program.id));
    assert.ok(!installed.updateAvailable(model.id));
    await installed.install([program.id]);
    assert.equal(installed.installed(program.id)?.release, 'r-new');
    assert.ok(!existsSync(old.dir));
    assert.ok(installed.installed(model.id), 'its model stays');
    assert.ok(!installed.updateAvailable(program.id));
  });

  test('removing a program removes its models and their downloads', async () => {
    const { program, model, release } = fakeEngine({ modelBytes: 80_000 });
    const second = fakeEngine();
    const root = mkdtempSync(path.join(tmp, 'root-'));
    const catalog = [program, model, second.program, second.model];
    const installed = engines(catalog, root);
    await installed.install([program.id, second.program.id, second.model.id]);
    // The model's download stopped half way, kept to go on from.
    served.get(`${release}/${model.files[0].name}`)!.dropAfter = {
      bytes: 10_000,
      times: 1,
    };
    await assert.rejects(installed.install([model.id]), DownloadInterrupted);
    await installed.remove(program.id);
    assert.equal(installed.installed(program.id), null);
    assert.equal(installed.installed(model.id), null);
    assert.ok(!existsSync(path.join(root, program.id)));
    assert.ok(!existsSync(path.join(root, `.resume-${model.id}`)));
    // Another program's are untouched.
    assert.ok(installed.installed(second.model.id));
    await installed.remove(second.model.id);
    assert.equal(installed.installed(second.model.id), null);
    assert.ok(installed.installed(second.program.id));
  });

  test('removing a program while its model downloads stops it first', async () => {
    const { program, model, release } = fakeEngine({ modelBytes: 400_000 });
    const root = mkdtempSync(path.join(tmp, 'root-'));
    const installed = engines([program, model], root);
    await installed.install([program.id]);
    served.get(`${release}/${model.files[0].name}`)!.stallAfter = 20_000;
    const started = new Promise<void>((resolve) =>
      installed.on('changed', () => {
        const state = installed.state(model.id);
        if (state.state === 'downloading' && state.received > 0) resolve();
      }),
    );
    const job = installed.install([model.id]).catch((error) => error);
    await started;
    await installed.remove(program.id);
    assert.ok((await job) instanceof InstallCanceled);
    assert.ok(!existsSync(path.join(root, program.id)));
  });

  test('a pointer edited to point elsewhere counts as not installed', async () => {
    const { program } = fakeEngine();
    const root = mkdtempSync(path.join(tmp, 'root-'));
    const installed = engines([program], root);
    await installed.install([program.id]);
    const pointer = path.join(root, program.id, program.id, 'current.json');
    const saved = JSON.parse(readFileSync(pointer, 'utf8'));
    writeFileSync(pointer, JSON.stringify({ ...saved, dir: '../../..' }));
    assert.equal(installed.installed(program.id), null);
    writeFileSync(
      pointer,
      JSON.stringify({
        ...saved,
        files: { ...saved.files, '../../../x': 'a'.repeat(64) },
      }),
    );
    assert.equal(installed.installed(program.id), null);
    writeFileSync(pointer, JSON.stringify(saved));
    assert.ok(installed.installed(program.id));
  });

  test('a file changed after install isn’t used', async () => {
    const { program, model } = fakeEngine();
    const installed = engines([program, model]);
    await installed.install([program.id, model.id]);
    const file = await installed.file(model.id, 'model.bin');
    assert.ok(file);
    writeFileSync(file, 'changed');
    assert.equal(await installed.file(model.id, 'model.bin'), null);
    assert.ok(!(await installed.verify(model.id)));
    assert.equal(await installed.file(model.id, 'not-a-file'), null);
  });

  test('both hashes come from one read', async () => {
    const bytes = Buffer.from('hello\n');
    const where = path.join(tmp, 'hello.txt');
    writeFileSync(where, bytes);
    assert.deepEqual(await hashFile(where), {
      sha256: sha256(bytes),
      gitSha1: 'ce013625030ba8dba906f756967f9e9ca394464a',
      size: 6,
    });
  });
});
