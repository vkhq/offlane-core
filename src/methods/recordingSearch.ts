// SPDX-License-Identifier: GPL-3.0-or-later
// Search Recordings' settings as methods (see recordings/saidIndex.ts):
// whether the words of recordings are searched, whether recordings with no
// transcript are transcribed for it, and which recordings are left out.
// All of it is a setting, so it needs `settings`, which no AI app holds;
// the words themselves are searched only in the launcher, and no method
// hands them out.
//
// A recording is left out by the id the Recordings Library lists it by, a
// transcribed file by its run's id in History; one left out is put back by
// the id the list of those left out gave. No answer holds a path.
//
// No Electron import.
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { RecordingsLibrary } from '../recordings/library';
import type {
  LeftOut,
  SaidIndex,
  SaidSettings,
  SaidState,
} from '../recordings/saidIndex';
import { RecordingSources } from '../recordings/saidSources';
import { checkJobId } from './jobs';

export type RecordingSearchMethodsDeps = {
  index: Pick<SaidIndex, 'state' | 'set' | 'leaveOut' | 'leftOut' | 'putBack'>;
  library: Pick<RecordingsLibrary, 'fileOf'>;
};

/** A params object's fields; anything else, or a field not among `names`,
 *  is refused, so a caller can't hide data in a call. */
function fields(raw: unknown, names: readonly string[]) {
  const given = raw ?? {};
  if (typeof given !== 'object' || Array.isArray(given)) {
    throw new Error('Invalid request');
  }
  if (Object.keys(given).some((key) => !names.includes(key))) {
    throw new Error('Invalid request');
  }
  return given as Record<string, unknown>;
}

const isSwitch = (value: unknown) =>
  value === undefined || typeof value === 'boolean';

/** What is left out: a recording of the library, or a run in History;
 *  exactly one of them. */
type Which = { recording?: string; job?: string };

export function recordingSearchMethods(
  deps: RecordingSearchMethodsDeps,
): Method<unknown, unknown>[] {
  const { index } = deps;
  const methods = [
    defineMethod({
      name: 'recordingSearch.state',
      scope: 'settings',
      params: (raw) => void fields(raw, []),
      run: (): Promise<SaidState> => index.state(),
    }),
    // Off, every word kept is deleted from the disk.
    defineMethod({
      name: 'recordingSearch.set',
      scope: 'settings',
      params: (raw): Partial<SaidSettings> => {
        const { on, transcribe } = fields(raw, ['on', 'transcribe']);
        if (!isSwitch(on) || !isSwitch(transcribe)) {
          throw new Error('Invalid request');
        }
        return {
          ...(on !== undefined && { on: on as boolean }),
          ...(transcribe !== undefined && {
            transcribe: transcribe as boolean,
          }),
        };
      },
      run: (_ctx, change): Promise<SaidState> => index.set(change),
    }),
    // A recording's words are deleted from the disk, and it isn't searched
    // again until it is put back.
    defineMethod({
      name: 'recordingSearch.leaveOut',
      scope: 'settings',
      params: (raw): Which => {
        const given = fields(raw, ['recording', 'job']);
        if ((given.recording === undefined) === (given.job === undefined)) {
          throw new Error('Invalid request');
        }
        return given.recording !== undefined
          ? { recording: checkJobId(given.recording) }
          : { job: checkJobId(given.job) };
      },
      run: async (_ctx, which): Promise<{ leftOut: boolean }> => {
        const key =
          which.recording !== undefined
            ? RecordingSources.libraryKey(
                (await deps.library.fileOf(which.recording)).name,
              )
            : RecordingSources.historyKey(which.job ?? '');
        return { leftOut: await index.leaveOut(key) };
      },
    }),
    defineMethod({
      name: 'recordingSearch.leftOut',
      scope: 'settings',
      params: (raw) => void fields(raw, []),
      run: async (): Promise<{ leftOut: LeftOut[] }> => ({
        leftOut: await index.leftOut(),
      }),
    }),
    defineMethod({
      name: 'recordingSearch.putBack',
      scope: 'settings',
      params: (raw) => {
        const { id } = fields(raw, ['id']);
        if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) {
          throw new Error('Invalid request');
        }
        return { id };
      },
      run: async (_ctx, { id }): Promise<{ putBack: boolean }> => ({
        putBack: await index.putBack(id),
      }),
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

/** Adds Search Recordings' methods to `registry`. */
export function addRecordingSearchMethods(
  registry: Registry,
  deps: RecordingSearchMethodsDeps,
): void {
  for (const method of recordingSearchMethods(deps)) registry.add(method);
}
