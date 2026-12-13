// SPDX-License-Identifier: GPL-3.0-or-later
// Recording the screen: an area the person drags out, a window they click,
// or the screen the pointer is on, with the Mac's sound, the microphone and
// a camera bubble as they chose. The Mac helper records through macOS's own
// recorder (macOS 15 and later), which writes the file itself and keeps it
// playable however it ends; this decides everything else. One recording at a
// time. The face draws a bar with the time, Pause and Stop from the state
// told on RECORDING_TOPIC; the launcher service never touches the screen.
//
// The helper notes the pointer, each click and, where the person chose to
// show shortcuts, each shortcut as it records, in a file beside the parts.
// When the recording is kept they are matched to its file, paused time
// taken out, and kept beside it, for the tool that shows them on it.
//
// A pause ends the part being written and a resume starts the next. When the
// recording ends the parts become one file in the capture folder, kept for
// seven days as other captures are, and it goes to What's Next?, where the
// tools that exist trim, compress, make a GIF or transcribe it. It ends by
// itself, and is kept, when what it records goes away, when the disk is
// nearly full, and after three hours.
//
// The capture store lists a recording as pending from before its first
// part is written until it is kept, so nothing of it is swept as a
// leftover. A core that stops closes the helper's stdin, which ends the
// part under way; the next core finishes such a recording at its start,
// once its parts are still. Closing a connection never stops a recording:
// only the person, or one of the reasons above, does.
//
// No Electron import: the helper, the permissions, the disk's free space
// and the clock are passed in, so tests run under plain Node.
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';

import {
  eventsOf,
  type KeysNoted,
  type ReadNotes,
  readNotes,
} from '../../shared/capture/notes';
import {
  diskVerdict,
  elapsedAt,
  MAX_PARTS,
  MAX_RECORDING_MS,
  type PendingRecording,
  RECORD_WORDS,
  RECORDING_TICK_MS,
  type RecordingEnd,
  type RecordingState,
  type RecordOptions,
  type RecordTarget,
  recordOptionsOf,
  recoveryOf,
  roomToStart,
} from '../../shared/capture/recording';
import {
  type Capture,
  type CaptureRecord,
  captureFileName,
  captureOf,
} from '../../shared/capture/types';
import type {
  CaptureShot,
  RecordLine,
  RecordRequest,
} from '../../shared/helper/protocol';
import type { ProbePermission } from '../../shared/launcher/permissionCheck';
import type { HelperError, HelperRun } from '../helper/run';
import type { SendingWatch, WatchListener } from '../helper/watch';
import type { CaptureStore } from './store';

/** Why a recording wasn't started, paused or stopped, in words for the
 *  person. */
export class RecordError extends Error {
  constructor(
    readonly reason: Exclude<
      keyof typeof RECORD_WORDS,
      'ended' | 'nothing' | 'keys'
    >,
  ) {
    super(RECORD_WORDS[reason]);
    this.name = 'RecordError';
  }
}

/** Starts the helper recording; a test's stands in for it. */
export type StartRecording = (
  request: RecordRequest,
  listener: WatchListener<'record-screen'>,
) => SendingWatch<'record-screen'>;

/** A clock that can wait and repeat: what it answers stops it. */
export interface RecordClock {
  now(): number;
  every(ms: number, then: () => void): () => void;
  after(ms: number, then: () => void): () => void;
}

export interface ScreenRecordingsDeps {
  store: Pick<
    CaptureStore,
    | 'folder'
    | 'pending'
    | 'setPending'
    | 'partStem'
    | 'partPath'
    | 'partsOf'
    | 'wholeBytes'
    | 'keepRecording'
    | 'keepPartsApart'
    | 'dropPending'
    | 'recordOptions'
    | 'setRecordOptions'
    | 'notesPath'
    | 'readNotes'
    | 'keepEvents'
  >;
  /** The helper's one-off commands: picking, joining parts, reading a
   *  recording's size and length, and the microphone and camera. */
  helper: HelperRun;
  record: StartRecording;
  /** Whether macOS lets Offlane read the screen. */
  screenRecording: () => boolean;
  /** Asks macOS for Screen Recording; the person answers in System
   *  Settings, so a recording asked for now is still refused. */
  askScreenRecording: () => Promise<void>;
  /** The free space on the disk of `folder`, in bytes; null where it can't
   *  be told. */
  freeBytes: (folder: string) => Promise<number | null>;
  /** Bundle ids whose windows are never in a recording: Offlane's own,
   *  among them the bar. */
  leaveOut: readonly string[];
  /** Whether a picture is being taken: its picking dims the screen too. */
  captureBusy?: () => boolean;
  /** Tells the faces the recording's state. */
  publish: (state: RecordingState) => void;
  /** Told of each recording as it is kept. */
  onKept?: (capture: Capture) => void;
  clock?: RecordClock;
}

const realClock: RecordClock = {
  now: () => Date.now(),
  every: (ms, then) => {
    // A recording's checks never keep the process from ending.
    const timer = setInterval(then, ms);
    timer.unref();
    return () => clearInterval(timer);
  },
  after: (ms, then) => {
    const timer = setTimeout(then, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

/** The recording under way. */
interface Session {
  id: string;
  state: 'starting' | 'recording' | 'paused' | 'saving';
  /** Ends a start under way: the picking, or the wait for macOS. */
  starting: AbortController;
  watch: SendingWatch<'record-screen'> | null;
  pending: PendingRecording | null;
  sound: RecordOptions;
  elapsed: number;
  at: number;
  low: boolean;
  /** Whether the helper notes shortcuts, once it said. */
  keys: KeysNoted | null;
  /** Parts begun: one, and one more with each resume. */
  parts: number;
  /** A pause or resume told to the helper and not yet done. */
  asked: 'pause' | 'resume' | null;
  /** Why it ends, once that is known. */
  why: RecordingEnd | null;
  /** The helper's last word: how long its parts last together. */
  seconds: number | null;
  stopTicks: (() => void) | null;
  /** Settles once it was kept, or found to hold nothing. */
  finished: Promise<Capture | null> | null;
}

export class ScreenRecordings {
  private session: Session | null = null;
  private readonly clock: RecordClock;
  /** The core is stopping: what is under way is finished by the next. */
  private stopped = false;
  private stopRetry: (() => void) | null = null;
  /** Finishing recordings a core before left, once at a time. */
  private recovering: Promise<void> | null = null;

  constructor(private readonly deps: ScreenRecordingsDeps) {
    this.clock = deps.clock ?? realClock;
  }

  /** The state as a face draws it. */
  state(): RecordingState {
    const session = this.session;
    if (!session) return { state: 'idle' };
    if (session.state === 'starting' || session.state === 'saving') {
      return { state: session.state };
    }
    return {
      state: session.state,
      id: session.id,
      elapsed: session.elapsed,
      at: session.at,
      sound: { ...session.sound },
      ...(session.low && { low: true as const }),
      ...(session.keys === 'refused' && { keys: 'refused' as const }),
    };
  }

  private publish(state: RecordingState = this.state()): void {
    try {
      this.deps.publish(state);
    } catch {
      // A face's mistake doesn't change the recording.
    }
  }

  options(): Promise<RecordOptions> {
    return this.deps.store.recordOptions();
  }

  async setOptions(change: Partial<RecordOptions>): Promise<RecordOptions> {
    const now = await this.deps.store.recordOptions();
    return this.deps.store.setRecordOptions(
      recordOptionsOf({ ...now, ...change }),
    );
  }

  // ---- Starting

  /**
   * Starts recording `target`, with the person's own choices of sound
   * where `options` doesn't say. Resolves with the state once macOS is
   * recording, or with null where the person pressed Esc or the start was
   * cancelled; rejects with a RecordError where it can't start.
   */
  async start(
    target: RecordTarget,
    options: Partial<RecordOptions> = {},
    signal?: AbortSignal,
  ): Promise<RecordingState | null> {
    if (this.session || this.deps.captureBusy?.()) {
      throw new RecordError('busy');
    }
    if (this.stopped) throw new RecordError('failed');
    if (!this.deps.screenRecording()) {
      await this.deps.askScreenRecording().catch(() => undefined);
      throw new RecordError('allow');
    }
    const session: Session = {
      id: randomUUID(),
      state: 'starting',
      starting: new AbortController(),
      watch: null,
      pending: null,
      sound: { ...(await this.deps.store.recordOptions()), ...options },
      elapsed: 0,
      at: this.clock.now(),
      low: false,
      keys: null,
      parts: 1,
      asked: null,
      why: null,
      seconds: null,
      stopTicks: null,
      finished: null,
    };
    // Another start may have begun while the choices were read.
    if (this.session) throw new RecordError('busy');
    this.session = session;
    const cancel = () => session.starting.abort();
    if (signal?.aborted) cancel();
    signal?.addEventListener('abort', cancel, { once: true });
    this.publish();
    try {
      const started = await this.starting(session, target);
      if (!started) await this.endStart(session);
      return started ? this.state() : null;
    } catch (error) {
      await this.endStart(session);
      throw error;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }

  /** Ends a start under way, from whichever caller began it. */
  cancel(): boolean {
    if (this.session?.state !== 'starting') return false;
    this.session.starting.abort();
    return true;
  }

  /** A start that didn't come to recording: the helper ends, and whatever
   *  macOS wrote before it was given up is kept as any other recording;
   *  there is usually nothing. */
  private async endStart(session: Session): Promise<void> {
    session.why ??= 'asked';
    await session.watch?.finish();
    if (session.pending && !this.stopped && !session.finished) {
      await this.keep(session.pending, null).catch((error) =>
        console.error('[recording] It couldn’t be kept:', error),
      );
    }
    if (this.session === session) {
      this.session = null;
      this.publish();
    }
  }

  /** Checks, picks and starts the helper; false where it was cancelled. */
  private async starting(
    session: Session,
    target: RecordTarget,
  ): Promise<boolean> {
    const { signal } = session.starting;
    if (session.sound.microphone) await this.allowed('microphone', signal);
    if (session.sound.camera) await this.allowed('camera', signal);
    const folder = await this.deps.store.folder();
    if (!roomToStart(await this.freeBytes(folder))) {
      throw new RecordError('noRoom');
    }
    if (signal.aborted) return false;

    let shot: CaptureShot;
    if (target === 'screen') {
      shot = { kind: 'screen' };
    } else {
      const leaveOut = [...this.deps.leaveOut];
      let answer;
      try {
        answer = await this.deps.helper(
          'capture-pick',
          { mode: target, leaveOut },
          { signal },
        );
      } catch (error) {
        if (signal.aborted) return false;
        throw this.helperError(error);
      }
      const { picked } = answer;
      if (picked === null) return false;
      shot =
        picked.kind === 'window'
          ? { kind: 'window', window: picked.window, shadow: false }
          : { kind: 'area', display: picked.display, rect: picked.rect };
    }
    if (signal.aborted) return false;

    // Listed before the helper can write a part, so none is ever swept.
    session.pending = { id: session.id, at: this.clock.now() };
    await this.deps.store.setPending(session.pending);
    const request: RecordRequest = {
      target: shot,
      parts: await this.deps.store.partStem(session.id),
      leaveOut: [...this.deps.leaveOut],
      systemAudio: session.sound.systemAudio,
      microphone: session.sound.microphone,
      camera: session.sound.camera,
      notes: await this.deps.store.notesPath(session.id),
      // Keys only where the person chose to show shortcuts beforehand.
      keys: session.sound.shortcuts,
    };
    return new Promise<boolean>((resolve, reject) => {
      let waiting = true;
      const settle = (fn: () => void) => {
        if (!waiting) return;
        waiting = false;
        signal.removeEventListener('abort', stop);
        fn();
      };
      const stop = () => settle(() => resolve(false));
      session.watch = this.deps.record(request, {
        onState: (line) => {
          if (line.type === 'recording' && waiting) {
            settle(() => {
              this.began(session, line).then(
                () => resolve(true),
                (error: unknown) => reject(error),
              );
            });
            return;
          }
          this.heard(session, line);
        },
        onEnd: (error) => {
          if (waiting) {
            settle(() => reject(this.helperError(error)));
            return;
          }
          this.ended(session, error);
        },
      });
      if (signal.aborted) stop();
      else signal.addEventListener('abort', stop, { once: true });
    });
  }

  /** macOS is recording: the bar shows, and the disk and length are
   *  watched. */
  private async began(
    session: Session,
    line: Extract<RecordLine, { type: 'recording' }>,
  ): Promise<void> {
    // Ended meanwhile: it is being kept already.
    if (this.session !== session || session.finished) return;
    session.pending = {
      id: session.id,
      at: session.pending?.at ?? this.clock.now(),
      width: line.width,
      height: line.height,
      scale: line.scale,
      ...(line.app !== null && { app: line.app }),
    };
    await this.deps.store.setPending(session.pending);
    session.state = 'recording';
    session.keys = line.keys ?? null;
    session.at = this.clock.now();
    session.stopTicks = this.clock.every(RECORDING_TICK_MS, () => {
      this.tick(session).catch((error) =>
        console.error('[recording] A check failed:', error),
      );
    });
    this.publish();
  }

  /** Asks the helper whether one of the microphone or the camera is
   *  allowed, asking the person through macOS where they never were. */
  private async allowed(
    permission: Extract<ProbePermission, 'microphone' | 'camera'>,
    signal: AbortSignal,
  ): Promise<void> {
    const refused = new RecordError(
      permission === 'microphone' ? 'allowMicrophone' : 'allowCamera',
    );
    try {
      const probe = await this.deps.helper(
        'permission-probe',
        { permission, ask: false },
        { signal },
      );
      if (probe.before === 'granted') return;
      if (probe.before !== 'not-asked') throw refused;
      const asked = await this.deps.helper(
        'permission-probe',
        { permission, ask: true },
        { signal },
      );
      if ((asked.answer ?? asked.after) === 'granted') return;
    } catch (error) {
      if (error instanceof RecordError) throw error;
      throw this.helperError(error);
    }
    throw refused;
  }

  private helperError(error: unknown): RecordError {
    if (error instanceof RecordError) return error;
    const code = (error as Partial<HelperError> | null)?.code;
    if (code === 'unsupported-os') return new RecordError('tooOld');
    if (code === 'not-enabled') return new RecordError('allow');
    return new RecordError('failed');
  }

  private async freeBytes(folder: string): Promise<number | null> {
    try {
      return await this.deps.freeBytes(folder);
    } catch {
      return null;
    }
  }

  // ---- Under way

  /** A line from the helper once recording. */
  private heard(session: Session, line: RecordLine): void {
    if (this.session !== session) return;
    const now = this.clock.now();
    switch (line.type) {
      case 'paused':
        if (session.state !== 'recording') return;
        session.elapsed = elapsedAt(
          { state: 'recording', elapsed: session.elapsed, at: session.at },
          now,
        );
        session.at = now;
        session.state = 'paused';
        session.asked = null;
        this.publish();
        return;
      case 'resumed':
        if (session.state !== 'paused') return;
        session.at = now;
        session.state = 'recording';
        session.asked = null;
        this.publish();
        return;
      case 'stopped':
        session.why ??= line.why;
        session.seconds = line.seconds;
        return;
      default:
        return;
    }
  }

  /** The helper ended without being asked to: the display went, the disk
   *  filled, or it failed. What it wrote is kept. */
  private ended(session: Session, _error: HelperError): void {
    if (this.session !== session || this.stopped) return;
    session.why ??= 'failed';
    this.finish(session).catch((error) =>
      console.error('[recording] It couldn’t be kept:', error),
    );
  }

  /** Every few seconds: the disk, and the length. */
  private async tick(session: Session): Promise<void> {
    if (this.session !== session) return;
    if (session.state !== 'recording' && session.state !== 'paused') return;
    const now = this.clock.now();
    if (
      session.state === 'recording' &&
      elapsedAt(
        { state: 'recording', elapsed: session.elapsed, at: session.at },
        now,
      ) >= MAX_RECORDING_MS
    ) {
      await this.stopping(session, 'long');
      return;
    }
    const verdict = diskVerdict(
      await this.freeBytes(await this.deps.store.folder()),
    );
    // Stopped while the disk was asked.
    if (this.session !== session || session.why !== null) return;
    if (verdict === 'stop') {
      await this.stopping(session, 'disk');
      return;
    }
    const low = verdict === 'low';
    if (low !== session.low) {
      session.low = low;
      this.publish();
    }
  }

  /** Pauses the recording: the part under way ends. */
  pause(): RecordingState {
    const session = this.recording();
    if (session.state === 'paused' || session.asked) return this.state();
    // Each resume starts a part, and parts are counted.
    if (session.parts >= MAX_PARTS) throw new RecordError('pauses');
    if (!session.watch?.send({ do: 'pause' })) throw new RecordError('none');
    session.asked = 'pause';
    return this.state();
  }

  /** Resumes a paused recording, in a new part. */
  resume(): RecordingState {
    const session = this.recording();
    if (session.state === 'recording' || session.asked) return this.state();
    if (!session.watch?.send({ do: 'resume' })) throw new RecordError('none');
    session.asked = 'resume';
    session.parts += 1;
    return this.state();
  }

  /** Pauses a recording, or resumes a paused one. */
  toggle(): RecordingState {
    return this.recording().state === 'paused' ? this.resume() : this.pause();
  }

  private recording(): Session {
    const session = this.session;
    if (session?.state !== 'recording' && session?.state !== 'paused') {
      throw new RecordError('none');
    }
    return session;
  }

  /**
   * Stops the recording and keeps it: resolves with the capture once its
   * parts are one file, or null where nothing was recorded. A recording
   * being started is cancelled instead.
   */
  async stop(): Promise<Capture | null> {
    const session = this.session;
    if (!session) throw new RecordError('none');
    if (session.state === 'starting') {
      session.starting.abort();
      return null;
    }
    return this.stopping(session, 'asked');
  }

  private async stopping(
    session: Session,
    why: RecordingEnd,
  ): Promise<Capture | null> {
    if (session.finished) return session.finished;
    session.why ??= why;
    session.state = 'saving';
    session.stopTicks?.();
    this.publish();
    await session.watch?.finish();
    return this.finish(session);
  }

  // ---- Keeping

  /** Makes the parts one capture, once: the same promise for each who
   *  asks. */
  private finish(session: Session): Promise<Capture | null> {
    session.finished ??= this.finishing(session);
    return session.finished;
  }

  private async finishing(session: Session): Promise<Capture | null> {
    session.stopTicks?.();
    if (session.state !== 'saving') {
      session.state = 'saving';
      this.publish();
    }
    const why = session.why ?? 'failed';
    let capture: Capture | null = null;
    try {
      capture = session.pending
        ? await this.keep(session.pending, session.seconds)
        : null;
    } catch (error) {
      // The pending recording stays listed, so the next start tries again.
      console.error('[recording] It couldn’t be kept:', error);
    }
    if (this.session === session) this.session = null;
    if (this.stopped) return capture;
    this.publish({
      state: 'idle',
      ended: {
        why,
        ...(capture && { capture: capture.id }),
        ...(!capture
          ? { note: RECORD_WORDS.nothing }
          : why !== 'asked' && { note: RECORD_WORDS.ended[why] }),
      },
    });
    return capture;
  }

  /**
   * Keeps a pending recording from its parts: its one part as it is, or
   * its parts joined; each as a capture of its own where they can't be.
   * `seconds` is how long they last, where the helper said. Null where it
   * holds nothing.
   */
  private async keep(
    pending: PendingRecording,
    seconds: number | null,
  ): Promise<Capture | null> {
    const { store } = this.deps;
    const parts = (await store.partsOf(pending.id))
      .filter(({ bytes }) => bytes > 0)
      .map(({ part }) => part);
    const record = (
      size: Size,
      id = pending.id,
      lasts = seconds,
      noted = false,
    ) =>
      ({
        id,
        kind: 'recording',
        width: size.width,
        height: size.height,
        scale: size.scale,
        ...(pending.app && { app: pending.app }),
        at: pending.at,
        ...(lasts !== null && { seconds: lasts }),
        ...(noted && { noted: true as const }),
        file: captureFileName(id, 'recording'),
      }) satisfies CaptureRecord;
    // Read once, for each file made of the parts.
    const notes = await this.notesOf(pending.id);
    const note = (
      id: string,
      kept: readonly number[] | null,
      size: Size,
      lasts: number | null,
    ) => this.keepEvents(notes, id, kept, size, lasts);

    if (parts.length === 0) {
      // Its one part was moved into place, and the core stopped before it
      // was listed: it is whole.
      const file = path.join(
        await store.folder(),
        captureFileName(pending.id, 'recording'),
      );
      if ((await store.wholeBytes(pending.id)) > 0) {
        const probed = await this.probe(file);
        const size = sizeOf(pending) ?? probed;
        if (size) {
          const lasts = seconds ?? probed?.seconds ?? null;
          // Its parts are gone: it was made of all those noted.
          const noted = await note(pending.id, null, size, lasts);
          const kept = record(size, pending.id, lasts, noted);
          await store.keepRecording(kept, null);
          return this.told(kept);
        }
      }
      await store.dropPending(pending.id);
      return null;
    }
    if (parts.length === 1) {
      // Read from the file only where something isn't known.
      const probed =
        sizeOf(pending) && seconds !== null
          ? null
          : await this.probe(store.partPath(pending.id, parts[0]));
      const size = sizeOf(pending) ?? probed;
      if (!size) {
        await store.dropPending(pending.id);
        return null;
      }
      const lasts = seconds ?? probed?.seconds ?? null;
      const noted = await note(pending.id, [parts[0]], size, lasts);
      const kept = record(size, pending.id, lasts, noted);
      await store.keepRecording(kept, parts[0]);
      return this.told(kept);
    }

    const out = path.join(
      await store.folder(),
      captureFileName(pending.id, 'recording'),
    );
    const files = parts.map((part) => store.partPath(pending.id, part));
    const size = sizeOf(pending) ?? (await this.probe(files[0])) ?? null;
    try {
      await rm(out, { force: true });
      const joined = await this.deps.helper(
        'join-recording',
        { parts: files, out },
        seconds !== null ? { inputSeconds: seconds } : {},
      );
      if (size) {
        const noted = await note(pending.id, parts, size, joined.seconds);
        const kept = record(size, pending.id, joined.seconds, noted);
        await store.keepRecording(kept, null);
        return this.told(kept);
      }
    } catch (error) {
      console.error('[recording] Its parts couldn’t be joined:', error);
    }
    await rm(out, { force: true });
    // Never lost: each part is kept as a recording of its own.
    const apart: { record: CaptureRecord; part: number }[] = [];
    for (const part of parts) {
      const probed = await this.probe(store.partPath(pending.id, part));
      const partSize = size ?? probed;
      if (!partSize) continue;
      const id = randomUUID();
      const lasts = probed?.seconds ?? null;
      const noted = await note(id, [part], partSize, lasts);
      apart.push({ record: record(partSize, id, lasts, noted), part });
    }
    await store.keepPartsApart(pending.id, apart);
    const told = apart.map(({ record: one }) => this.told(one));
    return told[told.length - 1] ?? null;
  }

  /** What the helper noted of a recording, read; null where nothing was,
   *  or it can't be read. */
  private async notesOf(id: string): Promise<ReadNotes | null> {
    try {
      const text = await this.deps.store.readNotes(id);
      return text === null ? null : readNotes(text);
    } catch {
      return null;
    }
  }

  /**
   * Keeps the events of a file made of the parts `kept` (all those noted,
   * in order, where null) as `id`'s: true once they are kept. A recording
   * is never lost for its events: where they can't be matched or written,
   * it is kept without them.
   */
  private async keepEvents(
    notes: ReadNotes | null,
    id: string,
    kept: readonly number[] | null,
    size: Size,
    seconds: number | null,
  ): Promise<boolean> {
    if (!notes || seconds === null) return false;
    const events = eventsOf(
      notes,
      kept ?? [...notes.parts.keys()].sort((a, b) => a - b),
      { width: size.width, height: size.height, seconds },
    );
    if (!events) return false;
    try {
      await this.deps.store.keepEvents(id, events);
      return true;
    } catch (error) {
      console.error('[recording] What was noted couldn’t be kept:', error);
      return false;
    }
  }

  /** A recording's size and length, as macOS reads it; null where it
   *  can't. */
  private async probe(
    file: string,
  ): Promise<(Size & { seconds: number }) | null> {
    try {
      const probed = await this.deps.helper('probe-media', { file });
      if (!probed.video) return null;
      return {
        width: probed.video.width,
        height: probed.video.height,
        scale: 1,
        seconds: probed.seconds,
      };
    } catch {
      return null;
    }
  }

  private told(record: CaptureRecord): Capture {
    const capture = captureOf(record);
    try {
      this.deps.onKept?.(capture);
    } catch {
      // A listener's mistake doesn't undo the recording.
    }
    return capture;
  }

  // ---- Starting and stopping the core

  /** Finishes the recordings a core before left: now, and again once
   *  those whose parts may still be being written are still. */
  keepLeftovers(): Promise<void> {
    this.recovering ??= this.recover().finally(() => {
      this.recovering = null;
    });
    return this.recovering;
  }

  private async recover(): Promise<void> {
    let wait: number | null = null;
    for (const pending of await this.deps.store.pending()) {
      if (this.stopped) return;
      if (pending.id === this.session?.id) continue;
      const next = recoveryOf(
        await this.deps.store.partsOf(pending.id),
        this.clock.now(),
      );
      if (next.kind === 'wait') {
        wait = Math.min(wait ?? next.ms, next.ms);
        continue;
      }
      try {
        await this.keep(pending, null);
      } catch (error) {
        console.error('[recording] One left before couldn’t be kept:', error);
      }
    }
    if (wait !== null && !this.stopped) {
      this.stopRetry?.();
      this.stopRetry = this.clock.after(wait + 500, () => {
        this.stopRetry = null;
        this.keepLeftovers().catch((error) =>
          console.error('[recording] One left before remains:', error),
        );
      });
    }
  }

  /**
   * The core is stopping: a start under way is cancelled, and a recording
   * under way ends, its last part written out by the helper as its stdin
   * closes. It stays pending, and the next core keeps it.
   */
  close(): void {
    this.stopped = true;
    this.stopRetry?.();
    this.stopRetry = null;
    const session = this.session;
    if (!session) return;
    session.why ??= 'stopping';
    session.stopTicks?.();
    session.starting.abort();
    void session.watch?.finish();
  }
}

interface Size {
  width: number;
  height: number;
  scale: number;
}

const sizeOf = (pending: PendingRecording): Size | null =>
  pending.width !== undefined &&
  pending.height !== undefined &&
  pending.scale !== undefined
    ? { width: pending.width, height: pending.height, scale: pending.scale }
    : null;
