import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type Described,
  describeHeld,
  Facts,
  parseProbe,
  parseSips,
  probeArgs,
  type RunProgram,
  runProgram,
  Slots,
} from '../../main/launcher/service/facts';
import {
  durationText,
  factsDetails,
  sizeText,
} from '../../shared/launcher/held';

const tools = { ffmpeg: '/kit/ffmpeg', ffprobe: '/kit/ffprobe' };
const stat = async () => ({ size: 248_000_000, mtimeMs: 1 });

const PROBED = JSON.stringify({
  format: { duration: '102.4' },
  streams: [
    {
      codec_type: 'video',
      codec_name: 'h264',
      width: 1080,
      height: 1920,
      side_data_list: [{ rotation: -90 }],
    },
    { codec_type: 'audio', codec_name: 'aac' },
    { codec_type: 'audio', codec_name: 'aac' },
    {
      codec_type: 'video',
      codec_name: 'mjpeg',
      disposition: { attached_pic: 1 },
    },
  ],
});

/** Runs nothing: answers what `answer` says, after a moment. */
const fake =
  (answer: (program: string) => Buffer | null): RunProgram =>
  async (program, _args, signal) => {
    await new Promise((resolve) => setImmediate(resolve));
    return signal.aborted ? null : answer(program);
  };

describe('what ffprobe says', () => {
  test('length, size as seen, codec and sound tracks', () => {
    assert.deepEqual(parseProbe(PROBED), {
      duration: 102.4,
      width: 1920,
      height: 1080,
      videoCodec: 'h264',
      audioTracks: 2,
    });
  });

  test('nothing from what isn’t JSON, or says nothing', () => {
    for (const output of ['', 'not json', 'null', '5', '{"streams": 5}']) {
      assert.deepEqual(parseProbe(output), {}, output);
    }
  });

  test('a file is always a file, whatever its name', () => {
    assert.equal(probeArgs('/a/-x:y.mov').at(-1), 'file:/a/-x:y.mov');
  });

  test('a picture’s size, never from its name', () => {
    assert.deepEqual(
      parseSips('/a/x.png\n  pixelWidth: 640\n  pixelHeight: 480\n'),
      { width: 640, height: 480 },
    );
    assert.deepEqual(
      parseSips(
        '/a/x\n  pixelWidth: 1.png\n  pixelWidth: 4000\n  pixelHeight: 3000\n',
      ),
      { width: 4000, height: 3000 },
    );
    assert.deepEqual(parseSips('/a/x.png\n'), {});
  });
});

describe('Facts', () => {
  const video = { path: '/a/demo.mov', kind: 'video' as const };

  test('a video: its size and what ffprobe says', async () => {
    const facts = new Facts({
      ffmpeg: () => tools,
      stat,
      run: fake(() => Buffer.from(PROBED)),
    });
    const found = await facts.of(video, new AbortController().signal);
    assert.equal(factsDetails(found), '1:42 · 248 MB · 1920 × 1080');
    assert.equal(found.ext, 'mov');
  });

  test('no toolkit, a corrupt file, or too slow: just the size', async () => {
    const asked: string[] = [];
    for (const facts of [
      new Facts({ ffmpeg: () => null, stat, run: fake(() => null) }),
      new Facts({
        ffmpeg: () => tools,
        stat,
        run: fake(() => Buffer.from('x')),
      }),
      // What runProgram gives for one killed after two seconds.
      new Facts({
        ffmpeg: () => tools,
        stat,
        run: fake((program) => (asked.push(program), null)),
      }),
    ]) {
      const found = await facts.of(video, new AbortController().signal);
      assert.equal(factsDetails(found), '248 MB');
    }
    assert.deepEqual(asked, ['/kit/ffprobe']);
  });

  test('a file that can’t be read: nothing, and no error', async () => {
    const facts = new Facts({
      ffmpeg: () => tools,
      stat: async () => {
        throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      },
    });
    const found = await facts.of(video, new AbortController().signal);
    assert.equal(found.size, undefined);
    assert.equal(factsDetails(found), undefined);
  });

  test('kept until let go, by path, size and date', async () => {
    let runs = 0;
    const facts = new Facts({
      ffmpeg: () => tools,
      stat,
      run: fake(() => (runs++, Buffer.from(PROBED))),
    });
    const signal = new AbortController().signal;
    await facts.of(video, signal);
    await facts.of(video, signal);
    assert.equal(runs, 1);
    facts.clear();
    await facts.of(video, signal);
    assert.equal(runs, 2);
  });

  test('an image’s size, by macOS’s own tool', async () => {
    const facts = new Facts({
      ffmpeg: () => null,
      stat,
      run: fake((program) =>
        program === '/usr/bin/sips'
          ? Buffer.from('/a/x.png\n  pixelWidth: 640\n  pixelHeight: 480\n')
          : null,
      ),
    });
    const found = await facts.of(
      { path: '/a/x.png', kind: 'image' },
      new AbortController().signal,
    );
    assert.deepEqual([found.width, found.height], [640, 480]);
  });
});

test('at most two at a time', async () => {
  const slots = new Slots(2);
  let running = 0;
  let most = 0;
  await Promise.all(
    Array.from({ length: 6 }, () =>
      slots.run(async () => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 2));
        running -= 1;
      }),
    ),
  );
  assert.equal(most, 2);
});

describe('describeHeld', () => {
  test('one video: its facts, then a frame', async () => {
    const told: Described[] = [];
    const facts = new Facts({
      ffmpeg: () => tools,
      stat,
      run: fake((program) =>
        program === tools.ffmpeg ? Buffer.from('jpeg') : Buffer.from(PROBED),
      ),
    });
    await describeHeld([{ path: '/a/demo.mov', kind: 'video' }], {
      facts,
      signal: new AbortController().signal,
      tell: (found) => told.push(found),
    });
    assert.equal(told[0].details, '1:42 · 248 MB · 1920 × 1080');
    assert.equal(told[1].thumbnail, `data:image/jpeg;base64,${btoa('jpeg')}`);
  });

  test('several: count and total size first, then facts of the first 20', async () => {
    const told: Described[] = [];
    const facts = new Facts({
      ffmpeg: () => null,
      stat,
      run: fake(() => null),
    });
    const files = Array.from({ length: 25 }, (_, i) => ({
      path: `/a/${i}.mp3`,
      kind: 'audio' as const,
    }));
    await describeHeld(files, {
      facts,
      signal: new AbortController().signal,
      tell: (found) => told.push(found),
    });
    assert.equal(told[0].details, '25 files · 6.2 GB');
    assert.equal(told[1].facts?.length, 20);
    assert.equal(told.length, 2);
  });

  test('let go meanwhile: nothing more is said or run', async () => {
    const told: Described[] = [];
    const looking = new AbortController();
    let runs = 0;
    const facts = new Facts({
      ffmpeg: () => tools,
      stat,
      run: fake(() => (runs++, Buffer.from(PROBED))),
    });
    const done = describeHeld([{ path: '/a/demo.mov', kind: 'video' }], {
      facts,
      signal: looking.signal,
      tell: (found) => told.push(found),
    });
    looking.abort();
    await done;
    assert.deepEqual(told, []);
    assert.ok(runs <= 1);
  });
});

test('how sizes and lengths read', () => {
  assert.equal(sizeText(900), '900 bytes');
  assert.equal(sizeText(1_200_000_000), '1.2 GB');
  assert.equal(sizeText(248_400_000), '248 MB');
  assert.equal(durationText(102.4), '1:42');
  assert.equal(durationText(3725), '1:02:05');
  assert.equal(
    factsDetails({ name: 'x', ext: '', kind: 'file', count: 3 }),
    undefined,
  );
});

describe('runProgram', () => {
  test('gives what a program wrote', async () => {
    const out = await runProgram(
      '/bin/echo',
      ['hello'],
      new AbortController().signal,
    );
    assert.equal(out?.toString(), 'hello\n');
  });

  test('stops one when let go of', async () => {
    const looking = new AbortController();
    const started = Date.now();
    const running = runProgram('/bin/sleep', ['5'], looking.signal);
    setTimeout(() => looking.abort(), 20);
    assert.equal(await running, null);
    assert.ok(Date.now() - started < 1500);
  });

  test('stops one after two seconds', async () => {
    const started = Date.now();
    assert.equal(
      await runProgram('/bin/sleep', ['5'], new AbortController().signal),
      null,
    );
    const took = Date.now() - started;
    assert.ok(took >= 1900 && took < 4000, `${took} ms`);
  });

  test('a program that isn’t there: nothing', async () => {
    assert.equal(
      await runProgram('/no/such', [], new AbortController().signal),
      null,
    );
  });
});
