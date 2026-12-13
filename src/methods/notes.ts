// SPDX-License-Identifier: GPL-3.0-or-later
// The Notes Folder as methods: the folder chosen and the day's note, choosing
// or turning it off, and adding text to the day's note. Every one needs
// `launcher`, which only Offlane's own app holds and no grant ever may: the
// folder is the person's own files. Every argument is untrusted and checked
// here for its shape, and again by the Notes Folder itself. No Electron
// import.
import { NOTES_LIMITS } from '../../shared/notes/notes';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { NotesFolder } from '../notes/folder';

export type NotesMethodsDeps = {
  notes: Pick<NotesFolder, 'state' | 'choose' | 'add'>;
};

/** A params object's fields; anything else is refused, so a caller can't
 *  hide data in a call. */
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

export function notesMethods(
  deps: NotesMethodsDeps,
): Method<unknown, unknown>[] {
  const { notes } = deps;
  const methods = [
    // The folder chosen, the day's note's name, and why a line can't be
    // added now, if it can't.
    defineMethod({
      name: 'notes.state',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: () => notes.state(),
    }),
    // Chooses the folder and the pattern the day's note is named by; a
    // folder of null turns the Notes Folder off and leaves every note.
    defineMethod({
      name: 'notes.choose',
      scope: 'launcher',
      params: (raw) => {
        const { folder, pattern } = fields(raw, ['folder', 'pattern']);
        if (folder !== null && typeof folder !== 'string') {
          throw new Error('Invalid request');
        }
        if (
          pattern !== undefined &&
          (typeof pattern !== 'string' || pattern.length > NOTES_LIMITS.pattern)
        ) {
          throw new Error('Invalid request');
        }
        return { folder, pattern };
      },
      run: (_ctx, { folder, pattern }) => notes.choose(folder, pattern),
    }),
    // Adds text to the end of the day's note, as one timed line.
    defineMethod({
      name: 'notes.add',
      scope: 'launcher',
      params: (raw) => {
        const { text } = fields(raw, ['text']);
        if (typeof text !== 'string') throw new Error('Invalid request');
        return { text };
      },
      run: async (_ctx, { text }) => ({ added: await notes.add(text) }),
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

export function addNotesMethods(
  registry: Registry,
  deps: NotesMethodsDeps,
): void {
  for (const method of notesMethods(deps)) registry.add(method);
}
