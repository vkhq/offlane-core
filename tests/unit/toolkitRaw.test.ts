// SPDX-License-Identifier: GPL-3.0-or-later
// offlane-raw in the Media toolkit: added to every Media build offered on
// Apple silicon, wherever the build comes from; optional, so the toolkit
// installs and keeps working without it; and brought to an older install
// by an update that downloads only it. Installs run against a local fake
// release; nothing real is downloaded.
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

import { parseFeed } from '../../src/toolkits/feed';
import {
  RAW_PROGRAM,
  type ToolkitAddition,
  type ToolkitRelease,
  buildCatalog,
  rawAddition,
} from '../../src/toolkits/catalog';
import { mergeInto } from '../../src/toolkits/installer';
import { Toolkits } from '../../src/toolkits/service';
import { ToolkitMissingError, ToolkitStore } from '../../src/toolkits/store';

const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'toolkit-raw-')));
after(() => rmSync(tmp, { recursive: true, force: true }));

/** Where the program is in the Media toolkit's folder. */
const RAW_PATH = 'offlane-raw-2/bin/offlane-raw';

const releasesOf = (target: string, variant: string, overlays = []) =>
  buildCatalog(overlays)
    .find((definition) => definition.id === 'media')!
    .variants.find((one) => one.id === variant)?.targets[target] ?? [];

/** A release of the Media toolkit as a feed or the publish script gives it. */
const plain = (version: string): ToolkitRelease => ({
  version,
  host: 'example.test',
  archives: [
    { url: 'https://example.test/ffmpeg.zip', sha256: 'a'.repeat(64), size: 9 },
  ],
  binaries: { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
  checks: [],
});

describe('which Media builds bring offlane-raw', () => {
  test('every build offered on Apple silicon, and none elsewhere', () => {
    for (const release of releasesOf('mac-arm64', 'gpl')) {
      assert.equal(release.binaries[RAW_PROGRAM], RAW_PATH);
      assert.ok(release.archives.includes(rawAddition.archive));
      assert.ok(release.checks.some((one) => one.binary === RAW_PROGRAM));
    }
    assert.ok(releasesOf('mac-arm64', 'gpl').length > 0);
    for (const target of ['mac-x64', 'linux-x64', 'win-x64']) {
      for (const variant of ['gpl', 'lgpl']) {
        for (const release of releasesOf(target, variant)) {
          assert.equal(release.binaries[RAW_PROGRAM], undefined, target);
        }
      }
    }
  });

  test('the archive is optional, says what it gives, and is checked by its version', () => {
    const { archive, checks } = rawAddition;
    assert.equal(archive.optional, true);
    assert.deepEqual(archive.provides, [RAW_PROGRAM]);
    assert.equal(
      archive.url,
      'https://github.com/vkhq/offlane-toolkits/releases/download/raw-0.22.3-r1/raw-0.22.3-r1-mac-arm64.zip',
    );
    const pattern = new RegExp(checks[0].expect!, 'm');
    assert.ok(pattern.test('offlane-raw 2 (LibRaw 0.22.3)'));
    assert.ok(!pattern.test('offlane-raw 1 (LibRaw 0.22.3)'));
  });

  test('an LGPL build published for Apple silicon brings it too', () => {
    const [release] = releasesOf('mac-arm64', 'lgpl', [
      { media: { lgpl: { 'mac-arm64': plain('9.1') } } },
    ] as never);
    assert.equal(release.version, '9.1');
    assert.equal(release.binaries[RAW_PROGRAM], RAW_PATH);
  });

  test('a newer feed build that doesn’t list it still brings it; one that does keeps its own', () => {
    const feed = parseFeed({
      toolkits: {
        media: {
          gpl: {
            'mac-arm64': {
              version: '9.2',
              host: 'example.test',
              archives: [
                {
                  url: 'https://example.test/ffmpeg.zip',
                  sha256: 'b'.repeat(64),
                  size: 5,
                },
              ],
              binaries: { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
            },
          },
        },
      },
    });
    const [newest] = releasesOf('mac-arm64', 'gpl', [feed] as never);
    assert.equal(newest.version, '9.2');
    assert.equal(newest.binaries[RAW_PROGRAM], RAW_PATH);
    assert.ok(newest.archives.includes(rawAddition.archive));

    const own: ToolkitRelease = {
      ...plain('9.3'),
      binaries: { ...plain('9.3').binaries, [RAW_PROGRAM]: 'bin/offlane-raw' },
    };
    const [kept] = releasesOf('mac-arm64', 'gpl', [
      { media: { gpl: { 'mac-arm64': own } } },
    ] as never);
    assert.equal(kept.binaries[RAW_PROGRAM], 'bin/offlane-raw');
    assert.ok(!kept.archives.includes(rawAddition.archive));
  });
});

describe('the store', () => {
  /** A build folder with the files named, and a pointer to it. */
  function installedWith(files: string[], binaries: Record<string, string>) {
    const root = mkdtempSync(path.join(tmp, 'store-'));
    const dir = path.join(root, 'media', 'gpl-9.0-1');
    mkdirSync(dir, { recursive: true });
    for (const file of files) writeFileSync(path.join(dir, file), '#!/bin/sh');
    const store = new ToolkitStore(root);
    store.writePointer('media', {
      variant: 'gpl',
      version: '9.0',
      dir: 'gpl-9.0-1',
      binaries,
      size: null,
    });
    return store;
  }
  const all = { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe', 'offlane-raw': 'raw' };

  test('a build whose offlane-raw has gone is still installed, without it', () => {
    const store = installedWith(['ffmpeg', 'ffprobe'], all);
    const installed = store.installed('media');
    assert.deepEqual(installed?.binaries, {
      ffmpeg: 'ffmpeg',
      ffprobe: 'ffprobe',
    });
    assert.equal(store.findBinary('media', RAW_PROGRAM), null);
  });

  test('a build with offlane-raw but no FFmpeg is not installed', () => {
    assert.equal(installedWith(['raw'], all).installed('media'), null);
    assert.equal(
      installedWith(['raw'], { 'offlane-raw': 'raw' }).installed('media'),
      null,
    );
  });
});

describe('moving one archive’s files in with the rest', () => {
  test('folders are joined; a file already there stops it before anything moves', async () => {
    const from = path.join(tmp, 'merge-from');
    const to = path.join(tmp, 'merge-to');
    mkdirSync(path.join(from, 'licenses'), { recursive: true });
    mkdirSync(path.join(to, 'licenses'), { recursive: true });
    writeFileSync(path.join(from, 'offlane-raw'), 'raw');
    writeFileSync(path.join(from, 'licenses', 'LibRaw.txt'), 'lgpl');
    writeFileSync(path.join(to, 'licenses', 'FFmpeg-LICENSE.txt'), 'gpl');
    await mergeInto(from, to);
    assert.deepEqual(readdirSync(path.join(to, 'licenses')).sort(), [
      'FFmpeg-LICENSE.txt',
      'LibRaw.txt',
    ]);
    assert.ok(existsSync(path.join(to, 'offlane-raw')));

    mkdirSync(path.join(from, 'licenses'), { recursive: true });
    writeFileSync(path.join(from, 'new'), 'new');
    writeFileSync(path.join(from, 'licenses', 'LibRaw.txt'), 'other');
    await assert.rejects(mergeInto(from, to), /two files called LibRaw\.txt/);
    assert.equal(
      readFileSync(path.join(to, 'licenses', 'LibRaw.txt'), 'utf8'),
      'lgpl',
    );
    assert.ok(!existsSync(path.join(to, 'new')));
  });
});

const zipAvailable = spawnSync('zip', ['-v']).status === 0;

describe(
  'installing Media with offlane-raw',
  { skip: !zipAvailable && 'needs zip' },
  () => {
    const requests: string[] = [];
    let base = '';
    let server: http.Server;

    before(async () => {
      server = http.createServer((request, response) => {
        const name = new URL(request.url ?? '/', 'http://x').pathname.slice(1);
        requests.push(name);
        const file = path.join(tmp, 'served', name);
        if (!existsSync(file)) {
          response.writeHead(404).end();
          return;
        }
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

    /** A zip of `files` (name to script), served as `name`. */
    function served(name: string, files: Record<string, string>) {
      const dir = path.join(tmp, `src-${name}`);
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        writeFileSync(path.join(dir, file), text, { mode: 0o755 });
      }
      mkdirSync(path.join(tmp, 'served'), { recursive: true });
      const zip = path.join(tmp, 'served', name);
      rmSync(zip, { force: true });
      const made = spawnSync('zip', ['-qr', zip, '.'], { cwd: dir });
      assert.equal(made.status, 0);
      const bytes = readFileSync(zip);
      return {
        url: `${base}/${name}`,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        size: bytes.length,
      };
    }

    const ffmpegFiles = {
      ffmpeg: '#!/bin/sh\necho "configuration: --enable-gpl"\n',
      ffprobe: '#!/bin/sh\necho "ffprobe version 9.0"\n',
      'LICENSE.txt': 'GPL',
    };
    const rawFiles = {
      'bin/offlane-raw': '#!/bin/sh\necho "offlane-raw 2 (LibRaw 0.22.3)"\n',
      'licenses/LibRaw-LICENSE.txt': 'LGPL-2.1',
    };

    let n = 0;
    /**
     * A service over a fresh folder offering Media 9.0 for Apple silicon,
     * from a fake FFmpeg zip, with offlane-raw's zip as `raw` says: served
     * as made, gone (404), with the wrong hash, or a program that answers
     * otherwise.
     */
    function service(
      raw: 'good' | 'gone' | 'wrong-hash' | 'wrong-program' = 'good',
      target = 'mac-arm64',
    ) {
      n += 1;
      const ffmpeg = served(`ffmpeg-${n}.zip`, ffmpegFiles);
      const rawZip =
        raw === 'gone'
          ? { url: `${base}/missing-${n}.zip`, sha256: 'c'.repeat(64), size: 3 }
          : served(
              `raw-${n}.zip`,
              raw === 'wrong-program'
                ? {
                    ...rawFiles,
                    'bin/offlane-raw': '#!/bin/sh\necho "something else"\n',
                  }
                : rawFiles,
            );
      const addition: ToolkitAddition = {
        ...rawAddition,
        archive: {
          ...rawAddition.archive,
          ...rawZip,
          ...(raw === 'wrong-hash' && { sha256: 'd'.repeat(64) }),
        },
      };
      const release: ToolkitRelease = {
        version: '9.0',
        host: 'localhost',
        archives: [
          {
            ...ffmpeg,
            pick: [
              { name: 'ffmpeg' },
              { name: 'ffprobe' },
              { name: 'LICENSE.txt', as: 'licenses/FFmpeg-LICENSE.txt' },
            ],
          },
        ],
        binaries: { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
        checks: [
          { binary: 'ffmpeg', args: ['-buildconf'], expect: '--enable-gpl' },
        ],
      };
      const root = path.join(tmp, `root-${n}`);
      const make = (store = new ToolkitStore(root)) =>
        new Toolkits({
          store,
          target,
          overlays: [{ media: { gpl: { [target]: release } } }],
          additions: [addition],
        });
      return { toolkits: make(), make, root, ffmpeg, rawZip, addition };
    }

    const media = (toolkits: Toolkits) =>
      toolkits.list().find((one) => one.id === 'media')!;

    test('the offer says how big offlane-raw is, within the whole', () => {
      const { toolkits, ffmpeg, rawZip } = service();
      const offer = media(toolkits).offers.find((one) => one.id === 'gpl')!;
      assert.equal(offer.size, ffmpeg.size + rawZip.size);
      assert.deepEqual(offer.extras, [{ name: 'LibRaw', size: rawZip.size }]);
      assert.deepEqual(media(toolkits).contents, [
        'FFmpeg',
        'FFprobe',
        'LibRaw',
      ]);
      // On an Intel Mac, neither.
      const intel = service('good', 'mac-x64').toolkits;
      assert.equal(media(intel).offers[0].extras, undefined);
      assert.deepEqual(media(intel).contents, ['FFmpeg', 'FFprobe']);
    });

    test('a fresh install brings it, in a folder of its own with its licences', async () => {
      const { toolkits } = service();
      await toolkits.install('media', 'gpl');
      const installed = toolkits.store.installed('media')!;
      assert.equal(installed.binaries[RAW_PROGRAM], RAW_PATH);
      assert.ok(toolkits.program('media', RAW_PROGRAM).endsWith(RAW_PROGRAM));
      const licences = (dir: string) =>
        readdirSync(path.join(installed.dir, dir, 'licenses'));
      assert.deepEqual(licences('.'), ['FFmpeg-LICENSE.txt']);
      assert.deepEqual(licences('offlane-raw-2'), ['LibRaw-LICENSE.txt']);
      const status = media(toolkits);
      assert.equal(status.updateAvailable, false);
      assert.deepEqual(status.install, { state: 'idle' });
    });

    for (const [raw, why] of [
      ['gone', 'couldn’t be downloaded'],
      ['wrong-hash', 'didn’t match its checksum when downloaded'],
      ['wrong-program', 'doesn’t run on this Mac'],
    ] as const) {
      test(`offlane-raw that ${why} is left out, said plainly; FFmpeg is installed`, async () => {
        const { toolkits, root } = service(raw);
        await toolkits.install('media', 'gpl');
        const installed = toolkits.store.installed('media')!;
        assert.deepEqual(Object.keys(installed.binaries).sort(), [
          'ffmpeg',
          'ffprobe',
        ]);
        assert.ok(!existsSync(path.join(installed.dir, RAW_PROGRAM)));
        const status = media(toolkits);
        assert.deepEqual(status.install, {
          state: 'error',
          message: `Installed without the camera RAW reader, which ${why}. Everything else works as before.`,
        });
        // Video and audio need nothing more.
        assert.ok(toolkits.isInstalled('media'));
        // Offered again, as an update of only it.
        assert.equal(status.updateAvailable, true);
        assert.throws(
          () => toolkits.program('media', RAW_PROGRAM),
          (error: unknown) =>
            error instanceof ToolkitMissingError &&
            error.update &&
            error.message.startsWith('Update the Media toolkit'),
        );
        // No staging left behind.
        assert.deepEqual(
          readdirSync(path.join(root, 'media')).filter((one) =>
            one.startsWith('.staging-'),
          ),
          [],
        );
      });
    }

    test('an older install without it keeps working, and its update downloads only offlane-raw', async () => {
      const { make, root, rawZip, ffmpeg } = service();
      // Installed before offlane-raw came with the toolkit.
      const before = make();
      before.store.writePointer('media', {
        variant: 'gpl',
        version: '9.0',
        dir: 'gpl-9.0-1',
        binaries: { ffmpeg: 'ffmpeg', ffprobe: 'ffprobe' },
        size: null,
      });
      const old = path.join(root, 'media', 'gpl-9.0-1');
      mkdirSync(path.join(old, 'licenses'), { recursive: true });
      for (const [file, text] of Object.entries(ffmpegFiles)) {
        if (file !== 'LICENSE.txt')
          writeFileSync(path.join(old, file), text, { mode: 0o755 });
      }
      writeFileSync(path.join(old, 'licenses', 'FFmpeg-LICENSE.txt'), 'GPL');

      const toolkits = make();
      assert.ok(toolkits.isInstalled('media'));
      const status = media(toolkits);
      assert.equal(status.updateAvailable, true);
      assert.deepEqual(status.update, { size: rawZip.size, adds: ['LibRaw'] });
      assert.throws(
        () => toolkits.program('media', RAW_PROGRAM),
        (error: unknown) =>
          error instanceof ToolkitMissingError && error.update === true,
      );

      requests.length = 0;
      await toolkits.install('media');
      assert.deepEqual(requests, [path.basename(rawZip.url)]);
      assert.ok(!requests.includes(path.basename(ffmpeg.url)));
      const installed = toolkits.store.installed('media')!;
      assert.notEqual(installed.dir, old);
      assert.deepEqual(Object.keys(installed.binaries).sort(), [
        'ffmpeg',
        'ffprobe',
        RAW_PROGRAM,
      ]);
      assert.equal(
        readFileSync(path.join(installed.dir, 'ffmpeg'), 'utf8'),
        ffmpegFiles.ffmpeg,
      );
      for (const [dir, file] of [
        ['.', 'FFmpeg-LICENSE.txt'],
        ['offlane-raw-2', 'LibRaw-LICENSE.txt'],
      ]) {
        assert.ok(existsSync(path.join(installed.dir, dir, 'licenses', file)));
      }
      // The old build goes, as no job is using it.
      assert.ok(!existsSync(old));
      assert.equal(media(toolkits).updateAvailable, false);
      assert.deepEqual(media(toolkits).install, { state: 'idle' });
    });

    test('an older offlane-raw keeps working, and its update downloads only the new one', async () => {
      const { make, root, rawZip } = service();
      const old = path.join(root, 'media', 'gpl-9.0-1');
      const oldRaw = 'offlane-raw/bin/offlane-raw';
      for (const [file, text] of [
        ['ffmpeg', ffmpegFiles.ffmpeg],
        ['ffprobe', ffmpegFiles.ffprobe],
        [oldRaw, '#!/bin/sh\necho "offlane-raw 1 (LibRaw 0.22.3)"\n'],
      ]) {
        mkdirSync(path.dirname(path.join(old, file)), { recursive: true });
        writeFileSync(path.join(old, file), text, { mode: 0o755 });
      }
      const toolkits = make();
      toolkits.store.writePointer('media', {
        variant: 'gpl',
        version: '9.0',
        dir: 'gpl-9.0-1',
        binaries: {
          ffmpeg: 'ffmpeg',
          ffprobe: 'ffprobe',
          [RAW_PROGRAM]: oldRaw,
        },
        size: null,
      });
      assert.equal(
        toolkits.program('media', RAW_PROGRAM),
        path.join(old, oldRaw),
      );
      // Nothing new is in it: the program it has is a newer build.
      assert.deepEqual(media(toolkits).update, { size: rawZip.size, adds: [] });

      requests.length = 0;
      await toolkits.install('media');
      assert.deepEqual(requests, [path.basename(rawZip.url)]);
      const installed = toolkits.store.installed('media')!;
      assert.deepEqual(installed.binaries, {
        ffmpeg: 'ffmpeg',
        ffprobe: 'ffprobe',
        [RAW_PROGRAM]: RAW_PATH,
      });
      assert.ok(existsSync(path.join(installed.dir, RAW_PATH)));
      assert.ok(!existsSync(path.join(installed.dir, 'offlane-raw')));
      assert.equal(media(toolkits).updateAvailable, false);
    });

    test('an update that can’t get offlane-raw changes nothing, and says so', async () => {
      const { toolkits } = service('gone');
      await toolkits.install('media', 'gpl');
      const before = toolkits.store.installed('media')!;
      await assert.rejects(
        toolkits.install('media'),
        /^Error: Nothing changed: the camera RAW reader couldn’t be downloaded\.$/,
      );
      const after = toolkits.store.installed('media')!;
      assert.equal(after.dir, before.dir);
      assert.ok(existsSync(path.join(after.dir, 'ffmpeg')));
      assert.equal(media(toolkits).install.state, 'error');
    });

    test('Camera’s Preview with no Media toolkit asks for it to be installed; on an Intel Mac, says it can’t', async () => {
      const { toolkits } = service();
      assert.throws(
        () => toolkits.program('media', RAW_PROGRAM),
        (error: unknown) =>
          error instanceof ToolkitMissingError &&
          !error.update &&
          error.message.startsWith('Install the Media toolkit'),
      );
      const intel = service('good', 'mac-x64').toolkits;
      await intel.install('media', 'gpl');
      assert.throws(
        () => intel.program('media', RAW_PROGRAM),
        /Camera’s Preview needs a Mac with Apple silicon\./,
      );
      assert.equal(media(intel).updateAvailable, false);
    });
  },
);
