// SPDX-License-Identifier: GPL-3.0-or-later
// The Recordings Library as methods (see recordings/library.ts). Listing,
// renaming and editing recordings, and keeping a take, need `files.tokens`:
// a recording is the person's own voice, handed on to a player or a tool by
// a token, and no AI app holds that scope. Which folder the library is, and
// which microphone was used last, are settings, so they need `settings`;
// the folder is changed only by Offlane's own app, after the person chose it
// in a dialog, and only to an existing folder of the person's own.
//
// A recording is named by an id the list gave, never by a path, and no
// answer holds one but the settings' own.
//
// No Electron import: what needs the app is passed in.
import { statSync } from 'node:fs';
import path from 'node:path';

import {
  type LibraryPage,
  type LibraryRecording,
  type Microphone,
  LIBRARY_PAGE,
  MAX_LIBRARY_PAGE,
  MAX_TITLE,
} from '../../shared/recordings/library';
import type { SavedFile } from '../../shared/types';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import {
  type LibraryState,
  type RecordingsLibrary,
  checkMicrophone,
} from '../recordings/library';
import type { Recordings } from '../tools/recordings';
import { checkJobId } from './jobs';
import { type FolderStat, downloadDirProblem } from './settings';

export type RecordingsLibraryMethodsDeps = {
  library: Pick<
    RecordingsLibrary,
    | 'state'
    | 'setFolder'
    | 'setMicrophone'
    | 'list'
    | 'fileOf'
    | 'rename'
    | 'trim'
    | 'cutOut'
    | 'split'
    | 'keep'
    | 'waveform'
  >;
  /** The recorder's takes: one is finished as it is kept. */
  recordings: Pick<Recordings, 'finish'>;
  /** Registers a file like a dropped one, so it is named by a token. */
  saveFile: (
    file: string,
    info: { name: string; size: number; type: string },
  ) => SavedFile;
  /** The person's own user id; the process's unless given. */
  uid?: number;
  /** What a path is on disk, or null when nothing is there. */
  stat?: (file: string) => FolderStat | null;
};

/** The tool a recording is sent to, to be written down as text. */
export const TRANSCRIBE_TOOL = 'transcribe';

/** The most peaks a recording's waveform is asked for in: more than any
 *  screen has points across, and well inside one message. */
export const MAX_LIBRARY_PEAKS = 4000;

/** What keeping a take answers: the recording it became, or, where it
 *  couldn't be made, the take itself, so that it isn't lost, and why. */
export type KeptTake =
  | { kept: true; recording: LibraryRecording }
  | { kept: false; take: SavedFile; problem: string };

/** A recording handed to the Transcribe tool: which tool, and the file. */
export type TranscribeRequest = { tool: string; file: SavedFile };

const statFolder = (file: string): FolderStat | null => {
  try {
    return statSync(file);
  } catch {
    return null;
  }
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

const byId = (raw: unknown) => ({ id: checkJobId(fields(raw, ['id']).id) });

/** A moment in a recording, in seconds: no longer than a day. */
function checkTime(value: unknown): number {
  if (typeof value !== 'number' || !(value >= 0 && value <= 86_400)) {
    throw new Error('Invalid request');
  }
  return value;
}

const byRange = (raw: unknown) => {
  const { id, start, end } = fields(raw, ['id', 'start', 'end']);
  return { id: checkJobId(id), start: checkTime(start), end: checkTime(end) };
};

export function recordingsLibraryMethods(
  deps: RecordingsLibraryMethodsDeps,
): Method<unknown, unknown>[] {
  const { library } = deps;
  const stat = deps.stat ?? statFolder;
  const uid = () => deps.uid ?? process.getuid?.() ?? -1;

  /** A recording as a saved file, for the player and the tools. */
  const saved = async (id: string): Promise<SavedFile> => {
    const file = await library.fileOf(id);
    return deps.saveFile(file.path, {
      name: file.name,
      size: file.size,
      type: 'audio/mp4',
    });
  };

  const methods = [
    defineMethod({
      name: 'recordingsLibrary.state',
      scope: 'settings',
      params: (raw) => void fields(raw, []),
      run: (): LibraryState => library.state(),
    }),
    defineMethod({
      name: 'recordingsLibrary.setFolder',
      scope: 'settings',
      params: (raw) => {
        const { folder } = fields(raw, ['folder']);
        if (
          typeof folder !== 'string' ||
          folder.length > 4096 ||
          !path.isAbsolute(folder)
        ) {
          throw new Error('Invalid folder');
        }
        return { folder: path.normalize(folder) };
      },
      run: (ctx, { folder }): LibraryState => {
        // Only Offlane's own app shows the dialog a folder comes from.
        if (ctx.principal.kind !== 'app') {
          throw new Error('Only Offlane can choose the recordings folder.');
        }
        const problem = downloadDirProblem(stat(folder), uid());
        if (problem) throw new Error(problem);
        return library.setFolder(folder);
      },
    }),
    defineMethod({
      name: 'recordingsLibrary.setMicrophone',
      scope: 'settings',
      params: (raw): { microphone: Microphone | null } => ({
        microphone: checkMicrophone(fields(raw, ['microphone']).microphone),
      }),
      run: (_ctx, { microphone }): LibraryState =>
        library.setMicrophone(microphone),
    }),
    // A page of the list: it grows with what the folder holds.
    defineMethod({
      name: 'recordingsLibrary.list',
      scope: 'files.tokens',
      params: (raw) => {
        const { cursor = null, limit = LIBRARY_PAGE } = fields(raw, [
          'cursor',
          'limit',
        ]);
        if (
          (cursor !== null &&
            (typeof cursor !== 'string' || cursor.length > 400)) ||
          !Number.isSafeInteger(limit) ||
          (limit as number) < 1 ||
          (limit as number) > MAX_LIBRARY_PAGE
        ) {
          throw new Error('Invalid request');
        }
        return { cursor, limit: limit as number };
      },
      run: (_ctx, { cursor, limit }): Promise<LibraryPage> =>
        library.list(cursor, limit),
    }),
    // The recording as a saved file: what plays it, and any tool (Trim
    // Audio among them), takes it by this token.
    defineMethod({
      name: 'recordingsLibrary.file',
      scope: 'files.tokens',
      params: byId,
      run: (_ctx, { id }): Promise<SavedFile> => saved(id),
    }),
    defineMethod({
      name: 'recordingsLibrary.waveform',
      scope: 'files.tokens',
      params: (raw) => {
        const { id, count } = fields(raw, ['id', 'count']);
        if (
          !Number.isSafeInteger(count) ||
          (count as number) < 1 ||
          (count as number) > MAX_LIBRARY_PEAKS
        ) {
          throw new Error('Invalid request');
        }
        return { id: checkJobId(id), count: count as number };
      },
      run: (_ctx, { id, count }): Promise<number[] | null> =>
        library.waveform(id, count),
    }),
    defineMethod({
      name: 'recordingsLibrary.rename',
      scope: 'files.tokens',
      params: (raw) => {
        const { id, title } = fields(raw, ['id', 'title']);
        // Longer than a title may be is still told so in words.
        if (typeof title !== 'string' || title.length > MAX_TITLE * 4) {
          throw new Error('Invalid request');
        }
        return { id: checkJobId(id), title };
      },
      run: (_ctx, { id, title }): Promise<LibraryRecording> =>
        library.rename(id, title),
    }),
    defineMethod({
      name: 'recordingsLibrary.trim',
      scope: 'files.tokens',
      params: byRange,
      run: (ctx, { id, start, end }): Promise<LibraryRecording[]> =>
        library.trim(id, start, end, ctx.signal),
    }),
    defineMethod({
      name: 'recordingsLibrary.cutOut',
      scope: 'files.tokens',
      params: byRange,
      run: (ctx, { id, start, end }): Promise<LibraryRecording[]> =>
        library.cutOut(id, start, end, ctx.signal),
    }),
    defineMethod({
      name: 'recordingsLibrary.split',
      scope: 'files.tokens',
      params: (raw) => {
        const { id, at } = fields(raw, ['id', 'at']);
        return { id: checkJobId(id), at: checkTime(at) };
      },
      run: (ctx, { id, at }): Promise<LibraryRecording[]> =>
        library.split(id, at, ctx.signal),
    }),
    // Finishes a take the caller was recording and keeps it in the library.
    // A take that can't be made into a recording is handed back as a saved
    // file, as finishing it alone would: what was recorded is never lost.
    defineMethod({
      name: 'recordingsLibrary.keep',
      scope: 'files.tokens',
      params: byId,
      run: async (ctx, { id }): Promise<KeptTake> => {
        // Before the take is finished, so that one can't be finished into
        // a library with no folder.
        if (!library.state().folder) {
          throw new Error('Choose a folder for your recordings.');
        }
        const take = deps.recordings.finish(ctx.owner, id);
        try {
          const recording = await library.keep(take, ctx.signal);
          return { kept: true, recording };
        } catch (error) {
          return {
            kept: false,
            take: deps.saveFile(take.path, {
              name: take.name,
              size: take.size,
              type: take.type,
            }),
            problem:
              error instanceof Error && error.message !== 'Cancelled'
                ? error.message
                : 'The recording wasn’t added to the library.',
          };
        }
      },
    }),
    // Transcribe: the recording, for the Transcribe tool's page to open
    // with. The face opens it; nothing runs until the person says so there.
    defineMethod({
      name: 'recordingsLibrary.transcribe',
      scope: 'files.tokens',
      params: byId,
      run: async (_ctx, { id }): Promise<TranscribeRequest> => ({
        tool: TRANSCRIBE_TOOL,
        file: await saved(id),
      }),
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

/** Adds the Recordings Library's methods to `registry`. */
export function addRecordingsLibraryMethods(
  registry: Registry,
  deps: RecordingsLibraryMethodsDeps,
): void {
  for (const method of recordingsLibraryMethods(deps)) registry.add(method);
}
