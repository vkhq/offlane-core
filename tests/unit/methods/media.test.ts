// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../../main/api/method';
import { Registry } from '../../../main/api/registry';
import {
  addMediaMethods,
  checkMediaRef,
  type MediaMethodsDeps,
  mediaSources,
} from '../../../main/methods/media';
import type { RunOwner } from '../../../main/tools/queue';
import type { AudioFileInfo } from '../../../shared/audioTracks';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { type Scope, scopes } from '../../../shared/core/scopes';
import { maxWaveformPeaks } from '../../../shared/ipc';
import type { Job } from '../../../shared/types';

const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'media-methods-')));
after(() => rmSync(dir, { recursive: true, force: true }));

const appPrincipal: Principal = { kind: 'app' };
const context = (
  principal: Principal,
  page = 1,
  held: ReadonlySet<Scope> = scopesFor(principal),
): CallContext => ({
  principal,
  scopes: held,
  owner:
    principal.kind === 'app'
      ? localOwner(page)
      : ownerKey('c1', principal.kind),
  signal: new AbortController().signal,
  audit: () => {},
});

const app = context(appPrincipal);
/** The app's page 2, holding what the app holds but `jobs.all`: it sees
 *  only the runs it started itself. */
const ownOnly = context(
  appPrincipal,
  2,
  new Set([...scopesFor(appPrincipal)].filter((scope) => scope !== 'jobs.all')),
);
// Handed every scope by mistake: the registry must still refuse what a
// grant may never hold.
const grant = context(
  { kind: 'grant', grant: 'g1', name: 'An AI App' },
  1,
  new Set(scopes),
);
const launcher = context({ kind: 'launcher' }, 1, new Set(scopes));

const value = <T>(outcome: { result: unknown } | { error: unknown }): T => {
  assert.ok('result' in outcome, JSON.stringify(outcome));
  return outcome.result as T;
};

const errorOf = (outcome: object) => {
  assert.ok('error' in outcome, JSON.stringify(outcome));
  return outcome.error as { code: number; message: string };
};

const file = (name: string) => {
  const made = path.join(dir, name);
  writeFileSync(made, 'x');
  return made;
};

const info: AudioFileInfo = {
  tracks: [],
  size: 1,
  duration: 1,
} as unknown as AudioFileInfo;

/** Methods over a token, a run page 1 started and a finished download,
 *  reading through fakes that note what they were asked. */
function made(extra: Partial<MediaMethodsDeps> = {}) {
  const tokenFile = file(`token-${randomUUID()}.mp4`);
  const outputs = [
    file(`out-${randomUUID()}.mp4`),
    file(`two-${randomUUID()}.mp4`),
  ];
  const downloadFile = file(`dl-${randomUUID()}.mp4`);
  const runId = randomUUID();
  const downloadId = randomUUID();
  const run: RunOwner = { owner: localOwner(1), by: appPrincipal, held: true };
  const asked: string[] = [];
  let waveFails = 0;
  const registry = new Registry({ hidden: [dir] });
  addMediaMethods(registry, {
    fileOfToken: (token) => (token === 'tok' ? tokenFile : null),
    queue: {
      outputsOf: (id) => (id === runId ? outputs : []),
      ownerOf: (id) => (id === runId ? run : undefined),
    },
    download: (id) =>
      id === downloadId
        ? ({ id, status: 'completed', outputPath: downloadFile } as Job)
        : undefined,
    ffmpeg: () => '/fake/ffmpeg',
    ffprobe: () => '/fake/ffprobe',
    read: {
      frameAt: async (program, at, seconds, height) => {
        asked.push(`frame ${program} ${at} ${seconds} ${height}`);
        return 'data:image/jpeg;base64,AA==';
      },
      waveform: async (program, at, count, track) => {
        asked.push(`wave ${program} ${at} ${count} ${track}`);
        if (waveFails-- > 0) throw new Error('ffmpeg failed');
        return [0.5, 1];
      },
      audioFileInfo: async (program, at) => {
        asked.push(`info ${program} ${at}`);
        return info;
      },
    },
    ...extra,
  });
  return {
    registry,
    asked,
    tokenFile,
    outputs,
    downloadFile,
    runId,
    downloadId,
    failWaveforms: (times: number) => {
      waveFails = times;
    },
  };
}

describe('media as methods', () => {
  test('the app reads an editor’s file it names by a token', async () => {
    const { registry, asked, tokenFile } = made();
    const media = { source: 'file', token: 'tok' };
    assert.equal(
      value(
        await registry.call('media.frame', app, {
          media,
          seconds: 2,
          height: 90,
        }),
      ),
      'data:image/jpeg;base64,AA==',
    );
    assert.deepEqual(
      value(await registry.call('media.waveform', app, { media, count: 2 })),
      [0.5, 1],
    );
    assert.deepEqual(
      value(await registry.call('media.audioTracks', app, { media })),
      [],
    );
    assert.deepEqual(
      value(await registry.call('media.audioInfo', app, { media })),
      info,
    );
    assert.deepEqual(asked, [
      `frame /fake/ffmpeg ${tokenFile} 2 90`,
      `wave /fake/ffmpeg ${tokenFile} 2 0`,
      `info /fake/ffprobe ${tokenFile}`,
      `info /fake/ffprobe ${tokenFile}`,
    ]);
  });

  test('a waveform is read once, and again after it failed', async () => {
    const { registry, asked, failWaveforms } = made();
    const media = { source: 'file', token: 'tok' };
    failWaveforms(1);
    const failed = errorOf(
      await registry.call('media.waveform', app, { media, count: 4, track: 1 }),
    );
    assert.equal(failed.message, 'ffmpeg failed');
    for (let i = 0; i < 2; i++) {
      value(
        await registry.call('media.waveform', app, {
          media,
          count: 4,
          track: 1,
        }),
      );
    }
    assert.equal(asked.filter((line) => line.startsWith('wave')).length, 2);
  });

  test('outputs and downloads are found from our own records', async () => {
    const { registry, asked, outputs, downloadFile, runId, downloadId } =
      made();
    for (const [media, expected] of [
      [{ source: 'tool', jobId: runId, index: 1 }, outputs[1]],
      [{ source: 'download', jobId: downloadId, index: 0 }, downloadFile],
    ] as const) {
      value(await registry.call('media.audioInfo', app, { media }));
      assert.equal(asked.pop(), `info /fake/ffprobe ${expected}`);
    }
    const missing = errorOf(
      await registry.call('media.audioInfo', app, {
        media: { source: 'download', jobId: downloadId, index: 1 },
      }),
    );
    assert.equal(missing.code, errorCodes.failed);
  });

  test('another page’s run is no file to a caller without jobs.all', async () => {
    const { registry, asked, runId } = made();
    const media = { source: 'tool', jobId: runId, index: 0 };
    const refused = errorOf(
      await registry.call('media.frame', ownOnly, {
        media,
        seconds: 0,
        height: 90,
      }),
    );
    assert.equal(refused.message, 'That file is no longer available.');
    assert.deepEqual(asked, []);
    // The page that ran it, and the app that sees every run, may.
    value(
      await registry.call(
        'media.audioInfo',
        context(appPrincipal, 1, ownOnly.scopes),
        { media },
      ),
    );
    value(await registry.call('media.audioInfo', app, { media }));
  });

  test('an AI app or a launcher may not read any of them', async () => {
    const { registry, asked } = made();
    const media = { source: 'file', token: 'tok' };
    for (const caller of [grant, launcher]) {
      for (const [name, params] of [
        ['media.frame', { media, seconds: 0, height: 90 }],
        ['media.waveform', { media, count: 2 }],
        ['media.audioTracks', { media }],
        ['media.audioInfo', { media }],
      ] as const) {
        assert.equal(
          errorOf(await registry.call(name, caller, params)).code,
          errorCodes.forbidden,
          name,
        );
      }
    }
    assert.deepEqual(asked, []);
  });

  test('a path, a bad reference or a bad size is refused', async () => {
    const { registry, asked } = made();
    const media = { source: 'file', token: 'tok' };
    for (const [name, params] of [
      ['media.audioInfo', { media: { source: 'file', path: '/etc/passwd' } }],
      ['media.audioInfo', { media: '/etc/passwd' }],
      ['media.audioInfo', { media: { source: 'file', token: 'x'.repeat(65) } }],
      [
        'media.audioInfo',
        { media: { source: 'tool', jobId: '../x', index: 0 } },
      ],
      [
        'media.audioInfo',
        { media: { source: 'tool', jobId: randomUUID(), index: -1 } },
      ],
      ['media.frame', { media, seconds: Number.NaN, height: 90 }],
      ['media.frame', { media, seconds: 1, height: 15 }],
      ['media.frame', { media, seconds: 1, height: 721 }],
      ['media.frame', { media, seconds: '1', height: 90 }],
      ['media.waveform', { media, count: 0 }],
      ['media.waveform', { media, count: maxWaveformPeaks + 1 }],
      ['media.waveform', { media, count: 1.5 }],
      ['media.waveform', { media, count: 2, track: -1 }],
    ] as const) {
      assert.equal(
        errorOf(await registry.call(name, app, params)).code,
        errorCodes.badParams,
        JSON.stringify(params),
      );
    }
    const unknown = errorOf(
      await registry.call('media.audioInfo', app, {
        media: { source: 'file', token: 'nope' },
      }),
    );
    assert.equal(unknown.message, 'That file is no longer available.');
    assert.deepEqual(asked, []);
  });

  test('without FFmpeg, the person is told so', async () => {
    const { registry } = made({ ffmpeg: () => null, ffprobe: () => null });
    const media = { source: 'file', token: 'tok' };
    for (const [name, params] of [
      ['media.frame', { media, seconds: 0, height: 90 }],
      ['media.waveform', { media, count: 2 }],
      ['media.audioTracks', { media }],
    ] as const) {
      assert.equal(
        errorOf(await registry.call(name, app, params)).message,
        'FFmpeg isn’t installed yet.',
      );
    }
  });

  test('the player knows each file by an id of its own', () => {
    const runId = randomUUID();
    const output = file(`play-${randomUUID()}.mp4`);
    const find = mediaSources({
      fileOfToken: () => output,
      queue: { outputsOf: () => [output, output], ownerOf: () => undefined },
      download: () => undefined,
    });
    assert.equal(find({ source: 'file', token: 'abc' }).id, 'file-abc');
    assert.equal(find({ source: 'tool', jobId: runId, index: 0 }).id, runId);
    assert.equal(
      find({ source: 'tool', jobId: runId, index: 1 }).id,
      `${runId}-1`,
    );
    assert.throws(() => checkMediaRef({ source: 'link', token: 'abc' }));
  });
});
