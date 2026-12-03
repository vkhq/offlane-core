// SPDX-License-Identifier: GPL-3.0-or-later
// Downloading engines as the person sees it: what the sheet lists and
// says, how a download's progress is told, Settings › Engines' rows, and
// main's side against a local fake release (nothing real is downloaded):
// the sheet lists exactly what is fetched, Cancel changes nothing, a full
// disk turns Download off, and removing an engine a tool chose turns the
// tool back to macOS's.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
  type EngineFamily,
  type PartProgress,
  downloadLine,
  downloadName,
  downloadPercent,
  downloadProgress,
  engineFamilies,
  enoughSpace,
  familyState,
  familyUpdate,
  licencesOf,
  memoryNote,
  partsEngine,
  partsToFetch,
  secondEngine,
  secondEngineLabel,
  sheetTitle,
  spaceWords,
  spokenSize,
} from '../../shared/engineDownloads';
import {
  type DownloadPart,
  type EngineOffer,
  engineForRun,
  resolveEngine,
} from '../../shared/engines';
import type { MacState } from '../../shared/helper/reasons';
import { EngineDownloads, pageMessage } from '../../main/engines/downloads';
import { Engines } from '../../main/engines/index';
import { InstalledEngines } from '../../main/engines/installed';
import type { PublishedPart } from '../../main/toolkits/parts';

const MB = 1024 * 1024;

const downloadPart = (
  id: string,
  bytes: number,
  over: Partial<DownloadPart> = {},
): DownloadPart => ({
  id,
  name: id,
  role: 'model',
  version: '1',
  bytes,
  licence: { name: 'MIT', url: 'https://spdx.org/licenses/MIT.html' },
  madeBy: 'Tests',
  sha256: '0'.repeat(64),
  ...over,
});

const idle = { state: 'idle' } as const;

describe('the sheet', () => {
  test('lists only the parts not on this Mac, program first', () => {
    const parts: Record<string, DownloadPart> = {
      'whisper-cpp': downloadPart('whisper-cpp', 5 * MB, { role: 'program' }),
      'whisper-small': downloadPart('whisper-small', 465 * MB),
    };
    const engine = partsEngine('speech', 'whisper-small')!;
    assert.deepEqual(
      partsToFetch(
        engine,
        () => false,
        (id) => parts[id] ?? null,
      )?.map((part) => part.id),
      ['whisper-cpp', 'whisper-small'],
    );
    // whisper.cpp is there already, for another tool: not listed again.
    assert.deepEqual(
      partsToFetch(
        engine,
        (id) => id === 'whisper-cpp',
        (id) => parts[id] ?? null,
      )?.map((part) => part.id),
      ['whisper-small'],
    );
    // A part not offered for this Mac: the engine can't be downloaded.
    assert.equal(
      partsToFetch(
        engine,
        () => false,
        (id) => (id === 'whisper-cpp' ? null : parts[id]),
      ),
      null,
    );
  });

  test('knows only downloaded engines that come in parts', () => {
    assert.ok(partsEngine('speech', 'whisper-base'));
    assert.equal(partsEngine('speech', 'macos'), undefined);
    assert.equal(partsEngine('media', 'ffmpeg'), undefined);
    assert.equal(partsEngine('text', 'whisper-base'), undefined);
    assert.equal(partsEngine('speech', '../whisper-base'), undefined);
    assert.equal(partsEngine('nowhere', 'whisper-base'), undefined);
  });

  test('says what the engine is for, and the memory it needs', () => {
    assert.equal(
      sheetTitle({ name: 'Whisper Small', area: 'speech' }),
      'Download Whisper Small to transcribe on this Mac',
    );
    assert.equal(
      memoryNote('whisper-small'),
      'Needs about 1 GB of free memory when it runs.',
    );
    assert.match(memoryNote('qwen3.5-4b') ?? '', /4 GB/);
    assert.equal(memoryNote('whisper-base'), null);
  });

  test('Download’s accessible name has the total', () => {
    assert.equal(downloadName(470 * MB), 'Download, 470 megabytes');
    assert.equal(downloadName(2614 * MB), 'Download, 2.6 gigabytes');
    assert.equal(spokenSize(145 * MB), '145 megabytes');
  });

  test('not enough disk is said, with what is needed', () => {
    const space = { needed: 2 * 1024 * MB, free: 500 * MB };
    assert.equal(enoughSpace(space), false);
    assert.equal(
      spaceWords(space),
      'There isn’t enough space on this Mac: this needs 2.0 GB free, and there is 500 MB.',
    );
    assert.equal(enoughSpace({ needed: 10, free: 10 }), true);
  });

  test('each licence once, with the files under it', () => {
    const apache = {
      name: 'Apache-2.0',
      url: 'https://spdx.org/licenses/Apache-2.0.html',
    };
    assert.deepEqual(
      licencesOf([
        downloadPart('a', 1),
        downloadPart('b', 1, { licence: apache }),
        downloadPart('c', 1),
      ]),
      [
        {
          name: 'MIT',
          url: 'https://spdx.org/licenses/MIT.html',
          parts: ['a', 'c'],
        },
        { ...apache, parts: ['b'] },
      ],
    );
  });
});

describe('a download’s progress', () => {
  const progress = (
    bytes: number,
    over: Partial<PartProgress> = {},
  ): PartProgress => ({
    bytes,
    installed: false,
    busy: false,
    state: idle,
    ...over,
  });

  test('counts each part as it comes in, a part done whole', () => {
    const going = downloadProgress([
      progress(100, { installed: true }),
      progress(300, {
        busy: true,
        state: { state: 'downloading', received: 50, total: 300 },
      }),
    ]);
    assert.deepEqual(going, {
      state: 'downloading',
      received: 150,
      total: 400,
    });
    assert.equal(downloadPercent(going!), 37.5);
    assert.equal(downloadLine(going!), '1 MB of 1 MB');
  });

  test('says it is checking once every byte is in', () => {
    assert.deepEqual(
      downloadProgress([
        progress(100, { installed: true }),
        progress(300, { busy: true, state: { state: 'verifying' } }),
      ]),
      { state: 'checking' },
    );
  });

  test('is none once nothing is busy, unless one failed', () => {
    assert.equal(downloadProgress([progress(1, { installed: true })]), null);
    assert.deepEqual(
      downloadProgress([
        progress(1, { state: { state: 'error', message: 'It broke.' } }),
      ]),
      { state: 'error', message: 'It broke.' },
    );
  });

  test('a page is never told a path', () => {
    assert.equal(
      pageMessage("ENOENT: no such file, open '/Users/someone/Library/x'"),
      'The download couldn’t be finished. Try again.',
    );
    assert.equal(
      pageMessage('It didn’t match its checksum.'),
      'It didn’t match its checksum.',
    );
  });
});

describe('the reason card’s second engine', () => {
  const offer = (over: Partial<EngineOffer> & { id: string }): EngineOffer => ({
    kind: 'download',
    area: 'speech',
    name: over.id,
    ready: false,
    reason: null,
    download: null,
    onDisk: null,
    ...over,
  });
  const mac = offer({ id: 'macos', kind: 'macos', name: 'macOS' });
  const small = offer({
    id: 'whisper-small',
    name: 'Whisper Small',
    download: {
      parts: [downloadPart('whisper-small', 470 * MB)],
      bytes: 470 * MB,
    },
  });
  const base = offer({ id: 'whisper-base', name: 'Whisper Base' });

  test('offers the first download, with what it costs', () => {
    const second = secondEngine([mac, small, base]);
    assert.equal(second?.id, 'whisper-small');
    assert.deepEqual(secondEngineLabel(second!), {
      shown: 'Download Whisper Small · 470 MB',
      spoken: 'Download Whisper Small, 470 megabytes',
    });
  });

  test('offers one already downloaded first, to use', () => {
    const ready = { ...base, ready: true };
    assert.equal(secondEngine([mac, small, ready])?.id, 'whisper-base');
    assert.equal(secondEngineLabel(ready).shown, 'Use Whisper Base');
  });

  test('offers none where only a toolkit could do it', () => {
    const ffmpeg = offer({
      id: 'ffmpeg',
      area: 'media',
      download: { parts: [], bytes: 80 * MB },
    });
    assert.equal(secondEngine([{ ...mac, area: 'media' }, ffmpeg]), null);
  });
});

describe('Settings › Engines', () => {
  const catalog = [
    { id: 'whisper-cpp', program: null },
    { id: 'whisper-base', program: 'whisper-cpp' },
    { id: 'whisper-small', program: 'whisper-cpp' },
    { id: 'whisper-large-v3-turbo', program: 'whisper-cpp' },
    { id: 'tesseract', program: null },
    { id: 'tessdata-fast-eng', program: 'tesseract' },
    { id: 'tessdata-fast-fra', program: 'tesseract' },
  ];
  const names: Record<string, string> = {
    'whisper-cpp': 'whisper.cpp',
    'whisper-base': 'Whisper Base',
    'whisper-small': 'Whisper Small',
    'whisper-large-v3-turbo': 'Whisper Large v3 Turbo',
    tesseract: 'Tesseract',
    'tessdata-fast-eng': 'English',
    'tessdata-fast-fra': 'French',
  };
  const families = (
    installed: Record<string, { version: string; update?: boolean }>,
    offered = (_id: string) => true,
  ) =>
    engineFamilies({
      catalog,
      part: (id) =>
        names[id] && offered(id)
          ? downloadPart(id, 10 * MB, {
              name: names[id],
              role: catalog.find((one) => one.id === id)?.program
                ? 'model'
                : 'program',
              version: '2',
            })
          : null,
      installed: (id) =>
        installed[id]
          ? {
              version: installed[id].version,
              bytes: 10 * MB,
              update: !!installed[id].update,
            }
          : null,
      progress: () => ({
        bytes: 1,
        installed: false,
        busy: false,
        state: idle,
      }),
      tools: (area) =>
        area === 'speech'
          ? ['Transcribe', 'Burn In Subtitles']
          : ['Extract Text'],
    });
  const find = (list: EngineFamily[], id: string) =>
    list.find((family) => family.id === id)!;

  test('a row per program, saying what it holds', () => {
    const list = families({
      'whisper-cpp': { version: '2' },
      'whisper-small': { version: '2' },
      tesseract: { version: '2' },
      'tessdata-fast-eng': { version: '2' },
      'tessdata-fast-fra': { version: '2' },
    });
    const whisper = find(list, 'whisper-cpp');
    assert.equal(familyState(whisper), 'Small ✓ · Large v3 Turbo · Base');
    assert.deepEqual(whisper.tools, ['Transcribe', 'Burn In Subtitles']);
    assert.equal(whisper.bytes, 20 * MB);
    assert.deepEqual(
      whisper.engines.map((engine) => [engine.id, engine.ready]),
      [
        ['whisper-small', true],
        ['whisper-large-v3-turbo', false],
        ['whisper-base', false],
      ],
    );
    assert.equal(familyState(find(list, 'tesseract')), 'English ✓ · French ✓');
    assert.equal(
      familyState(find(families({}), 'tesseract')),
      'Not downloaded',
    );
  });

  test('a program this Mac can’t run says so', () => {
    const list = families({}, (id) => id !== 'whisper-cpp');
    assert.equal(
      familyState(find(list, 'whisper-cpp')),
      'Needs a Mac with Apple silicon',
    );
  });

  test('an update says what changes and its size', () => {
    const list = families({
      'whisper-cpp': { version: '1', update: true },
      'whisper-small': { version: '2' },
    });
    assert.deepEqual(familyUpdate(find(list, 'whisper-cpp')), {
      ids: ['whisper-cpp'],
      changes: 'whisper.cpp 1 → 2',
      bytes: 10 * MB,
    });
    assert.equal(familyUpdate(find(list, 'tesseract')), null);
  });
});

// Main's side, against a local release.

const sha256 = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');

/** A part of one plain file, served at `<release>/<id>.bin`. */
const servedPart = (
  id: string,
  bytes: Buffer,
  program: string | null,
): PublishedPart => ({
  id,
  name: id,
  role: program ? 'model' : 'program',
  program,
  version: '1',
  release: 'r1',
  licence: { name: 'MIT', url: 'https://spdx.org/licenses/MIT.html' },
  madeBy: 'Tests',
  targets: program ? ['any'] : ['mac-arm64'],
  files: [
    {
      name: `${id}.bin`,
      as: `${id}.bin`,
      size: bytes.length,
      hash: { sha256: sha256(bytes) },
    },
  ],
  contents: [`${id}.bin`],
});

/** A Mac whose macOS can do everything. */
const capableMac: MacState = {
  status: 'known',
  capabilities: {
    macos: '26.4',
    text: { available: true, languages: ['en-US'] },
    subject: { available: true },
    speech: { available: true, languages: ['en-US'], installed: ['en-US'] },
    translation: { available: true, languages: ['en', 'fr'] },
    model: { availability: 'available', contextSize: 4096 },
  },
};

describe('downloading engines', () => {
  const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'engine-sheet-')));
  const files: Record<string, Buffer> = {};
  /** Files sent with a stall after this many bytes. */
  const stalls = new Set<string>();
  const requests: string[] = [];
  let base = '';
  let server: http.Server;

  before(async () => {
    server = http.createServer((request, response) => {
      const name = decodeURIComponent(
        new URL(request.url ?? '/', 'http://x').pathname,
      ).slice(1);
      requests.push(name);
      const body = files[name];
      if (!body) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { 'Content-Length': body.length });
      if (stalls.has(name)) response.write(body.subarray(0, 1000));
      else response.end(body);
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

  let counter = 0;
  const partNames: Record<string, string> = {
    'whisper-cpp': 'whisper.cpp',
    'whisper-small': 'Whisper Small',
    'whisper-base': 'Whisper Base',
  };
  /** whisper.cpp and two of its models, as a fresh release, with the
   *  app's parts around them. */
  const setUp = (options: { free?: number; target?: string } = {}) => {
    const n = ++counter;
    const release = `r${n}`;
    const catalog = (
      [
        ['whisper-cpp', null, 3000],
        ['whisper-small', 'whisper-cpp', 20_000],
        ['whisper-base', 'whisper-cpp', 9000],
      ] as const
    ).map(([id, program, size]) => {
      const bytes = Buffer.alloc(size, n);
      const part = {
        ...servedPart(id, bytes, program),
        name: partNames[id],
        release,
      };
      files[`${release}/${id}.bin`] = bytes;
      return part;
    });
    const root = path.join(tmp, `root-${n}`);
    const installed = new InstalledEngines({
      root,
      target: options.target ?? 'mac-arm64',
      catalog,
      url: (from, name) => `${base}/${from}/${name}`,
      freeBytes: async () => options.free ?? 1e15,
    });
    const tools = [
      { id: 'transcribe', name: 'Transcribe', area: 'speech' as const },
    ];
    const engines = new Engines({
      tools,
      mac: () => capableMac,
      run: () => Promise.reject(new Error('No helper in tests.')),
      part: (id) => installed.part(id),
      installed: (id) => installed.installedBytes(id),
    });
    const downloads = new EngineDownloads({
      parts: installed,
      catalog,
      tools,
      offers: (id) => engines.offersFor(id),
    });
    return { release, root, installed, engines, downloads };
  };

  /** Until nothing of `ids` is being installed. */
  const settled = async (installed: InstalledEngines, ids: string[]) => {
    for (let tries = 0; tries < 400; tries++) {
      if (!ids.some((id) => installed.busy(id))) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail('The download never finished.');
  };

  test('the sheet lists exactly what is fetched, and nothing already there', async () => {
    const { release, installed, downloads } = setUp();
    await installed.install(['whisper-cpp']);
    const sheet = await downloads.sheet('speech', 'whisper-base');
    assert.deepEqual(
      sheet.parts.map((part) => part.id),
      ['whisper-base'],
    );
    assert.equal(sheet.bytes, 9000);
    assert.equal(sheet.host, 'github.com/vkhq/offlane-toolkits');
    assert.ok(enoughSpace(sheet.space));
    const before = requests.length;
    await downloads.start('speech', 'whisper-base');
    await settled(installed, ['whisper-base']);
    assert.deepEqual(requests.slice(before), [`${release}/whisper-base.bin`]);
    assert.ok(installed.installed('whisper-base'));
    // Once it is there, its sheet has nothing to fetch.
    assert.deepEqual(
      (await downloads.sheet('speech', 'whisper-base')).parts,
      [],
    );
  });

  test('the whole engine, program first, when nothing is there', async () => {
    const { release, installed, downloads } = setUp();
    const sheet = await downloads.sheet('speech', 'whisper-small');
    assert.deepEqual(
      sheet.parts.map((part) => [part.id, part.role]),
      [
        ['whisper-cpp', 'program'],
        ['whisper-small', 'model'],
      ],
    );
    assert.equal(downloadName(sheet.bytes), 'Download, 1 megabytes');
    const before = requests.length;
    await downloads.start('speech', 'whisper-small');
    await settled(installed, ['whisper-cpp', 'whisper-small']);
    assert.deepEqual(requests.slice(before), [
      `${release}/whisper-cpp.bin`,
      `${release}/whisper-small.bin`,
    ]);
  });

  test('Cancel changes nothing', async () => {
    const { root, installed, downloads } = setUp();
    const before = requests.length;
    // The sheet shown, then closed: nothing is asked for or kept.
    await downloads.sheet('speech', 'whisper-small');
    assert.equal(requests.length, before);
    assert.equal(installed.installed('whisper-cpp'), null);
    const left = existsSync(root) ? readdirSync(root) : [];
    assert.deepEqual(left, []);
  });

  test('stopping a download keeps nothing of it', async () => {
    const { release, root, installed, downloads } = setUp();
    stalls.add(`${release}/whisper-cpp.bin`);
    await downloads.start('speech', 'whisper-small');
    assert.equal(
      downloads.view().downloads['whisper-small']?.state,
      'downloading',
    );
    downloads.cancel('speech', 'whisper-small');
    await settled(installed, ['whisper-cpp', 'whisper-small']);
    assert.equal(installed.installed('whisper-cpp'), null);
    assert.equal(installed.installed('whisper-small'), null);
    assert.equal(downloads.view().downloads['whisper-small'], undefined);
    const left = readdirSync(root, { recursive: true })
      .map(String)
      .filter((name) => /\.(download|staging|resume)-/.test(name));
    assert.deepEqual(left, []);
  });

  test('not enough disk turns Download off, and nothing is fetched', async () => {
    const { installed, downloads } = setUp({ free: 1000 });
    const sheet = await downloads.sheet('speech', 'whisper-small');
    assert.equal(enoughSpace(sheet.space), false);
    const before = requests.length;
    await assert.rejects(
      downloads.start('speech', 'whisper-small'),
      /isn’t enough space on this Mac/,
    );
    assert.equal(requests.length, before);
    assert.equal(installed.busy('whisper-cpp'), false);
  });

  test('a second press starts nothing more', async () => {
    const { release, installed, downloads } = setUp();
    const before = requests.length;
    await Promise.all([
      downloads.start('speech', 'whisper-small'),
      downloads.start('speech', 'whisper-small'),
      downloads.start('speech', 'whisper-small'),
    ]);
    await settled(installed, ['whisper-cpp', 'whisper-small']);
    assert.deepEqual(requests.slice(before), [
      `${release}/whisper-cpp.bin`,
      `${release}/whisper-small.bin`,
    ]);
    assert.equal(downloads.view().downloads['whisper-small'], undefined);
  });

  test('two engines sharing a program fetch it once', async () => {
    const { release, installed, downloads } = setUp();
    const before = requests.length;
    await downloads.start('speech', 'whisper-small');
    await downloads.start('speech', 'whisper-base');
    await settled(installed, ['whisper-cpp', 'whisper-small', 'whisper-base']);
    assert.equal(
      requests
        .slice(before)
        .filter((name) => name === `${release}/whisper-cpp.bin`).length,
      1,
    );
    assert.ok(installed.installed('whisper-small'));
    assert.ok(installed.installed('whisper-base'));
    assert.equal(downloads.view().downloads['whisper-base'], undefined);
  });

  test('removing an engine a tool chose turns the tool back to macOS', async () => {
    const { installed, engines, downloads } = setUp();
    await downloads.start('speech', 'whisper-small');
    await settled(installed, ['whisper-cpp', 'whisper-small']);
    const chosen = resolveEngine(
      engines.offersFor('transcribe'),
      'whisper-small',
    );
    assert.equal(chosen?.id, 'whisper-small');
    assert.equal(chosen?.ready, true);
    await downloads.remove('whisper-cpp');
    assert.equal(installed.installed('whisper-small'), null);
    const offers = engines.offersFor('transcribe');
    assert.equal(resolveEngine(offers, 'whisper-small')?.id, 'macos');
    const run = engineForRun('speech', offers, 'whisper-small');
    assert.ok('offer' in run && run.offer.id === 'macos');
    // And it can be downloaded again.
    assert.ok(offers.find((one) => one.id === 'whisper-small')?.download);
  });

  test('Settings lists what is installed, and its size', async () => {
    const { installed, downloads } = setUp();
    await downloads.start('speech', 'whisper-base');
    await settled(installed, ['whisper-cpp', 'whisper-base']);
    const whisper = downloads
      .view()
      .families.find((family) => family.id === 'whisper-cpp')!;
    assert.deepEqual(
      whisper.parts.map((part) => part.id),
      ['whisper-cpp', 'whisper-base'],
    );
    assert.equal(whisper.bytes, 12_000);
    assert.equal(familyState(whisper), 'Small · Base ✓');
    assert.deepEqual(downloads.view().macos.blocked, []);
  });

  test('a page can only name engines and parts the app knows', async () => {
    const { downloads } = setUp();
    for (const [area, id] of [
      ['speech', 'macos'],
      ['media', 'ffmpeg'],
      ['text', 'whisper-small'],
      ['speech', '../whisper-small'],
      ['speech', { toString: () => 'whisper-small' }],
      [null, 'whisper-small'],
    ]) {
      await assert.rejects(
        downloads.sheet(area, id),
        /can’t be downloaded here/,
      );
      await assert.rejects(
        downloads.start(area, id),
        /can’t be downloaded here/,
      );
      assert.throws(
        () => downloads.cancel(area, id),
        /can’t be downloaded here/,
      );
    }
    for (const id of ['nothing', '../whisper-cpp', 'x'.repeat(200), 7, null]) {
      await assert.rejects(downloads.remove(id), /isn’t a part of an engine/);
    }
    await assert.rejects(
      downloads.update('whisper-small'),
      /isn’t an engine’s program/,
    );
  });

  test('an engine whose program isn’t built for this Mac isn’t offered', async () => {
    const { downloads } = setUp({ target: 'mac-x64' });
    await assert.rejects(
      downloads.sheet('speech', 'whisper-small'),
      /isn’t offered for this Mac/,
    );
    const whisper = downloads
      .view()
      .families.find((family) => family.id === 'whisper-cpp')!;
    assert.equal(familyState(whisper), 'Needs a Mac with Apple silicon');
  });
});
