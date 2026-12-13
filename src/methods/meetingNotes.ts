// SPDX-License-Identifier: GPL-3.0-or-later
// Make Notes as methods (see meetings/notes.ts), and the reminder to tell
// others they are being recorded.
//
// Notes are made from a meeting's transcript, which is private, so every
// method needs a scope no grant ever holds: `settings` to turn Make Notes
// on or off, `launcher` to make notes and use them, as Quick Add, the Notes
// Folder and Pad need it too, and `files.tokens` for the reminder, as
// recording a meeting does. An AI app can't make notes, read them, or turn
// any of it on.
//
// What each refuses: a params object with any field it doesn't name; a
// recording, notes or point not named as the library and these notes name
// them; making notes while Make Notes is off, while other notes are being
// made, or where there is no transcript or no engine; using notes that
// were forgotten. Nothing goes to Reminders, the Notes Folder or Pad but by
// the method the app sends as the person chooses it.
//
// No Electron import.
import type {
  MeetingNotes,
  MeetingNotesState,
  RecordingReminder,
} from '../../shared/meetings/notes';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { MeetingNotesMaker } from '../meetings/notes';
import { checkJobId } from './jobs';

export type MeetingNotesMethodsDeps = {
  notes: Pick<
    MeetingNotesMaker,
    | 'state'
    | 'set'
    | 'make'
    | 'get'
    | 'remind'
    | 'addToFolder'
    | 'openInPad'
    | 'recordingReminder'
    | 'recordingReminderSeen'
  >;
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

const NOTES_ID = /^[0-9a-f]{32}$/;

/** Notes, by the id they were made with. */
function notesId(value: unknown): string {
  if (typeof value !== 'string' || !NOTES_ID.test(value)) {
    throw new Error('Invalid request');
  }
  return value;
}

/** A point of the notes, by its number. */
function pointId(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > 1000
  ) {
    throw new Error('Invalid request');
  }
  return value;
}

export function meetingNotesMethods(
  deps: MeetingNotesMethodsDeps,
): Method<unknown, unknown>[] {
  const { notes } = deps;
  const methods = [
    // Whether it is on, the engine it would use, why it can't now, and
    // notes being made.
    defineMethod({
      name: 'meetingNotes.state',
      scope: 'launcher',
      params: (raw) => void fields(raw, []),
      run: (): Promise<MeetingNotesState> => notes.state(),
    }),
    // Off, notes being made stop and every set made is forgotten.
    defineMethod({
      name: 'meetingNotes.set',
      scope: 'settings',
      params: (raw) => {
        const { on } = fields(raw, ['on']);
        if (typeof on !== 'boolean') throw new Error('Invalid request');
        return { on };
      },
      run: (_ctx, { on }): Promise<MeetingNotesState> => notes.set(on),
    }),
    // Makes notes from a recording in the library, by its id. Cancelling
    // the call stops them.
    defineMethod({
      name: 'meetingNotes.make',
      scope: 'launcher',
      params: (raw) => {
        const { recording } = fields(raw, ['recording']);
        return { recording: checkJobId(recording) };
      },
      run: (ctx, { recording }): Promise<MeetingNotes> =>
        notes.make(recording, ctx.signal),
    }),
    // Notes made earlier, while they are kept.
    defineMethod({
      name: 'meetingNotes.get',
      scope: 'launcher',
      params: (raw) => ({ notes: notesId(fields(raw, ['notes']).notes) }),
      run: (_ctx, { notes: id }): MeetingNotes => notes.get(id),
    }),
    // Makes one point a reminder, as the person chose it. A first reminder
    // asks macOS for Reminders.
    defineMethod({
      name: 'meetingNotes.remind',
      scope: 'launcher',
      params: (raw) => {
        const given = fields(raw, ['notes', 'point']);
        return { notes: notesId(given.notes), point: pointId(given.point) };
      },
      run: async (ctx, { notes: id, point }) => ({
        added: await notes.remind(id, point, ctx.signal),
      }),
    }),
    // Adds the notes to the day's note in the Notes Folder.
    defineMethod({
      name: 'meetingNotes.addToFolder',
      scope: 'launcher',
      params: (raw) => ({ notes: notesId(fields(raw, ['notes']).notes) }),
      run: async (_ctx, { notes: id }) => ({
        added: await notes.addToFolder(id),
      }),
    }),
    // Opens the notes as a new page of Pad.
    defineMethod({
      name: 'meetingNotes.openInPad',
      scope: 'launcher',
      params: (raw) => ({ notes: notesId(fields(raw, ['notes']).notes) }),
      run: (_ctx, { notes: id }) => notes.openInPad(id),
    }),
    // The reminder to tell others they are being recorded, asked for before
    // a meeting is recorded, and whether it is still to be shown.
    defineMethod({
      name: 'meetings.recordingReminder',
      scope: 'files.tokens',
      params: (raw) => void fields(raw, []),
      run: (): Promise<RecordingReminder> => notes.recordingReminder(),
    }),
    // The reminder was shown, and isn't shown again.
    defineMethod({
      name: 'meetings.recordingReminderSeen',
      scope: 'files.tokens',
      params: (raw) => void fields(raw, []),
      run: (): Promise<RecordingReminder> => notes.recordingReminderSeen(),
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

/** Adds Make Notes' methods to `registry`. */
export function addMeetingNotesMethods(
  registry: Registry,
  deps: MeetingNotesMethodsDeps,
): void {
  for (const method of meetingNotesMethods(deps)) registry.add(method);
}
