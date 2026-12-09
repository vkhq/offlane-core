// SPDX-License-Identifier: GPL-3.0-or-later
// Record Meeting's rules for its sound: the microphone and the Mac's own
// sound come as two streams of samples, each piece stamped with where it
// starts, and are put on one timeline and mixed into one take. A piece that
// starts after the last one ended leaves a gap, heard as silence; one that
// starts before repeats what was already placed, which is passed over. When
// one stream falls far behind the other, as it does when nothing is played,
// it is taken as silent up to a little behind the other, so the take never
// waits on it for long. Each stream, placed, is also brought down to the
// rate the speech engines hear, for the live transcript.
//
// No Electron, Node or React imports, so the core, the app's pages and the
// unit tests all load it.
import { CAPTURE_RATE } from '../helper/protocol';

/** What a meeting is recorded from. */
export const MEETING_SOURCES = ['microphone', 'system'] as const;

export type MeetingSource = (typeof MEETING_SOURCES)[number];

export const isMeetingSource = (value: unknown): value is MeetingSource =>
  value === 'microphone' || value === 'system';

/** The rates a meeting may be recorded at: none below what the speech
 *  engines hear, and none above what a sound card runs at. */
export const MEETING_RATES = { min: CAPTURE_RATE, max: 96_000 } as const;

export const isMeetingRate = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= MEETING_RATES.min &&
  value <= MEETING_RATES.max;

/** The furthest one stream may run ahead of the other before the other is
 *  taken as silent: long enough for a page's two streams to arrive out of
 *  step, short enough that the take is never far behind. */
export const MEETING_LAG_MS = 2000;

/** The longest gap a piece may leave after the one before: longer is a
 *  stamp that is wrong, not a pause. */
export const MEETING_GAP_MOST_MS = 60_000;

/** The longest a meeting may be: a day. */
export const MEETING_MOST_MS = 24 * 60 * 60 * 1000;

/** Samples placed on one stream's timeline, from `start`. */
export type PlacedSamples = {
  source: MeetingSource;
  start: number;
  samples: Int16Array;
};

/** What placing a piece gives: the stretch of the take that is now mixed,
 *  and what each stream gained on its own timeline. */
export type MixStep = { mixed: Int16Array; placed: PlacedSamples[] };

/** Samples waiting to be mixed, kept as pieces so none is copied twice. */
class Pending {
  private parts: Int16Array[] = [];
  /** Where the first waiting sample is on the timeline. */
  start = 0;
  /** How many wait. */
  length = 0;

  /** Where the stream has been placed up to. */
  get end(): number {
    return this.start + this.length;
  }

  push(samples: Int16Array): void {
    if (samples.length === 0) return;
    this.parts.push(samples);
    this.length += samples.length;
  }

  /** Takes the first `count` samples off. */
  take(count: number): Int16Array {
    const taken = new Int16Array(count);
    let filled = 0;
    while (filled < count) {
      const part = this.parts[0];
      const need = count - filled;
      if (part.length <= need) {
        taken.set(part, filled);
        filled += part.length;
        this.parts.shift();
      } else {
        taken.set(part.subarray(0, need), filled);
        this.parts[0] = part.subarray(need);
        filled += need;
      }
    }
    this.start += count;
    this.length -= count;
    return taken;
  }
}

const clip = (value: number) =>
  value > 32767 ? 32767 : value < -32768 ? -32768 : value;

/**
 * Puts the streams of a meeting on one timeline and mixes them. Positions
 * are in samples at the meeting's rate, from the moment it began.
 */
export class MeetingMixer {
  private readonly streams = new Map<MeetingSource, Pending>();
  private readonly lag: number;
  private readonly gapMost: number;
  private readonly most: number;
  /** How much of the take has been mixed. */
  private mixedTo = 0;

  constructor(
    readonly rate: number,
    sources: readonly MeetingSource[],
  ) {
    if (!isMeetingRate(rate)) throw new Error('Invalid recording');
    if (sources.length === 0) throw new Error('Invalid recording');
    for (const source of sources) this.streams.set(source, new Pending());
    this.lag = Math.round((MEETING_LAG_MS / 1000) * rate);
    this.gapMost = Math.round((MEETING_GAP_MOST_MS / 1000) * rate);
    this.most = Math.round((MEETING_MOST_MS / 1000) * rate);
  }

  /** How much of the take has been mixed, in samples. */
  get mixed(): number {
    return this.mixedTo;
  }

  /**
   * Places a piece of `source` that starts at `at` and mixes what both
   * streams now hold. A gap before it is placed as silence, and whatever of
   * it was placed already is passed over. A stream the meeting isn't
   * recorded from, a position that isn't a whole number of samples, or a
   * gap or a length past the most, is refused.
   */
  push(source: MeetingSource, at: number, samples: Int16Array): MixStep {
    const stream = this.streams.get(source);
    if (!stream || !Number.isSafeInteger(at) || at < 0) {
      throw new Error('Invalid recording');
    }
    if (at - stream.end > this.gapMost) throw new Error('Invalid recording');
    if (at + samples.length > this.most) {
      throw new Error('The meeting is too long to record.');
    }
    const placed: PlacedSamples[] = [];
    const gap = at - stream.end;
    const fresh = gap >= 0 ? samples : samples.subarray(-gap);
    if (fresh.length > 0) {
      const start = stream.end;
      const added = new Int16Array(Math.max(0, gap) + fresh.length);
      added.set(fresh, Math.max(0, gap));
      stream.push(added);
      placed.push({ source, start, samples: added });
    }
    // A stream far behind is silent up to a little behind the one ahead.
    const ahead = Math.max(...[...this.streams.values()].map((one) => one.end));
    for (const [other, pending] of this.streams) {
      const short = ahead - this.lag - pending.end;
      if (short <= 0) continue;
      const silence = new Int16Array(short);
      placed.push({ source: other, start: pending.end, samples: silence });
      pending.push(silence);
    }
    return { mixed: this.mix(this.ready()), placed };
  }

  /**
   * Nothing more is coming: every stream is silent up to where the one
   * furthest along ends, and the rest is mixed.
   */
  end(): MixStep {
    const ahead = Math.max(...[...this.streams.values()].map((one) => one.end));
    const placed: PlacedSamples[] = [];
    for (const [source, pending] of this.streams) {
      const short = ahead - pending.end;
      if (short <= 0) continue;
      const silence = new Int16Array(short);
      placed.push({ source, start: pending.end, samples: silence });
      pending.push(silence);
    }
    return { mixed: this.mix(this.ready()), placed };
  }

  /** How far every stream has been placed, and so can be mixed. */
  private ready(): number {
    return Math.min(...[...this.streams.values()].map((one) => one.end));
  }

  private mix(to: number): Int16Array {
    const count = to - this.mixedTo;
    if (count <= 0) return new Int16Array(0);
    const parts = [...this.streams.values()].map((one) => one.take(count));
    this.mixedTo = to;
    if (parts.length === 1) return parts[0];
    const mixed = new Int16Array(count);
    for (let at = 0; at < count; at += 1) {
      let sum = 0;
      for (const part of parts) sum += part[at];
      mixed[at] = clip(sum);
    }
    return mixed;
  }
}

/**
 * Brings one stream down to the rate the speech engines hear, as it comes:
 * each sample given is the average of the stretch of the stream it stands
 * for, which also keeps out sounds too high to be heard at that rate.
 */
export class SpeechRate {
  private readonly step: number;
  /** Samples taken in so far. */
  private taken = 0;
  /** Samples given so far. */
  private given = 0;
  /** What has been summed towards the next sample, and of how many. */
  private sum = 0;
  private count = 0;

  constructor(rate: number) {
    if (!isMeetingRate(rate)) throw new Error('Invalid recording');
    this.step = rate / CAPTURE_RATE;
  }

  push(samples: Int16Array): Int16Array {
    if (this.step === 1) return samples;
    const out: number[] = [];
    for (const sample of samples) {
      this.sum += sample;
      this.count += 1;
      this.taken += 1;
      // The next sample stands for the stream up to here.
      if (this.taken >= Math.round((this.given + 1) * this.step)) {
        out.push(Math.round(this.sum / this.count));
        this.given += 1;
        this.sum = 0;
        this.count = 0;
      }
    }
    return Int16Array.from(out);
  }
}

/** Samples from 16-bit little-endian bytes, as a page sends them; a piece
 *  cut mid-sample is refused. */
export function samplesOf(bytes: Uint8Array): Int16Array {
  if (bytes.byteLength % 2 !== 0) throw new Error('Invalid recording');
  const samples = new Int16Array(bytes.byteLength / 2);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let at = 0; at < samples.length; at += 1) {
    samples[at] = view.getInt16(at * 2, true);
  }
  return samples;
}

/** Samples as 16-bit little-endian bytes, as a WAV holds them. */
export function bytesOf(samples: Int16Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let at = 0; at < samples.length; at += 1) {
    view.setInt16(at * 2, samples[at], true);
  }
  return bytes;
}
