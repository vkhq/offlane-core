// SPDX-License-Identifier: GPL-3.0-or-later
// Diagnostics and feedback. A diagnostics file is a zip the person can send
// to whoever is helping them: the core's and the app's logs of the last few
// days with everything personal taken out, and a summary of Offlane, the
// Mac and its permissions. It is saved where the person keeps downloads and
// shown in Finder; nothing is sent anywhere. Feedback opens an email,
// already written, in the person's own email app.
//
// No Electron import: the folders, the facts and what opens things are
// passed in, so tests give their own.
import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import path from 'node:path';

import { brand } from '../../shared/brand';
import {
  type Feedback,
  feedbackBody,
  feedbackLink,
} from '../../shared/diagnostics/feedback';
import { redactLog } from '../../shared/diagnostics/redact';
import {
  DIAGNOSTICS_MS,
  type DiagnosticsFacts,
  diagnosticsName,
  isLogName,
  LOGS_FOLDER,
  recentEntries,
  SUMMARY_NAME,
  summaryText,
  versionsLine,
} from '../../shared/diagnostics/report';
import { zip, type ZipEntry } from './zip';

/** No more of one log than this is read: its newest end. The core's own
 *  are a quarter of it at most. */
export const LOG_READ_BYTES = 4 * 1024 * 1024;
/** No more logs than this go in, however many the folder holds. */
export const MOST_LOGS = 40;
/** How many names are tried for the file when one is taken. */
const NAME_TRIES = 20;

export interface DiagnosticsDeps {
  /** The logs folder the core and the app write to. */
  logs: string;
  /** Where the file is saved: the person's Downloads folder. */
  folder: () => string;
  /** Offlane, this Mac and its permissions, as they are now. */
  facts: () => DiagnosticsFacts;
  /** Names that give the person away: their account's, their Mac's. */
  names: () => readonly string[];
  /** Has macOS open something: `['-R', file]` shows a file in Finder, and
   *  a link alone opens it in its app. Rejects if it couldn't. */
  open: (args: string[]) => Promise<void>;
  now?: () => Date;
}

/** Something the person can be told went wrong; never a path. */
export class DiagnosticsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DiagnosticsError';
  }
}

/** A file that was made: where, and what it is called. */
export interface MadeDiagnostics {
  file: string;
  name: string;
}

export class Diagnostics {
  private readonly now: () => Date;

  constructor(private readonly deps: DiagnosticsDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * The newest end of one log, or null if it isn't a plain file: a link in
   * the logs folder is never followed, so nothing outside it can be drawn
   * into the file.
   */
  private async read(
    name: string,
  ): Promise<{ text: string; changed: number } | null> {
    let handle;
    try {
      handle = await open(
        path.join(this.deps.logs, name),
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      const stats = await handle.stat();
      if (!stats.isFile()) return null;
      const length = Math.min(stats.size, LOG_READ_BYTES);
      const bytes = Buffer.alloc(length);
      await handle.read(bytes, 0, length, stats.size - length);
      let text = bytes.toString('utf8');
      // Cut into mid-line, the first line is part of one: it goes.
      if (length < stats.size) text = text.slice(text.indexOf('\n') + 1);
      return { text, changed: stats.mtimeMs };
    } catch {
      return null;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  /** The logs' recent entries, redacted, as the zip's files. */
  private async logEntries(since: number): Promise<ZipEntry[]> {
    let names: string[];
    try {
      names = await readdir(this.deps.logs);
    } catch {
      // No logs folder yet: a summary alone still says something.
      return [];
    }
    const hide = { names: this.deps.names() };
    const entries: ZipEntry[] = [];
    for (const name of names.filter(isLogName).sort().slice(0, MOST_LOGS)) {
      const log = await this.read(name);
      if (!log) continue;
      const recent = recentEntries(log.text, since, log.changed >= since);
      if (recent.trim() === '') continue;
      entries.push({
        name: `${LOGS_FOLDER}/${name}`,
        data: Buffer.from(redactLog(recent, hide)),
      });
    }
    return entries;
  }

  /** Makes the file and saves it, for the person alone to read. */
  async make(): Promise<MadeDiagnostics> {
    const now = this.now();
    const logs = await this.logEntries(now.getTime() - DIAGNOSTICS_MS);
    const summary = summaryText(
      this.deps.facts(),
      now,
      logs.map((entry) => path.basename(entry.name)),
    );
    const bytes = zip(
      [{ name: SUMMARY_NAME, data: Buffer.from(summary) }, ...logs],
      now,
    );
    const folder = this.deps.folder();
    for (let again = 0; again < NAME_TRIES; again += 1) {
      const name = diagnosticsName(now, again);
      const file = path.join(folder, name);
      let handle;
      try {
        // Never over a file that is there, and never through a link.
        handle = await open(file, 'wx', 0o600);
        await handle.writeFile(bytes);
        return { file, name };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        break;
      } finally {
        await handle?.close().catch(() => {});
      }
    }
    throw new DiagnosticsError(
      'The diagnostics file couldn’t be saved in Downloads.',
    );
  }

  /** Makes the file and shows it in Finder, selected. It answers the
   *  file's name alone. */
  async send(): Promise<{ name: string }> {
    const made = await this.make();
    try {
      await this.deps.open(['-R', made.file]);
    } catch {
      throw new DiagnosticsError(
        `Finder couldn’t show the diagnostics file. It is in Downloads, as “${made.name}”.`,
      );
    }
    return { name: made.name };
  }

  /**
   * Opens the feedback as an email in the person's email app. With
   * diagnostics, the file is made and shown in Finder first, and the email
   * asks for it to be attached: a link can't attach a file itself.
   */
  async feedback(feedback: Feedback): Promise<{ name: string | null }> {
    const name = feedback.diagnostics ? (await this.send()).name : null;
    const body = feedbackBody(feedback, versionsLine(this.deps.facts()), name);
    try {
      await this.deps.open([feedbackLink(body)]);
    } catch {
      throw new DiagnosticsError(
        `Your email app couldn’t be opened. Write to ${brand.supportEmail} instead.`,
      );
    }
    return { name };
  }
}
