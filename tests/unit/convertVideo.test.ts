import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { MediaStream } from '../../tools/backend';
import {
  type Encoders,
  planConvert,
  splitVideoArgs,
} from '../../tools/video/convert-video/plan';

const stream = (
  index: number,
  type: MediaStream['type'],
  codec: string,
  more: Partial<MediaStream> = {},
): MediaStream => ({
  index,
  type,
  codec,
  cover: false,
  width: type === 'video' ? 1920 : 0,
  height: type === 'video' ? 1080 : 0,
  rotation: 0,
  fps: type === 'video' ? 30 : null,
  pixelFormat: type === 'video' ? 'yuv420p' : '',
  channels: type === 'audio' ? 2 : null,
  sampleRate: type === 'audio' ? 48_000 : null,
  bitrate: null,
  ...more,
});

const h264: Encoders = {
  video: [
    '-c:v',
    'h264_videotoolbox',
    '-b:v',
    '5000000',
    '-pix_fmt',
    'yuv420p',
  ],
  audio: 'aac_at',
  muxer: ['-movflags', '+faststart'],
};
const webm: Encoders = {
  video: ['-c:v', 'libvpx-vp9', '-crf', '32', '-b:v', '0'],
  audio: 'libopus',
  muxer: [],
};
const avi: Encoders = {
  video: ['-c:v', 'mpeg4', '-q:v', '4'],
  audio: 'libmp3lame',
  muxer: [],
};
const mkv: Encoders = { video: ['-c', 'copy'], audio: 'copy', muxer: [] };

const noHevc = (codec: string) => (codec === 'hevc' ? 'HEVC (H.265)' : null);

/** A phone video: H.264 and AAC. */
const phone = [stream(0, 'video', 'h264'), stream(1, 'audio', 'aac')];

describe('Convert Video', () => {
  test('MP4 to MOV and MKV: copied, nothing lost', () => {
    const mov = planConvert('MOV', phone, h264, noHevc);
    assert.deepEqual(mov.args, [
      '-map',
      '0:0',
      '-map',
      '0:1',
      '-c:v',
      'copy',
      '-c:a:0',
      'copy',
      '-movflags',
      '+faststart',
    ]);
    assert.ok(!mov.reencodes);
    assert.deepEqual(mov.notes, [
      'Nothing was re-encoded, so nothing was lost.',
    ]);
    const matroska = planConvert('MKV', phone, mkv, noHevc);
    assert.ok(!matroska.reencodes);
    assert.deepEqual(matroska.args.slice(0, 8), [
      '-map',
      '0:0',
      '-map',
      '0:1',
      '-c:v',
      'copy',
      '-c:a:0',
      'copy',
    ]);
  });

  test('to WebM and AVI: re-encoded, each audio track at its own bitrate', () => {
    const streams = [
      stream(0, 'video', 'h264'),
      stream(1, 'audio', 'aac', { bitrate: 256_000 }),
      stream(2, 'audio', 'aac', { bitrate: 32_000, channels: 6 }),
    ];
    const web = planConvert('WebM', streams, webm, noHevc);
    assert.ok(web.reencodes);
    assert.deepEqual(web.args, [
      '-map',
      '0:0',
      '-map',
      '0:1',
      '-map',
      '0:2',
      '-c:v',
      'libvpx-vp9',
      '-crf',
      '32',
      '-b:v',
      '0',
      '-c:a:0',
      'libopus',
      '-b:a:0',
      '256k',
      '-c:a:1',
      'libopus',
      '-b:a:1',
      '96k',
    ]);
    assert.deepEqual(web.notes, []);
    const old = planConvert('AVI', streams, avi, noHevc);
    assert.ok(old.args.includes('-ac:a:1'));
    assert.ok(!old.args.includes('-ac:a:0'));
    assert.deepEqual(old.notes, [
      'Surround sound was mixed down to stereo, as AVI holds MP3.',
    ]);
  });

  test('a WebM into MP4: the picture re-encoded, the Opus sound copied', () => {
    const plan = planConvert(
      'MP4',
      [stream(0, 'video', 'vp8'), stream(1, 'audio', 'opus')],
      h264,
      noHevc,
    );
    assert.ok(plan.reencodes);
    assert.ok(plan.args.includes('h264_videotoolbox'));
    assert.deepEqual(
      plan.args.slice(
        plan.args.indexOf('-c:a:0'),
        plan.args.indexOf('-c:a:0') + 2,
      ),
      ['-c:a:0', 'copy'],
    );
    assert.deepEqual(plan.notes, []);
  });

  test('subtitles: text kept where the container takes it, the rest said', () => {
    const streams = [
      ...phone,
      stream(2, 'subtitle', 'subrip'),
      stream(3, 'subtitle', 'hdmv_pgs_subtitle'),
      stream(4, 'subtitle', 'mov_text'),
    ];
    const mp4 = planConvert('MP4', streams, h264, noHevc);
    assert.ok(mp4.args.includes('0:2') && mp4.args.includes('0:4'));
    assert.ok(!mp4.args.includes('0:3'));
    assert.deepEqual(
      mp4.args.slice(
        mp4.args.indexOf('-c:s:0'),
        mp4.args.indexOf('-c:s:0') + 4,
      ),
      ['-c:s:0', 'mov_text', '-c:s:1', 'copy'],
    );
    assert.deepEqual(mp4.notes, [
      '1 picture subtitle track was left out, as MP4 holds only text subtitles.',
    ]);
    // Matroska keeps all three; MP4's own becomes SRT.
    const matroska = planConvert('MKV', streams, mkv, noHevc);
    assert.ok(
      ['0:2', '0:3', '0:4'].every((map) => matroska.args.includes(map)),
    );
    assert.deepEqual(
      matroska.args.slice(
        matroska.args.indexOf('-c:s:0'),
        matroska.args.indexOf('-c:s:0') + 6,
      ),
      ['-c:s:0', 'copy', '-c:s:1', 'copy', '-c:s:2', 'srt'],
    );
    assert.deepEqual(matroska.notes, [
      'Nothing was re-encoded, so nothing was lost.',
    ]);
    const web = planConvert('WebM', streams, webm, noHevc);
    assert.ok(web.args.includes('webvtt'));
    const old = planConvert('AVI', streams, avi, noHevc);
    assert.ok(!old.args.includes('-c:s:0'));
    assert.deepEqual(old.notes, [
      'AVI can’t hold subtitles, so 3 subtitle tracks were left out.',
    ]);
  });

  test('HEVC: copied into MP4, MOV or MKV, tagged for Apple; refused otherwise', () => {
    const hevc = [
      stream(0, 'video', 'hevc', { rotation: 90 }),
      stream(1, 'audio', 'aac'),
    ];
    for (const format of ['MP4', 'MOV'] as const) {
      const plan = planConvert(format, hevc, h264, noHevc);
      assert.ok(!plan.reencodes);
      assert.ok(plan.args.join(' ').includes('-c:v copy -tag:v hvc1'), format);
    }
    assert.ok(!planConvert('MKV', hevc, mkv, noHevc).args.includes('-tag:v'));
    for (const format of ['WebM', 'AVI'] as const) {
      assert.throws(
        () => planConvert(format, hevc, format === 'WebM' ? webm : avi, noHevc),
        /^Error: This video is in HEVC \(H\.265\), which Offlane can’t convert yet\. It can still go into MP4, MOV or MKV, as it is\.$/,
      );
    }
  });

  test('only the first video track, no cover art, and only video files', () => {
    const plan = planConvert(
      'MP4',
      [
        stream(0, 'video', 'mjpeg', { cover: true }),
        stream(1, 'video', 'h264'),
        stream(2, 'video', 'h264'),
        stream(3, 'audio', 'aac'),
        stream(4, 'data', 'bin_data'),
      ],
      h264,
      noHevc,
    );
    assert.deepEqual(plan.args.slice(0, 4), ['-map', '0:1', '-map', '0:3']);
    assert.deepEqual(plan.notes, [
      'Only the first video track was kept.',
      'The cover picture was left out.',
    ]);
    assert.throws(
      () => planConvert('MP4', [stream(0, 'audio', 'aac')], h264, noHevc),
      /no video to convert/,
    );
  });

  test('videoArgs, split into its parts', () => {
    assert.deepEqual(
      splitVideoArgs([
        '-c:v',
        'libx264',
        '-b:v',
        '100',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-movflags',
        '+faststart',
      ]),
      {
        video: ['-c:v', 'libx264', '-b:v', '100', '-pix_fmt', 'yuv420p'],
        audio: 'aac',
        muxer: ['-movflags', '+faststart'],
      },
    );
    assert.deepEqual(splitVideoArgs(['-c', 'copy']), {
      video: ['-c', 'copy'],
      audio: 'copy',
      muxer: [],
    });
  });
});
