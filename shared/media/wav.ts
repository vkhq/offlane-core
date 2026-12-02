// SPDX-License-Identifier: GPL-3.0-or-later
// Record Audio's takes as WAV: 16-bit PCM, the one kind both engines read
// (macOS's afconvert can't read the WebM a browser records). The page turns
// what it hears into samples, main writes them to disk a second at a time,
// and the header's lengths, unknown while recording, are put right when the
// take is finished, or when one a crash cut short is kept. No Electron,
// Node or React imports.

/** The header this app writes: RIFF, a 16-byte "fmt " chunk and "data". */
export const WAV_HEADER_BYTES = 44;

/** Bytes in each sample of one channel. */
const SAMPLE_BYTES = 2;

/** The rates a take may be recorded at: those sound cards run at. */
export const WAV_RATES = { min: 8_000, max: 192_000 } as const;

/** The most a WAV can hold: its lengths are 32-bit. Kept a little under,
 *  so the header's own sum never overflows. */
export const MAX_WAV_DATA_BYTES = 0xffff_ffff - 1024;

/** How a take is recorded: samples a second and channels (1 or 2). */
export type WavFormat = { sampleRate: number; channels: number };

const isFormat = ({ sampleRate, channels }: WavFormat) =>
  Number.isInteger(sampleRate) &&
  sampleRate >= WAV_RATES.min &&
  sampleRate <= WAV_RATES.max &&
  (channels === 1 || channels === 2);

/** Bytes in one sample of every channel: pieces come in whole ones. */
export const blockBytes = (format: WavFormat) => format.channels * SAMPLE_BYTES;

/**
 * The type the page names a take by when it starts it:
 * "audio/wav;rate=48000;channels=2".
 */
export const wavType = (format: WavFormat) =>
  `audio/wav;rate=${format.sampleRate};channels=${format.channels}`;

/**
 * The format a type from the page (untrusted) names, or null if it isn't a
 * WAV type this app makes, with a rate and channels it can record.
 */
export function parseWavType(type: string): WavFormat | null {
  const [mime, ...parameters] = type.split(';').map((part) => part.trim());
  if (mime.toLowerCase() !== 'audio/wav') return null;
  const found: Record<string, string> = {};
  for (const parameter of parameters) {
    const match = /^(rate|channels)=(\d{1,6})$/.exec(parameter);
    if (!match || match[1] in found) return null;
    found[match[1]] = match[2];
  }
  const format = {
    sampleRate: Number(found.rate),
    channels: Number(found.channels),
  };
  return isFormat(format) ? format : null;
}

/**
 * The 44 bytes a WAV starts with, for `dataBytes` of samples. While a take
 * is being recorded its length isn't known: it is written as 0, and put
 * right as the take is finished (see `wavFormatOf`).
 */
export function wavHeader(format: WavFormat, dataBytes = 0): Uint8Array {
  const bytes = new Uint8Array(WAV_HEADER_BYTES);
  const view = new DataView(bytes.buffer);
  const text = (at: number, words: string) => {
    for (let i = 0; i < words.length; i++) {
      view.setUint8(at + i, words.charCodeAt(i));
    }
  };
  const block = blockBytes(format);
  text(0, 'RIFF');
  view.setUint32(4, WAV_HEADER_BYTES - 8 + dataBytes, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  // 1: plain PCM.
  view.setUint16(20, 1, true);
  view.setUint16(22, format.channels, true);
  view.setUint32(24, format.sampleRate, true);
  view.setUint32(28, format.sampleRate * block, true);
  view.setUint16(32, block, true);
  view.setUint16(34, SAMPLE_BYTES * 8, true);
  text(36, 'data');
  view.setUint32(40, dataBytes, true);
  return bytes;
}

/**
 * The format of a take's first bytes, if they are a header this app wrote
 * (as `wavHeader` makes it, whatever lengths it holds); null for anything
 * else, which is then left as it is.
 */
export function wavFormatOf(header: Uint8Array): WavFormat | null {
  if (header.byteLength < WAV_HEADER_BYTES) return null;
  const view = new DataView(header.buffer, header.byteOffset, WAV_HEADER_BYTES);
  const text = (at: number) =>
    String.fromCharCode(...header.subarray(at, at + 4));
  if (
    text(0) !== 'RIFF' ||
    text(8) !== 'WAVE' ||
    text(12) !== 'fmt ' ||
    view.getUint32(16, true) !== 16 ||
    view.getUint16(20, true) !== 1 ||
    view.getUint16(34, true) !== SAMPLE_BYTES * 8 ||
    text(36) !== 'data'
  ) {
    return null;
  }
  const format = {
    sampleRate: view.getUint32(24, true),
    channels: view.getUint16(22, true),
  };
  if (!isFormat(format)) return null;
  const block = blockBytes(format);
  if (view.getUint16(32, true) !== block) return null;
  if (view.getUint32(28, true) !== format.sampleRate * block) return null;
  return format;
}

/**
 * The samples a take of `fileBytes` holds, in whole blocks: a crash can
 * cut a piece short mid-sample, and what is left over is dropped.
 */
export function wavDataBytes(format: WavFormat, fileBytes: number): number {
  const block = blockBytes(format);
  const data = Math.max(0, fileBytes - WAV_HEADER_BYTES);
  return Math.min(
    Math.floor(data / block) * block,
    Math.floor(MAX_WAV_DATA_BYTES / block) * block,
  );
}

/**
 * Samples as the page hears them (one list of -1 to 1 per channel, all the
 * same length) as WAV's bytes: 16-bit, little-endian, channels taken in
 * turn. Anything louder than full scale is held at it, and what isn't a
 * number is taken as silence.
 */
export function pcm16(channels: readonly Float32Array[]): Uint8Array {
  const frames = channels.length ? channels[0].length : 0;
  const bytes = new Uint8Array(frames * channels.length * SAMPLE_BYTES);
  const view = new DataView(bytes.buffer);
  let at = 0;
  for (let frame = 0; frame < frames; frame++) {
    for (const channel of channels) {
      const sample = channel[frame];
      const held = Number.isFinite(sample)
        ? Math.max(-1, Math.min(1, sample))
        : 0;
      view.setInt16(
        at,
        held < 0 ? Math.round(held * 0x8000) : Math.round(held * 0x7fff),
        true,
      );
      at += SAMPLE_BYTES;
    }
  }
  return bytes;
}
