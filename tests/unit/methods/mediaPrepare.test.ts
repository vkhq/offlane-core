// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import {
  addPlayMethods,
  checkPlayRef,
  checkPrepare,
  MediaPrepares,
  type PreparedMedia,
} from '../../../src/methods/media';
import { Player, type TrackHints } from '../../../src/player';
import type { RunOwner } from '../../../src/tools/queue';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { type Scope, scopes } from '../../../shared/core/scopes';
import type {
  Job,
  PlaybackProgress,
  PlaybackSource,
} from '../../../shared/types';

const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'media-prepare-')));
after(() => rmSync(dir, { recursive: true, force: true }));

const appPrincipal: Principal = { kind: 'app' };

/** A caller: the app's page `page` on `connection`, or another principal,
 *  with a signal its test may abort. */
function caller(
  principal: Principal = appPrincipal,
  {
    connection = 'c1',
    page = '1',
    held,
  }: {
    connection?: string;
    page?: string;
    held?: ReadonlySet<Scope>;
  } = {},
) {
  const abort = new AbortController();
  const ctx: CallContext = {
    principal,
    scopes: held ?? scopesFor(principal),
    owner: ownerKey(connection, page),
    signal: abort.signal,
    audit: () => {},
  };
  return { ctx, abort };
}

const result = <T>(outcome: { result: unknown } | { error: unknown }): T => {
  assert.ok('result' in outcome, JSON.stringify(outcome));
  return outcome.result as T;
};

const refusal = (outcome: object) => {
  assert.ok('error' in outcome, JSON.stringify(outcome));
  return outcome.error as { code: number; message: string };
};

let made = 0;
/** A fresh folder of its own under the test's. */
const fresh = (name: string) => {
  const folder = path.join(dir, `${name}-${made++}`);
  mkdirSync(folder, { recursive: true });
  return folder;
};

/**
 * A fake ffprobe that says the file is an MKV of H.264 and AAC, which
 * Chromium can play but not open, so the player rewraps it; and a fake
 * ffmpeg that notes each run, then waits for its gate file before writing
 * its output, so a test can hold it mid-way. It gives up after half a
 * minute, so a test that fails first is reported rather than hanging.
 */
function fakeTools(folder: string) {
  const ffprobe = path.join(folder, 'ffprobe');
  const ffmpeg = path.join(folder, 'ffmpeg');
  const gate = path.join(folder, 'gate');
  const log = path.join(folder, 'ffmpeg.log');
  writeFileSync(
    ffprobe,
    `#!/bin/sh
cat <<'EOF'
{"streams":[{"codec_type":"video","codec_name":"h264","width":640,"height":360},{"codec_type":"audio","codec_name":"aac"}],"format":{"format_name":"matroska,webm","duration":"2"}}
EOF
`,
  );
  writeFileSync(
    ffmpeg,
    `#!/bin/sh
echo run >> '${log}'
for last; do :; done
n=0
while [ ! -f '${gate}' ]; do
  n=$((n + 1)); [ "$n" -gt 1500 ] && exit 1
  sleep 0.02
done
printf 'made' > "$last"
`,
  );
  chmodSync(ffprobe, 0o755);
  chmodSync(ffmpeg, 0o755);
  return {
    tools: { ffmpeg, ffprobe },
    open: () => writeFileSync(gate, ''),
    runs: () =>
      existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0,
  };
}

/** Waits until `check` holds, or fails after two seconds. */
async function until(check: () => boolean, what: string) {
  const end = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > end) assert.fail(`Never happened: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/**
 * Counts the rewraps the player starts, from the progress it reports the
 * moment before it starts ffmpeg, so a test waits for the start itself and
 * never for a clock. Only that first report has no percent, so each rewrap
 * is counted once, and callers sharing one rewrap count it once between them.
 */
function rewraps() {
  let count = 0;
  const waiting: { n: number; resolve: () => void }[] = [];
  return {
    onProgress: (progress: PlaybackProgress) => {
      if (progress.percent !== null) return;
      count++;
      for (const waiter of waiting.filter(({ n }) => n <= count)) {
        waiting.splice(waiting.indexOf(waiter), 1);
        waiter.resolve();
      }
    },
    /** Resolves once `n` rewraps in all have started. A rewrap that never
     *  starts leaves nothing to wait on once the fake ffmpeg gives up, and
     *  the test runner then fails the test rather than hanging. */
    started: (n: number) =>
      new Promise<void>((resolve) => {
        if (count >= n) resolve();
        else waiting.push({ n, resolve });
      }),
  };
}

/** The playing methods over a real player and fake tools: a token, a run
 *  page 1 of c1 started and made from a file, and a finished download. */
function world() {
  const folder = fresh('world');
  const fake = fakeTools(folder);
  const cacheDir = path.join(folder, 'playback');
  const counted = rewraps();
  const player = new Player({
    getFfmpeg: () => fake.tools,
    cacheDir,
    onProgress: counted.onProgress,
  });
  const prepares = new MediaPrepares(player);
  const input = path.join(folder, 'film.mkv');
  writeFileSync(input, 'mkv');
  const runId = randomUUID();
  const downloadId = randomUUID();
  const run: RunOwner = {
    owner: ownerKey('c1', '1'),
    by: appPrincipal,
    held: true,
  };
  const registry = new Registry({ hidden: [dir] });
  addPlayMethods(registry, {
    fileOfToken: (token) => (token === 'tok' ? input : null),
    queue: {
      outputsOf: (id) => (id === runId ? [input] : []),
      ownerOf: (id) => (id === runId ? run : undefined),
      sourceOf: (id) => (id === runId ? input : undefined),
    },
    download: (id) =>
      id === downloadId
        ? ({ id, status: 'completed', outputPath: input } as Job)
        : undefined,
    pageOpen: () => true,
    prepares,
  });
  const call = (ctx: CallContext, method: string, params: unknown) =>
    registry.call(method, ctx, params);
  return {
    ...fake,
    call,
    prepares,
    started: counted.started,
    cacheDir,
    input,
    runId,
    downloadId,
    /** Files in the cache, a rewrap's part included. */
    cached: () => (existsSync(cacheDir) ? readdirSync(cacheDir) : []),
  };
}

const byToken = { media: { source: 'file', token: 'tok' } };

describe('media.prepare', () => {
  test('answers the playable file in the cache, and what to play it by', async () => {
    const w = world();
    w.open();
    const { ctx } = caller();
    const prepared = result<PreparedMedia>(
      await w.call(ctx, 'media.prepare', byToken),
    );
    assert.equal(prepared.id, 'file-tok');
    assert.equal(prepared.prepared, 'remux');
    assert.equal(path.dirname(prepared.path), w.cacheDir);
    assert.match(path.basename(prepared.path), /^file-tok-\d+\.mp4$/);
    assert.equal(readFileSync(prepared.path, 'utf8'), 'made');
    assert.match(prepared.url, /^media:\/\/job\/file-tok\?v=/);
    assert.equal(prepared.aspect, 640 / 360);
    assert.equal(w.runs(), 1);
    // Asked again, it is already made.
    const again = result<PreparedMedia>(
      await w.call(ctx, 'media.prepare', byToken),
    );
    assert.equal(again.path, prepared.path);
    assert.equal(w.runs(), 1);
  });

  test('a file the player can play as it is answers its own path', async () => {
    const folder = fresh('direct');
    const file = path.join(folder, 'song.mp3');
    writeFileSync(file, 'mp3');
    // No ffprobe: the file is played as it is.
    const player = new Player({
      getFfmpeg: () => null,
      cacheDir: path.join(folder, 'playback'),
      onProgress: () => {},
    });
    const registry = new Registry({ hidden: [dir] });
    addPlayMethods(registry, {
      fileOfToken: () => file,
      queue: {
        outputsOf: () => [],
        ownerOf: () => undefined,
        sourceOf: () => undefined,
      },
      download: () => undefined,
      pageOpen: () => true,
      prepares: new MediaPrepares(player),
    });
    const prepared = result<PreparedMedia>(
      await registry.call('media.prepare', caller().ctx, byToken),
    );
    assert.equal(prepared.path, file);
    assert.equal(prepared.prepared, 'direct');
  });

  test('two callers preparing the same file share one rewrap', async () => {
    const w = world();
    const one = caller(appPrincipal, { connection: 'c1' });
    const two = caller(appPrincipal, { connection: 'c2' });
    const first = w.call(one.ctx, 'media.prepare', byToken);
    const second = w.call(two.ctx, 'media.prepare', byToken);
    await w.started(1);
    w.open();
    const [a, b] = [
      result<PreparedMedia>(await first),
      result<PreparedMedia>(await second),
    ];
    assert.equal(a.path, b.path);
    assert.equal(w.runs(), 1);
  });

  test('media.cancel stops the rewrap, and leaves nothing half made', async () => {
    const w = world();
    const { ctx } = caller();
    const asked = w.call(ctx, 'media.prepare', byToken);
    await w.started(1);
    result(await w.call(ctx, 'media.cancel', byToken));
    assert.equal(refusal(await asked).message, 'Canceled');
    await until(() => w.cached().length === 0, 'the part was deleted');
    // Its gate opening now makes nothing: the run was stopped.
    w.open();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(w.cached(), []);
  });

  test('one caller cancelling never stops another’s', async () => {
    const w = world();
    const one = caller(appPrincipal, { connection: 'c1' });
    const two = caller(appPrincipal, { connection: 'c2' });
    const first = w.call(one.ctx, 'media.prepare', byToken);
    const second = w.call(two.ctx, 'media.prepare', byToken);
    await w.started(1);
    result(await w.call(one.ctx, 'media.cancel', byToken));
    assert.equal(refusal(await first).message, 'Canceled');
    w.open();
    const prepared = result<PreparedMedia>(await second);
    assert.equal(readFileSync(prepared.path, 'utf8'), 'made');
    assert.equal(w.runs(), 1);
  });

  test('cancelling what another caller waits for does nothing to it', async () => {
    const w = world();
    const one = caller(appPrincipal, { connection: 'c1' });
    const two = caller(appPrincipal, { connection: 'c2' });
    const first = w.call(one.ctx, 'media.prepare', byToken);
    await w.started(1);
    // c2 never asked for it: its cancel touches nothing.
    result(await w.call(two.ctx, 'media.cancel', byToken));
    w.open();
    result<PreparedMedia>(await first);
  });

  test('a closed connection’s prepares stop; another connection’s carry on', async () => {
    const w = world();
    const one = caller(appPrincipal, { connection: 'c1' });
    const two = caller(appPrincipal, { connection: 'c2' });
    const first = w.call(one.ctx, 'media.prepare', byToken);
    await w.started(1);
    w.prepares.forgetConnection('c1');
    assert.equal(refusal(await first).message, 'Canceled');
    await until(() => w.cached().length === 0, 'the part was deleted');

    const second = w.call(two.ctx, 'media.prepare', byToken);
    await w.started(2);
    w.prepares.forgetConnection('c1');
    w.open();
    result<PreparedMedia>(await second);
  });

  test('a call cancelled on the wire, or a page gone, stops its prepare', async () => {
    const w = world();
    const one = caller();
    const asked = w.call(one.ctx, 'media.prepare', byToken);
    await w.started(1);
    one.abort.abort();
    assert.equal(refusal(await asked).message, 'Canceled');

    const page = caller(appPrincipal, { connection: 'c1', page: '7' });
    const other = caller(appPrincipal, { connection: 'c1', page: '8' });
    const gone = w.call(page.ctx, 'media.prepare', byToken);
    const stays = w.call(other.ctx, 'media.prepare', byToken);
    await w.started(2);
    w.prepares.forgetOwner(page.ctx.owner);
    assert.equal(refusal(await gone).message, 'Canceled');
    w.open();
    result<PreparedMedia>(await stays);
  });

  test('stopping the core stops every rewrap', async () => {
    const w = world();
    const one = caller(appPrincipal, { connection: 'c1' });
    const two = caller(appPrincipal, { connection: 'c2' });
    const first = w.call(one.ctx, 'media.prepare', byToken);
    const second = w.call(two.ctx, 'media.prepare', byToken);
    await w.started(1);
    w.prepares.stopAll();
    assert.equal(refusal(await first).message, 'Canceled');
    assert.equal(refusal(await second).message, 'Canceled');
    await until(() => w.cached().length === 0, 'the part was deleted');
  });

  test('an AI app is refused, even handed every scope', async () => {
    const w = world();
    w.open();
    const grant = caller(
      { kind: 'grant', grant: 'g1', name: 'An AI App' },
      { held: new Set(scopes) },
    );
    const launcher = caller({ kind: 'launcher' }, { held: new Set(scopes) });
    for (const { ctx } of [grant, launcher]) {
      for (const method of ['media.prepare', 'media.cancel']) {
        assert.equal(
          refusal(await w.call(ctx, method, byToken)).code,
          errorCodes.forbidden,
        );
      }
    }
    assert.equal(w.runs(), 0);
  });

  test('odd params are refused before anything is looked up', async () => {
    const w = world();
    const { ctx } = caller();
    for (const params of [
      {},
      { media: { source: 'path', path: '/etc/passwd' } },
      { media: { source: 'original', jobId: 'nope' } },
      { ...byToken, track: -1 },
      { ...byToken, track: 0.5 },
      { ...byToken, track: 256 },
      { ...byToken, alone: 'yes' },
    ]) {
      assert.equal(
        refusal(await w.call(ctx, 'media.prepare', params)).code,
        errorCodes.badParams,
        JSON.stringify(params),
      );
    }
    assert.equal(w.runs(), 0);
  });

  test('a file that is gone, or a run another page made, is refused', async () => {
    const w = world();
    w.open();
    const { ctx } = caller();
    const unknown = { media: { source: 'file', token: 'other' } };
    assert.equal(
      refusal(await w.call(ctx, 'media.prepare', unknown)).message,
      'That file is no longer available.',
    );
    // Page 2 of c1 holds only its own runs: page 1's isn't its to play.
    const ownOnly = caller(appPrincipal, {
      page: '2',
      held: new Set(
        [...scopesFor(appPrincipal)].filter((scope) => scope !== 'jobs.all'),
      ),
    });
    for (const media of [
      { source: 'tool', jobId: w.runId, index: 0 },
      { source: 'original', jobId: w.runId },
    ]) {
      assert.equal(
        refusal(await w.call(ownOnly.ctx, 'media.prepare', { media })).message,
        'That file is no longer available.',
      );
    }
    // Page 1, which ran it, plays both.
    for (const [media, id] of [
      [{ source: 'tool', jobId: w.runId, index: 0 }, w.runId],
      [{ source: 'original', jobId: w.runId }, `source-${w.runId}`],
      [{ source: 'download', jobId: w.downloadId, index: 0 }, w.downloadId],
    ] as const) {
      assert.equal(
        result<PreparedMedia>(await w.call(ctx, 'media.prepare', { media })).id,
        id,
      );
    }
    assert.equal(w.cached().length > 0, true);
    // A file that went is no longer offered, and cancelling it is no error.
    rmSync(w.input);
    assert.equal(
      refusal(await w.call(ctx, 'media.prepare', byToken)).message,
      'That file is no longer available.',
    );
    result(await w.call(ctx, 'media.cancel', byToken));
  });
});

/** A player that notes what it was asked and answers when told. */
function fakePlayer() {
  const asked: {
    id: string;
    file: string;
    track: number;
    hints: TrackHints;
    audioOnly: boolean;
  }[] = [];
  const cancelled: string[] = [];
  const files = new WeakMap<PlaybackSource, string>();
  const waiting = new Map<
    string,
    { resolve: (source: PlaybackSource) => void; reject: (e: Error) => void }
  >();
  const player = {
    prepare(
      id: string,
      file: string,
      track = 0,
      hints: TrackHints = {},
      audioOnly = false,
    ) {
      asked.push({ id, file, track, hints, audioOnly });
      return new Promise<PlaybackSource>((resolve, reject) =>
        waiting.set(id, { resolve, reject }),
      );
    },
    cancel(id: string) {
      cancelled.push(id);
      waiting.get(id)?.reject(new Error('Canceled'));
    },
    fileOf: (source: PlaybackSource) => files.get(source),
  };
  /** Answers `id`, as playing `file`; null for an answer the player has
   *  no file for. */
  const answer = (id: string, file: string | null) => {
    const source = {
      url: `media://job/${id}`,
      prepared: 'direct',
      aspect: null,
      size: null,
      audioTracks: [],
      audioTrack: 0,
      subtitles: [],
    } satisfies PlaybackSource;
    if (file !== null) files.set(source, file);
    waiting.get(id)?.resolve(source);
  };
  return { player, asked, cancelled, answer };
}

describe('what a prepare asks of the player', () => {
  function fakeWorld() {
    const fake = fakePlayer();
    const prepares = new MediaPrepares(fake.player);
    const file = path.join(fresh('fake'), 'film.mkv');
    writeFileSync(file, 'mkv');
    const downloadId = randomUUID();
    const registry = new Registry({ hidden: [dir] });
    addPlayMethods(registry, {
      fileOfToken: () => file,
      queue: {
        outputsOf: () => [],
        ownerOf: () => undefined,
        sourceOf: () => undefined,
      },
      download: (id) =>
        id === downloadId
          ? ({
              id,
              status: 'completed',
              outputPath: file,
              audioLanguage: 'es',
              originalLanguage: 'en',
            } as Job)
          : undefined,
      pageOpen: () => true,
      prepares,
    });
    return { ...fake, prepares, registry, file, downloadId };
  }

  test('a download’s tracks are named from the languages it saved', async () => {
    const w = fakeWorld();
    const { ctx } = caller();
    const asked = w.registry.call('media.prepare', ctx, {
      media: { source: 'download', jobId: w.downloadId, index: 0 },
      track: 1,
    });
    await until(() => w.asked.length === 1, 'the player was asked');
    assert.deepEqual(w.asked[0], {
      id: w.downloadId,
      file: w.file,
      track: 1,
      hints: { languages: ['es', 'en'], original: 'en' },
      audioOnly: false,
    });
    w.answer(w.downloadId, w.file);
    assert.equal(result<PreparedMedia>(await asked).path, w.file);
  });

  test('a track heard alone has an id of its own, and goes with its file', async () => {
    const w = fakeWorld();
    const { ctx } = caller();
    const whole = w.registry.call('media.prepare', ctx, byToken);
    const alone = w.registry.call('media.prepare', ctx, {
      ...byToken,
      track: 2,
      alone: true,
    });
    await until(() => w.asked.length === 2, 'the player was asked');
    assert.deepEqual(
      w.asked.map(({ id, track, audioOnly }) => ({ id, track, audioOnly })),
      [
        { id: 'file-tok', track: 0, audioOnly: false },
        { id: 'file-tok-a2', track: 2, audioOnly: true },
      ],
    );
    // Cancelling the file stops both, each by its own id.
    result(await w.registry.call('media.cancel', ctx, byToken));
    assert.equal(refusal(await whole).message, 'Canceled');
    assert.equal(refusal(await alone).message, 'Canceled');
    assert.deepEqual(w.cancelled.sort(), ['file-tok', 'file-tok-a2']);
  });

  test('the player is told to stop only once no one waits', async () => {
    const w = fakeWorld();
    const one = caller(appPrincipal, { connection: 'c1' });
    const two = caller(appPrincipal, { connection: 'c2' });
    const first = w.prepares.prepare(one.ctx.owner, {
      id: 'x',
      file: w.file,
      track: 0,
      hints: {},
      audioOnly: false,
    });
    const second = w.prepares.prepare(two.ctx.owner, {
      id: 'x',
      file: w.file,
      track: 0,
      hints: {},
      audioOnly: false,
    });
    w.prepares.cancel(one.ctx.owner, 'x');
    await assert.rejects(first, /Canceled/);
    assert.deepEqual(w.cancelled, []);
    w.prepares.forgetConnection('c2');
    await assert.rejects(second, /Canceled/);
    assert.deepEqual(w.cancelled, ['x']);
  });

  test('an answer that names no file is refused, never guessed', async () => {
    const w = fakeWorld();
    const asked = w.prepares.prepare(localOwner(1), {
      id: 'y',
      file: w.file,
      track: 0,
      hints: {},
      audioOnly: false,
    });
    w.answer('y', null);
    await assert.rejects(asked, /That file is no longer available\./);
  });
});

describe('the params', () => {
  test('a reference to play is one of the known kinds', () => {
    assert.deepEqual(checkPlayRef({ source: 'file', token: 't' }), {
      source: 'file',
      token: 't',
    });
    const jobId = randomUUID();
    assert.deepEqual(checkPlayRef({ source: 'original', jobId }), {
      source: 'original',
      jobId,
    });
    assert.throws(() => checkPlayRef({ source: 'path', path: '/' }));
    assert.throws(() => checkPlayRef(null));
  });

  test('track and alone default to the first track, with its picture', () => {
    assert.deepEqual(checkPrepare(byToken), {
      media: { source: 'file', token: 'tok' },
      track: 0,
      alone: false,
    });
  });
});
