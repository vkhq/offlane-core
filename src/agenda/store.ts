// SPDX-License-Identifier: GPL-3.0-or-later
// Which calendars the Agenda reads: the only thing it keeps on disk, in
// `agenda.json` in the core's data folder, and the only thing that writes
// that file. No event, title or place is ever written here: events are
// read from Calendar each time, and kept only in memory.
//
// No Electron import: tests run it on a temporary folder.
import { checkCalendarChoice } from '../../shared/agenda/checks';
import { writeTextAtomic } from '../files';
import { openKept } from '../storage/kept';
import { lastWrite } from '../storage/lastWrites';

/** The calendars chosen, by id; null for every one, as it starts. */
export type CalendarChoice = string[] | null;

/** What the file holds, checked: anything that doesn't fit reads as every
 *  calendar. */
export function readChoice(text: string): CalendarChoice {
  try {
    return choiceOf(JSON.parse(text));
  } catch {
    return null;
  }
}

/** What a file's contents hold, checked, as readChoice. */
function choiceOf(raw: unknown): CalendarChoice {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const chosen = checkCalendarChoice(
    (raw as Record<string, unknown>).calendars,
  );
  return chosen === false ? null : chosen;
}

export class AgendaStore {
  private loaded: Promise<CalendarChoice> | null = null;
  /** Writes in the order they were made, one at a time. */
  private writing: Promise<void> = Promise.resolve();
  /** Set when the file is to be left as it is: a newer Offlane's, or one
   *  the disk refused. Choices are then kept for this run only. */
  private held = false;

  constructor(private readonly file: string) {}

  /** The calendars chosen. A file that can't be read is every calendar, and
   *  is set aside. */
  choice(): Promise<CalendarChoice> {
    this.loaded ??= openKept(this.file, { marker: 'v' }).then((opened) => {
      if (opened.state === 'held') this.held = true;
      return opened.state === 'read' ? choiceOf(opened.value) : null;
    });
    return this.loaded;
  }

  /** Resolves once every change asked for is written, as the core quits. */
  written(): Promise<void> {
    return lastWrite(() => this.writing);
  }

  async setChoice(choice: CalendarChoice): Promise<CalendarChoice> {
    // Read first, so a file to be left as it is is known to be one.
    await this.choice();
    const kept = choice === null ? null : [...choice];
    this.loaded = Promise.resolve(kept);
    if (this.held) return kept;
    const text = `${JSON.stringify({ v: 1, calendars: kept })}\n`;
    const write = this.writing.then(() => writeTextAtomic(this.file, text));
    // The next write waits for this one whether or not it worked.
    this.writing = write.catch(() => {});
    try {
      await write;
    } catch (error) {
      // What is on disk is read again, rather than a choice not kept.
      this.loaded = null;
      throw error;
    }
    return kept;
  }
}
