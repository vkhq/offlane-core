// SPDX-License-Identifier: GPL-3.0-or-later
// Which calendars the Agenda reads: the only thing it keeps on disk, in
// `agenda.json` in the core's data folder, and the only thing that writes
// that file. No event, title or place is ever written here: events are
// read from Calendar each time, and kept only in memory.
//
// No Electron import: tests run it on a temporary folder.
import { readFile } from 'node:fs/promises';

import { checkCalendarChoice } from '../../shared/agenda/checks';
import { writeTextAtomic } from '../files';

/** The calendars chosen, by id; null for every one, as it starts. */
export type CalendarChoice = string[] | null;

/** What the file holds, checked: anything that doesn't fit reads as every
 *  calendar. */
export function readChoice(text: string): CalendarChoice {
  try {
    const raw: unknown = JSON.parse(text);
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return null;
    }
    const chosen = checkCalendarChoice(
      (raw as Record<string, unknown>).calendars,
    );
    return chosen === false ? null : chosen;
  } catch {
    return null;
  }
}

export class AgendaStore {
  private loaded: Promise<CalendarChoice> | null = null;
  /** Writes in the order they were made, one at a time. */
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly file: string) {}

  /** The calendars chosen. A file that can't be read is every calendar. */
  choice(): Promise<CalendarChoice> {
    this.loaded ??= readFile(this.file, 'utf8').then(readChoice, () => null);
    return this.loaded;
  }

  async setChoice(choice: CalendarChoice): Promise<CalendarChoice> {
    const kept = choice === null ? null : [...choice];
    this.loaded = Promise.resolve(kept);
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
