// Recordings made in the app's window, as methods: written a piece at a time
// as they are made, so a crash doesn't lose one, and kept by the caller that
// started it, which alone can add to it, finish it or throw it away (see
// tools/recordings.ts). A finished one is registered like a dropped file and
// named by a token from then on. Recording is the app's alone: a grant holds
// none of these scopes, so an AI app can never start a silent recorder.
//
// In the app's own process a piece is its bytes. Over the socket, where a
// client sends only JSON, it is the same bytes written as base64, at most
// RECORDING_PIECE_BYTES of them to a call, so a piece always fits in one
// message.
//
// No Electron import: what needs the app is passed in.
import type { SavedFile } from '../../shared/types';
import type { Registry } from '../api/registry';
import type { Recordings } from '../tools/recordings';
import { checkJobId } from './jobs';

export type RecordingMethodsDeps = {
  recordings: Pick<
    Recordings,
    'begin' | 'append' | 'finish' | 'discard' | 'leftover'
  >;
  /** Registers a file like a dropped one, so it is named by a token. */
  saveFile: (
    file: string,
    info: { name: string; size: number; type: string },
  ) => SavedFile;
  /** Why the Mac's own sound can't be recorded here, or null when it can
   *  (see shared/media/recordInputs.ts). */
  systemAudioReason?: () => string | null;
};

const fields = (raw: unknown): Record<string, unknown> =>
  typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};

const byId = (raw: unknown) => ({ id: checkJobId(fields(raw).id) });

/**
 * The most bytes one piece may carry over the socket: half a megabyte,
 * whose base64 fits well inside a message. A whole number of samples, so a
 * client that cuts a longer piece at this size never splits one.
 */
export const RECORDING_PIECE_BYTES = 512 * 1024;

/** The longest base64 a piece of RECORDING_PIECE_BYTES is written as. */
const MAX_PIECE_TEXT = Math.ceil(RECORDING_PIECE_BYTES / 3) * 4;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** A piece's bytes, as the page sends them, or as base64 over the socket;
 *  anything else is refused. */
export function pieceBytes(data: unknown): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (data instanceof Uint8Array) return data;
  if (
    typeof data === 'string' &&
    data.length <= MAX_PIECE_TEXT &&
    data.length % 4 === 0 &&
    BASE64.test(data)
  ) {
    return new Uint8Array(Buffer.from(data, 'base64'));
  }
  throw new Error('Invalid recording');
}

/** Adds the recordings' methods to `registry`. */
export function addRecordingMethods(
  registry: Registry,
  deps: RecordingMethodsDeps,
) {
  const { recordings } = deps;

  registry.add({
    name: 'recordings.begin',
    scope: 'files.tokens',
    params: (raw) => {
      const { type } = fields(raw);
      if (typeof type !== 'string' || type.length > 128) {
        throw new Error('Invalid recording');
      }
      return type;
    },
    run: (ctx, type): string => recordings.begin(ctx.owner, type),
  });

  registry.add({
    name: 'recordings.append',
    scope: 'files.tokens',
    params: (raw) => {
      const { id, data } = fields(raw);
      return { id: checkJobId(id), bytes: pieceBytes(data) };
    },
    run: (ctx, { id, bytes }) => {
      recordings.append(ctx.owner, id, bytes);
    },
  });

  registry.add({
    name: 'recordings.finish',
    scope: 'files.tokens',
    params: byId,
    run: (ctx, { id }): SavedFile => {
      const saved = recordings.finish(ctx.owner, id);
      // Registered like a dropped file, so a run takes it by its token.
      return deps.saveFile(saved.path, {
        name: saved.name,
        size: saved.size,
        type: saved.type,
      });
    },
  });

  registry.add({
    name: 'recordings.discard',
    scope: 'files.tokens',
    params: byId,
    run: (ctx, { id }) => recordings.discard(ctx.owner, id),
  });

  registry.add({
    name: 'recordings.leftover',
    scope: 'files.tokens',
    params: () => undefined,
    run: (ctx) => recordings.leftover(ctx.owner),
  });

  // What this Mac can record, which is no secret: the same for anyone.
  registry.add({
    name: 'recordings.systemAudio',
    scope: 'catalog.read',
    params: () => undefined,
    run: (): string | null => deps.systemAudioReason?.() ?? null,
  });
}
