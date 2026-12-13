// SPDX-License-Identifier: GPL-3.0-or-later
// Change Its Date: a list for one file, offering to set when it was last
// changed to now, or to the day typed, each asked twice with both dates
// said, and only for a press in the panel. The date a file had before its
// first change is kept until the panel hides, so Put It Back sets it again
// exactly. Only a file's own date is changed, through the file system's
// own call; never a folder's, nor anything inside one. Reading and setting
// are passed in, with no default, so a test never touches a real file it
// didn't make. No Electron import, so unit tests load it.
import type { RunResult } from '../../../shared/launcher/types';
import { dateAsk, momentOnDay } from '../../../shared/system/fileDate';
import { lastPart } from '../../../shared/system/terminalHere';
import {
  type ListRead,
  type ListRow,
  note,
  type ReadList,
} from '../system/readList';

/** What is known of a file's date. */
export interface FileDateState {
  /** When it was last changed, in milliseconds. */
  changed: number;
  /** Whether it is a file, rather than a folder or a link. */
  file: boolean;
}

export interface FileDatesDeps {
  /** A file's date now; it rejects where the file isn't there. */
  read: (path: string) => Promise<FileDateState>;
  /** Sets when a file was last changed. No default: a test must give a
   *  fake. */
  set: (path: string, at: number) => Promise<void>;
  now: () => number;
  timeZone: () => string;
  locale: () => string;
  /** A moment as the person reads dates and times. */
  show: (at: number) => string;
  list: Pick<ReadList, 'open' | 'refresh' | 'clear'>;
}

export class FileDates {
  /** Each file's date before its first change this show. */
  private readonly kept = new Map<string, number>();

  constructor(private readonly deps: FileDatesDeps) {}

  /** Opens the list for a file, with the day typed, if any. */
  open(path: string, day?: string): RunResult {
    const name = lastPart(path);
    return this.deps.list.open(
      {
        title: `Change ${name}’s Date`,
        label: '',
        reading: 'Reading its date…',
        failed: 'Its date couldn’t be read',
      },
      () => this.read(path, name, day),
    );
  }

  private async read(
    path: string,
    name: string,
    day: string | undefined,
  ): Promise<ListRead> {
    const { changed, file } = await this.deps.read(path);
    if (!file) {
      return { sections: [], empty: 'Only a file’s date can be changed' };
    }
    const { show } = this.deps;
    /** A row that sets the date to `to`, shown as it is when read; `at`
     *  says when it is set to once pressed. */
    const row = (
      title: string,
      to: number,
      action: 'run' | 'undo',
      offer: string,
      at: () => number = () => to,
    ): ListRow => ({
      title,
      subtitle: `${show(changed)} → ${show(to)}`,
      offers: [
        {
          action,
          title: offer,
          asks: dateAsk(show(to)),
          run: () => this.change(path, name, at()),
        },
      ],
    });
    const rows: ListRow[] = [];
    const old = this.kept.get(path);
    if (old !== undefined && old !== changed) {
      rows.push(row('Put It Back', old, 'undo', 'Put It Back'));
    }
    const now = this.deps.now();
    // The day asked for comes before now: ↵ acts on the first row.
    if (day !== undefined) {
      const at = momentOnDay(
        day,
        changed,
        now,
        this.deps.timeZone(),
        this.deps.locale(),
      );
      if (at !== null)
        rows.push(row(show(at), at, 'run', `Set to ${show(at)}`));
    }
    // Now is when the second press comes.
    rows.push(row('Now', now, 'run', 'Set to Now', this.deps.now));
    return {
      sections: [{ title: `${name}, Last Changed ${show(changed)}`, rows }],
      empty: 'Its date couldn’t be read',
    };
  }

  /** Sets a file's date, keeping the one it had first, and shows the list
   *  again. */
  private async change(
    path: string,
    name: string,
    at: number,
  ): Promise<RunResult> {
    try {
      const before = await this.deps.read(path);
      if (!before.file) return note('Only a file’s date can be changed', true);
      if (!this.kept.has(path)) this.kept.set(path, before.changed);
      await this.deps.set(path, at);
    } catch (error) {
      console.error('[launcher] A file’s date couldn’t be changed:', error);
      return note('Its date couldn’t be changed', true);
    }
    await this.deps.list.refresh();
    return note(`${name} now says it was changed ${this.deps.show(at)}`);
  }

  /** The panel has hidden: what was kept goes, and no row runs again. */
  clear(): void {
    this.kept.clear();
    this.deps.list.clear();
  }
}
