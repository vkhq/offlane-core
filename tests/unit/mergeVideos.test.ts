import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { MediaStream } from '../../tools/backend';
import {
  type Clip,
  alike,
  concatList,
  concatListOf,
  planMerge,
} from '../../tools/video/merge-videos/plan';

const picture = (more: Partial<MediaStream> = {}): MediaStream => ({
  index: 0,
  type: 'video',
  codec: 'h264',
  cover: false,
  width: 1920,
  height: 1080,
  rotation: 0,
  fps: 30,
  pixelFormat: 'yuv420p',
  channels: null,
  sampleRate: null,
  bitrate: null,
  ...more,
});
const sound = (more: Partial<MediaStream> = {}): MediaStream => ({
  ...picture(),
  index: 1,
  type: 'audio',
  codec: 'aac',
  width: 0,
  height: 0,
  fps: null,
  pixelFormat: '',
  channels: 2,
  sampleRate: 48_000,
  ...more,
});
const clip = (streams: MediaStream[], ext = 'mp4', duration = 10): Clip => ({
  ext,
  duration,
  streams,
});
const names = ['a.mp4', 'b.mp4', 'c.mp4'];
const noHevc = (codec: string) => (codec === 'hevc' ? 'HEVC (H.265)' : null);
const plan = (clips: Clip[]) => planMerge(clips, names, noHevc);

describe('Merge Videos', () => {
  test('alike clips are joined as they are', () => {
    const merged = plan([
      clip([picture(), sound()]),
      clip([picture(), sound()], 'mp4', 4),
    ]);
    assert.equal(merged.mode, 'copy');
    assert.ok(merged.mode === 'copy');
    assert.equal(merged.ext, 'mp4');
    assert.deepEqual(merged.partExts, ['mp4', 'mp4']);
    assert.deepEqual(merged.args, [
      '-map',
      '0:v',
      '-map',
      '0:a?',
      '-c',
      'copy',
      '-movflags',
      '+faststart',
    ]);
    assert.deepEqual(merged.notes, [
      'Joined without re-encoding, so nothing was lost.',
    ]);
    // Into Matroska when their container isn't one that is kept.
    const avi = plan([clip([picture()], 'avi'), clip([picture()], 'avi')]);
    assert.equal(avi.ext, 'mkv');
    // HEVC alike: copied, tagged for Apple's players.
    const hevc = plan([
      clip([picture({ codec: 'hevc' })], 'mov'),
      clip([picture({ codec: 'hevc' })], 'mov'),
    ]);
    assert.ok(hevc.mode === 'copy' && hevc.args.includes('hvc1'));
  });

  test('what makes clips unlike', () => {
    const base = clip([picture(), sound()]);
    for (const other of [
      clip([picture({ width: 1280, height: 720 }), sound()]),
      clip([picture({ fps: 25 }), sound()]),
      clip([picture({ codec: 'hevc' }), sound()]),
      clip([picture({ rotation: 90 }), sound()]),
      clip([picture({ pixelFormat: 'yuv420p10le' }), sound()]),
      clip([picture()]),
      clip([picture(), sound({ sampleRate: 44_100 })]),
      clip([picture(), sound({ channels: 1 })]),
      clip([picture(), sound(), sound({ index: 2 })]),
    ]) {
      assert.ok(!alike([base, other]), JSON.stringify(other.streams));
    }
    // 29.97 measured two ways is the same rate.
    assert.ok(
      alike([
        clip([picture({ fps: 30000 / 1001 })]),
        clip([picture({ fps: 29.97003 })]),
      ]),
    );
  });

  test('unlike clips are fitted into the largest, with bars and one rate', () => {
    const merged = plan([
      clip([picture({ width: 1280, height: 720, fps: 25 }), sound()]),
      clip([
        picture({ width: 1080, height: 1920, rotation: 90, fps: 30 }),
        sound(),
      ]),
    ]);
    assert.ok(merged.mode === 'encode');
    assert.deepEqual(
      [merged.width, merged.height, merged.fps, merged.sound],
      [1080, 1920, 30, true],
    );
    assert.match(
      merged.filter,
      /^\[0:v:0\]scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:\(ow-iw\)\/2:\(oh-ih\)\/2:black,setsar=1,fps=30,format=yuv420p\[v0\]/,
    );
    assert.match(
      merged.filter,
      /\[v0\]\[a0\]\[v1\]\[a1\]concat=n=2:v=1:a=1\[v\]\[a\]$/,
    );
    assert.deepEqual(merged.notes, [
      'Clips of other sizes were fitted into 1080 × 1920, with black bars.',
    ]);
  });

  test('a silent clip gets silence as long as itself', () => {
    const merged = plan([
      clip([picture(), sound()], 'mp4', 3.5),
      clip([picture({ fps: 25 })], 'mp4', 2.25),
    ]);
    assert.ok(merged.mode === 'encode');
    assert.match(
      merged.filter,
      /\[0:a:0\]aformat=sample_rates=48000:channel_layouts=stereo,apad,atrim=duration=3\.5\[a0\]/,
    );
    assert.match(
      merged.filter,
      /anullsrc=r=48000:cl=stereo,atrim=duration=2\.25\[a1\]/,
    );
    assert.deepEqual(merged.notes, ['Clips with no sound are silent in it.']);
    // None with sound: none in it.
    const quiet = plan([clip([picture()]), clip([picture({ fps: 25 })])]);
    assert.ok(quiet.mode === 'encode' && !quiet.sound);
    assert.match(quiet.filter, /\[v0\]\[v1\]concat=n=2:v=1:a=0\[v\]$/);
  });

  test('odd sizes are made even; the rate is at most 60', () => {
    const merged = plan([
      clip([picture({ width: 641, height: 359, fps: 120 })]),
      clip([picture({ width: 320, height: 240, fps: 24 })]),
    ]);
    assert.ok(merged.mode === 'encode');
    assert.deepEqual([merged.width, merged.height, merged.fps], [642, 360, 60]);
  });

  test('refused, with a sentence', () => {
    assert.throws(
      () => plan([clip([picture()])]),
      /Choose two or more videos to merge\./,
    );
    assert.throws(
      () => plan([clip([picture()]), clip([sound()])]),
      /b\.mp4 has no video to merge\./,
    );
    assert.throws(
      () =>
        plan([clip([picture()]), clip([picture({ codec: 'hevc', fps: 25 })])]),
      /^Error: b\.mp4 is in HEVC \(H\.265\), which Offlane can’t convert yet\./,
    );
    assert.throws(
      () =>
        plan([
          clip([picture()]),
          { ...clip([picture({ fps: 25 })]), duration: null },
        ]),
      /Can’t tell how long b\.mp4 is/,
    );
  });

  test('the list names only the plain links, whatever the clips are called', () => {
    assert.equal(
      concatList(['mp4', 'mov']),
      "ffconcat version 1.0\nfile 'part-0.mp4'\nfile 'part-1.mov'\n",
    );
    // An extension that could break the list is never used.
    const merged = plan([
      clip([picture()], "m'p4\n"),
      clip([picture()], "m'p4\n"),
    ]);
    assert.ok(merged.mode === 'copy');
    assert.deepEqual(merged.partExts, ['mp4', 'mp4']);
  });

  test('on a disk without links, the list quotes each path as a file', () => {
    assert.equal(
      concatListOf(["/Volumes/USB/-it's a.mp4", '/Volumes/USB/b.mov']),
      "ffconcat version 1.0\nfile 'file:/Volumes/USB/-it'\\''s a.mp4'\nfile 'file:/Volumes/USB/b.mov'\n",
    );
    assert.throws(() => concatListOf(['/Volumes/USB/two\nlines.mp4']), {
      message:
        'A clip with a line break in its name can’t be joined on this disk. Rename it, or choose a Download Folder on this Mac.',
    });
  });
});
