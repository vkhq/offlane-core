// SPDX-License-Identifier: GPL-3.0-or-later
// Make Notes: once a meeting is kept, its transcript is read and the model
// on this Mac writes a short summary, what was decided and what is to be
// done, each point tied to the moment it was said. It uses the engines
// Summarize has (macOS's own model, or Qwen3.5 4B downloaded) and nothing
// else: no other service, and nothing leaves the Mac.
//
// It reads something private, so it is off until the person turns it on,
// and turning it off forgets every set of notes made. Notes are kept in
// memory only, a few at a time, while the core runs; nothing goes anywhere
// unless the person chooses it: a point becomes a reminder through Quick
// Add, the notes go to the day's note through the Notes Folder, or to a
// page of Pad, each only when asked. The rules (what the model is told,
// how its answer is checked) are pure, in shared/meetings/notes.ts.
//
// This class alone writes its small settings file, which also says whether
// the reminder to tell others they are being recorded has been seen.
//
// No Electron import: the library, the engines, Quick Add, the Notes
// Folder and Pad are passed in, so the tests run it with fakes.
import { randomBytes } from 'node:crypto';
import path from 'node:path';

import {
  type EngineOffer,
  engineDefinition,
  firstEngine,
} from '../../shared/engines';
import {
  type AnsweredPoint,
  groundJoined,
  groundPoints,
  JOIN_INSTRUCTIONS,
  leftOutNote,
  MEETING_NOTES_LIMITS,
  type MeetingNotes,
  type MeetingNotesSettings,
  type MeetingNotesState,
  mergePoints,
  MODEL_NOTE,
  NOTES_ANSWER_TOKENS,
  NOTES_TEMPERATURE,
  NOTES_WORDS,
  type NotePoint,
  type NotePointKind,
  type NotesLine,
  type NotesProblem,
  notesForFolder,
  notesLines,
  notesMarkdown,
  PART_INSTRUCTIONS,
  pointOf,
  pointsPrompt,
  RECORDING_REMINDER,
  type RecordingReminder,
  readAnswer,
  readMeetingNotesSettings,
  reminderNote,
  transcriptPrompt,
  withoutRepeats,
} from '../../shared/meetings/notes';
import { titleOf } from '../../shared/recordings/library';
import {
  estimateTokens,
  groupsOf,
  textBudget,
  tokensPerChar,
} from '../../shared/text/chunks';
import { decodeText } from '../../shared/textResult';
import { MAX_QUICK_ADD } from '../../shared/agenda/quickAdd';
import type { QuickAdd, QuickAdded, QuickAddNotes } from '../agenda/quickAdd';
import { readOwnFile, writeTextAtomic } from '../files';
import { HelperError } from '../helper/run';
import type { NotesFolder } from '../notes/folder';
import type { RecordingsLibrary } from '../recordings/library';
import { openKept } from '../storage/kept';
import { lastWrite } from '../storage/lastWrites';

/** The model engines, as the core's engines offer them. */
export interface NotesEngines {
  /** The engines that could write notes, on this Mac now. */
  offers(): EngineOffer[];
  generate(
    id: string,
    input: {
      instructions: string;
      prompt: string;
      maxTokens: number;
      temperature: number;
    },
    signal: AbortSignal,
  ): Promise<{ text: string }>;
  countTokens(
    id: string,
    text: string,
    signal: AbortSignal,
  ): Promise<{ tokens: number }>;
}

export interface MeetingNotesDeps {
  /** Make Notes' own settings file. */
  file: string;
  library: Pick<RecordingsLibrary, 'fileOf'>;
  /** Null where there are none, as in the tests' hidden mode. */
  engines: NotesEngines | null;
  quickAdd: Pick<QuickAdd, 'add'>;
  folder: Pick<NotesFolder, 'add'>;
  /** Pad's pages, while the launcher has them. */
  pad: () => QuickAddNotes | null;
  now?: () => number;
  log?: (message: string) => void;
}

/** Why notes couldn't be made or used, in words for the person. */
export class MeetingNotesError extends Error {
  constructor(readonly reason: NotesProblem) {
    super(NOTES_WORDS[reason]);
    this.name = 'MeetingNotesError';
  }
}

/** How many tokens a model reads and writes in one request, for an engine
 *  that doesn't say: the smallest any has. */
const DEFAULT_WINDOW = 4096;

/** Tokens a character of the instructions is taken to be: they are
 *  English, which no tokenizer cuts finer than this. */
const INSTRUCTION_PER_CHAR = 1 / 3;

/** The fewest tokens of transcript a request is sent: a smaller budget
 *  would be an engine too small to take notes with. */
const LEAST_BUDGET = 256;

/** How much of the transcript is counted in tokens, to know how many
 *  tokens a character is: enough to stand for the whole, and quick. */
const SAMPLE_CHARS = 20_000;

/** How many times a part too long for the model is cut in two. */
const MOST_CUTS = 3;

/** What a request gave: points, or why it gave none. */
type Answer = AnsweredPoint[] | 'declined' | 'unreadable' | 'too-long';

type Draft = Omit<NotePoint, 'id'>;

/** Notes being made: of which recording, how far, and how to stop. */
type Making = {
  recording: string;
  done: number;
  total: number;
  stop: AbortController;
};

const describe = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export class MeetingNotesMaker {
  private settings: MeetingNotesSettings = readMeetingNotesSettings(null);
  private loaded: Promise<void> | null = null;
  private writing: Promise<void> = Promise.resolve();
  /** Notes made, newest last, while the core runs. */
  private readonly kept = new Map<string, MeetingNotes>();
  /** Notes being made now, if any. */
  private making: Making | null = null;
  /** Set when the file is to be left as it is: a newer Offlane's, or one
   *  the disk refused. What is chosen is then kept for this run only. */
  private held = false;
  private readonly now: () => number;

  constructor(private readonly deps: MeetingNotesDeps) {
    this.now = deps.now ?? Date.now;
  }

  private log(message: string): void {
    (this.deps.log ?? console.warn)(`[meeting notes] ${message}`);
  }

  private load(): Promise<void> {
    // A file that can't be read is set aside, and one to be left as it is
    // is never written: either way, what starts is the defaults.
    this.loaded ??= openKept(this.deps.file, { marker: 'v' }).then((opened) => {
      if (opened.state === 'held') this.held = true;
      try {
        this.settings = readMeetingNotesSettings(
          opened.state === 'read' ? opened.value : null,
        );
      } catch {
        this.settings = readMeetingNotesSettings(null);
      }
    });
    return this.loaded;
  }

  private async save(next: MeetingNotesSettings): Promise<void> {
    const text = `${JSON.stringify(next)}\n`;
    const write = this.writing.then(() =>
      this.held ? undefined : writeTextAtomic(this.deps.file, text),
    );
    // The next write waits for this one whether or not it worked.
    this.writing = write.catch(() => {});
    await write;
    this.settings = next;
  }

  /** Resolves once every change asked for is written, as the core quits. */
  written(): Promise<void> {
    return lastWrite(() => this.writing);
  }

  /** The engine notes would be written by now; null for none. */
  private engine(): EngineOffer | null {
    if (!this.deps.engines) return null;
    try {
      return firstEngine(this.deps.engines.offers());
    } catch (error) {
      this.log(`The engines couldn’t be listed: ${describe(error)}`);
      return null;
    }
  }

  async state(): Promise<MeetingNotesState> {
    await this.load();
    const engine = this.engine();
    const ready = engine?.ready === true;
    let problem: string | null = null;
    if (!this.settings.on) problem = NOTES_WORDS.off;
    else if (!ready) problem = engine?.reason?.words ?? NOTES_WORDS.noEngine;
    const making = this.making;
    return {
      on: this.settings.on,
      engine: ready && engine ? engine.name : null,
      problem,
      making: making && {
        recording: making.recording,
        done: making.done,
        total: making.total,
      },
    };
  }

  /** Turns Make Notes on or off. Off, notes being made stop, and every set
   *  made is forgotten. */
  async set(on: boolean): Promise<MeetingNotesState> {
    await this.load();
    await this.save({ ...this.settings, on });
    if (!on) {
      this.making?.stop.abort();
      this.kept.clear();
    }
    return this.state();
  }

  /** The reminder to tell others they are being recorded, and whether it
   *  is still to be shown. */
  async recordingReminder(): Promise<RecordingReminder> {
    await this.load();
    return { show: !this.settings.reminded, ...RECORDING_REMINDER };
  }

  /** The reminder was shown: it isn't shown again. */
  async recordingReminderSeen(): Promise<RecordingReminder> {
    await this.load();
    if (!this.settings.reminded) {
      await this.save({ ...this.settings, reminded: true });
    }
    return this.recordingReminder();
  }

  /** A recording's kept transcript, beside it in the library. */
  private async transcriptOf(file: {
    path: string;
    name: string;
  }): Promise<string> {
    const text = path.join(
      path.dirname(file.path),
      `${titleOf(file.name)}.txt`,
    );
    // Only a file of its own, checked and read through one handle so a
    // link can't be put in its place between the two. Said without Node's
    // own words, which name the path.
    const bytes = await readOwnFile(text, {
      max: MEETING_NOTES_LIMITS.transcriptBytes,
    });
    const read = bytes && decodeText(bytes);
    if (!read) throw new MeetingNotesError('noTranscript');
    return read;
  }

  /**
   * Makes notes from the recording the library names `recording`, with the
   * model on this Mac. Refused while Make Notes is off, while other notes
   * are being made, and where there is no transcript or no engine. The
   * notes are kept, a few at a time, for the person to use.
   */
  async make(recording: string, signal: AbortSignal): Promise<MeetingNotes> {
    await this.load();
    if (!this.settings.on) throw new MeetingNotesError('off');
    if (this.making) throw new MeetingNotesError('busy');
    const engines = this.deps.engines;
    const engine = this.engine();
    if (!engines || !engine?.ready) {
      if (engine?.reason?.words) throw new Error(engine.reason.words);
      throw new MeetingNotesError('noEngine');
    }
    const stop = new AbortController();
    const making = { recording, done: 0, total: 1, stop };
    this.making = making;
    const cancel = () => stop.abort();
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) stop.abort();
    try {
      const file = await this.deps.library.fileOf(recording);
      const lines = notesLines(await this.transcriptOf(file));
      if (lines.length === 0) throw new MeetingNotesError('nothingSaid');
      const notes = await this.write(
        engines,
        engine,
        lines,
        making,
        titleOf(file.name),
        recording,
      );
      if (stop.signal.aborted) throw new MeetingNotesError('cancelled');
      // Turned off while they were made: they are not kept.
      if (!this.settings.on) throw new MeetingNotesError('off');
      this.kept.set(notes.id, notes);
      while (this.kept.size > MEETING_NOTES_LIMITS.kept) {
        const oldest = this.kept.keys().next().value;
        if (oldest === undefined) break;
        this.kept.delete(oldest);
      }
      return notes;
    } finally {
      signal.removeEventListener('abort', cancel);
      if (this.making === making) this.making = null;
    }
  }

  private async write(
    engines: NotesEngines,
    engine: EngineOffer,
    lines: NotesLine[],
    making: Making,
    title: string,
    recording: string,
  ): Promise<MeetingNotes> {
    const { signal } = making.stop;
    const engineSaid = (error: unknown): Error => {
      if (signal.aborted) return new MeetingNotesError('cancelled');
      if (error instanceof HelperError) {
        if (error.code === 'cancelled') {
          return new MeetingNotesError('cancelled');
        }
        if (engine.reason?.words) return new Error(engine.reason.words);
        if (
          error.code === 'not-enabled' ||
          error.code === 'not-eligible' ||
          error.code === 'model-not-ready' ||
          error.code === 'unsupported-os'
        ) {
          return new MeetingNotesError('noEngine');
        }
      }
      this.log(`The model stopped: ${describe(error)}`);
      return new MeetingNotesError('failed');
    };

    // How many tokens a character of this transcript is, from a count of
    // its start.
    const sample = transcriptPrompt(lines).slice(0, SAMPLE_CHARS);
    let perChar;
    try {
      const counted = await engines.countTokens(engine.id, sample, signal);
      perChar = tokensPerChar(counted.tokens, sample.length);
    } catch (error) {
      throw engineSaid(error);
    }
    const window =
      engineDefinition('model', engine.id)?.window ?? DEFAULT_WINDOW;
    const told = estimateTokens(
      `${PART_INSTRUCTIONS}${JOIN_INSTRUCTIONS}`,
      INSTRUCTION_PER_CHAR,
    );
    const budget = Math.max(
      LEAST_BUDGET,
      textBudget(window, told, NOTES_ANSWER_TOKENS),
    );
    const sizes = lines.map((line) =>
      estimateTokens(`[${line.n}] ${line.text}`, perChar),
    );
    const groups = groupsOf(sizes, budget, 1).map((group) =>
      group.map((index) => lines[index]),
    );
    if (groups.length > MEETING_NOTES_LIMITS.parts) {
      throw new MeetingNotesError('tooLong');
    }
    making.total = groups.length + (groups.length > 1 ? 1 : 0);

    const ask = async (
      instructions: string,
      prompt: string,
      kinds: readonly NotePointKind[],
    ): Promise<Answer> => {
      if (signal.aborted) throw new MeetingNotesError('cancelled');
      // A model may slip once out of the shape asked for: it is asked
      // again once before the part is given up on.
      for (let tries = 0; tries < 2; tries++) {
        let text;
        try {
          ({ text } = await engines.generate(
            engine.id,
            {
              instructions,
              prompt,
              maxTokens: NOTES_ANSWER_TOKENS,
              temperature: NOTES_TEMPERATURE,
            },
            signal,
          ));
        } catch (error) {
          if (error instanceof HelperError && !signal.aborted) {
            if (error.code === 'refused-by-model') return 'declined';
            if (error.code === 'too-long') return 'too-long';
          }
          throw engineSaid(error);
        }
        const points = readAnswer(text, kinds);
        if (points) return points;
      }
      return 'unreadable';
    };

    const drafts: Draft[] = [];
    let dropped = 0;
    let skipped = 0;
    let declined = 0;
    let unreadable = 0;
    // A part too long for the model, for all the count, is cut in two.
    const part = async (group: NotesLine[], cuts: number): Promise<void> => {
      const answer = await ask(PART_INSTRUCTIONS, transcriptPrompt(group), [
        'summary',
        'decision',
        'action',
      ]);
      if (answer === 'too-long' && cuts < MOST_CUTS && group.length > 1) {
        const half = Math.ceil(group.length / 2);
        await part(group.slice(0, half), cuts + 1);
        await part(group.slice(half), cuts + 1);
        return;
      }
      if (typeof answer === 'string') {
        skipped += 1;
        if (answer === 'declined') declined += 1;
        else unreadable += 1;
        return;
      }
      const grounded = groundPoints(answer, group);
      drafts.push(...grounded.points);
      dropped += grounded.dropped;
    };
    for (const group of groups) {
      await part(group, 0);
      making.done += 1;
    }

    const ofKind = (kind: NotePointKind) =>
      drafts.filter((point) => point.kind === kind);
    let summary = mergePoints(ofKind('summary'), Number.MAX_SAFE_INTEGER);
    if (groups.length > 1 && summary.length > MEETING_NOTES_LIMITS.summary) {
      summary = await this.join(summary, ask, budget, perChar, (more) => {
        dropped += more;
      });
    }
    making.done = making.total;
    // Every one found, so that what doesn't fit is said and not dropped
    // unseen: the last decisions of a long meeting are often the ones wanted.
    const allActions = mergePoints(ofKind('action'), Number.MAX_SAFE_INTEGER);
    const allDecisions = withoutRepeats(
      mergePoints(ofKind('decision'), Number.MAX_SAFE_INTEGER),
      allActions,
    );
    const decisions = allDecisions.slice(0, MEETING_NOTES_LIMITS.decisions);
    const actions = allActions.slice(0, MEETING_NOTES_LIMITS.actions);
    const over =
      allDecisions.length -
      decisions.length +
      (allActions.length - actions.length);
    summary = summary.slice(0, MEETING_NOTES_LIMITS.summary);

    if (summary.length + decisions.length + actions.length === 0) {
      if (skipped >= groups.length) {
        throw new MeetingNotesError(
          declined >= unreadable ? 'declined' : 'unreadable',
        );
      }
      throw new MeetingNotesError('nothingFound');
    }

    let id = 0;
    const numbered = (points: Draft[]): NotePoint[] =>
      points.map((point) => ({ ...point, id: ++id }));
    const body = {
      title,
      summary: numbered(summary),
      decisions: numbered(decisions),
      actions: numbered(actions),
      note: [MODEL_NOTE, leftOutNote(dropped, skipped, over)]
        .filter((one): one is string => one !== null)
        .join(' '),
    };
    return {
      id: randomBytes(16).toString('hex'),
      recording,
      made: this.now(),
      engine: engine.name,
      ...body,
      markdown: notesMarkdown(body),
    };
  }

  /** The parts' summary points joined into a few for the whole meeting,
   *  in as many rounds as fit; where the model can't, the first are kept. */
  private async join(
    points: Draft[],
    ask: (
      instructions: string,
      prompt: string,
      kinds: readonly NotePointKind[],
    ) => Promise<Answer>,
    budget: number,
    perChar: number,
    droppedMore: (count: number) => void,
  ): Promise<Draft[]> {
    let current = points;
    for (let round = 0; round < 4; round++) {
      if (current.length <= MEETING_NOTES_LIMITS.summary) return current;
      const sizes = current.map((point) =>
        estimateTokens(`[000] ${point.text}`, perChar),
      );
      const groups = groupsOf(sizes, budget, 1);
      const next: Draft[] = [];
      for (const group of groups) {
        const from = group.map((index) => current[index]);
        const answer = await ask(
          JOIN_INSTRUCTIONS,
          pointsPrompt(from.map((point) => point.text)),
          ['summary'],
        );
        if (typeof answer === 'string') {
          next.push(...from.slice(0, 2));
          continue;
        }
        const grounded = groundJoined(answer, from);
        droppedMore(grounded.dropped);
        next.push(
          ...(grounded.points.length > 0 ? grounded.points : from.slice(0, 2)),
        );
      }
      const joined = mergePoints(next, Number.MAX_SAFE_INTEGER);
      // A round that joined nothing won't join more in another.
      if (joined.length >= current.length) break;
      current = joined;
    }
    return current.slice(0, MEETING_NOTES_LIMITS.summary);
  }

  /** Notes made, by their id. */
  private notes(id: string): MeetingNotes {
    const notes = this.kept.get(id);
    if (!notes) throw new MeetingNotesError('gone');
    return notes;
  }

  /** Notes made earlier, while they are still kept. */
  get(id: string): MeetingNotes {
    return this.notes(id);
  }

  /** Makes the point numbered `point` a reminder, through Quick Add, with
   *  where it was said beside it. Reminders may be asked for the first
   *  time. */
  async remind(
    id: string,
    point: number,
    signal?: AbortSignal,
  ): Promise<QuickAdded> {
    const notes = this.notes(id);
    const chosen = pointOf(notes, point);
    if (!chosen) throw new MeetingNotesError('noPoint');
    // Cut by characters, then by UTF-16 units, as Quick Add counts them.
    const text = Array.from(chosen.text)
      .slice(0, MAX_QUICK_ADD)
      .join('')
      .slice(0, MAX_QUICK_ADD);
    return this.deps.quickAdd.add(
      text,
      'reminder',
      { text: reminderNote(notes.title, chosen.at), link: null },
      signal,
    );
  }

  /** Adds the notes to the day's note in the Notes Folder. */
  async addToFolder(id: string): ReturnType<NotesFolder['add']> {
    return this.deps.folder.add(notesForFolder(this.notes(id)));
  }

  /** Opens the notes as a new page of Pad. */
  async openInPad(id: string): Promise<{ page: string }> {
    const notes = this.notes(id);
    const pad = this.deps.pad();
    if (!pad) throw new MeetingNotesError('noPad');
    const { id: page } = await pad.create({
      title: `Notes: ${notes.title}`,
      text: notes.markdown,
    });
    return { page };
  }

  /** The core is stopping: notes being made stop. */
  stop(): void {
    this.making?.stop.abort();
  }
}
