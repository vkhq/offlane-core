// SPDX-License-Identifier: GPL-3.0-or-later
// Permission Check: finds out which process macOS gives each permission to.
// It asks, one at a time, from the core through its native part, then from
// the Mac helper, and keeps a report in the core's data folder as JSON with
// a Markdown file beside it, compared with the one before. Permission Check
// Results lists the newest report, each row opening its Markdown file. Run
// only by the person, never at start. What is asked, skipped and written is
// decided in shared/launcher/permissionCheck.ts. No Electron import: the
// native part, the helper, the files and the clock are passed in, so unit
// tests can load it.
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { runHelper } from '../../helper/run';
import type { HelperResults } from '../../../shared/helper/protocol';
import {
  ALL_REASON_KEYS,
  ASK_LIMIT_MS,
  CORE_PROBES,
  HELPER_PROBES,
  lacksReason,
  lostSince,
  markdownOf,
  MAX_REPORT_BYTES,
  newestReport,
  PERMISSION_RESULTS_COMMAND,
  type ProbeEntry,
  type ProbePermission,
  type ProbeProcess,
  type ProbeReport,
  type ProbeStatus,
  readProcess,
  readReasons,
  readReport,
  readStatus,
  reportMarkdown,
  reportNames,
  resultRows,
  SETTLE_MS,
  SETTLE_STEP_MS,
  SETTLED_IN_SETTINGS,
} from '../../../shared/launcher/permissionCheck';
import type { RunResult } from '../../../shared/launcher/types';
import type { LauncherView } from '../../../shared/launcher/views';
import type { LauncherNative } from '../../native/launcher';
import type { FoundFile } from '../providers/files';

/** What Permission Check asks of the Mac helper. */
export interface PermissionHelper {
  probe(
    permission: ProbePermission,
    ask: boolean,
  ): Promise<HelperResults['permission-probe']>;
}

/** The app's own helper. */
export const appPermissionHelper: PermissionHelper = {
  probe: (permission, ask) =>
    runHelper('permission-probe', { permission, ask }),
};

/** The files a report is kept in. */
export interface ReportFiles {
  list(folder: string): Promise<string[]>;
  /** A file's text, or null if it is missing or larger than `most` bytes. */
  read(file: string, most: number): Promise<string | null>;
  write(file: string, text: string): Promise<void>;
}

const diskFiles: ReportFiles = {
  list: (folder) => readdir(folder).catch(() => []),
  read: async (file, most) => {
    const text = await readFile(file).catch(() => null);
    return text && text.length <= most ? text.toString('utf8') : null;
  },
  write: (file, text) => writeFile(file, text, { mode: 0o600 }),
};

export interface PermissionCheckDeps {
  native: () => Pick<
    LauncherNative,
    'probeProcess' | 'probeReasons' | 'probeStatus' | 'probeAsk'
  > | null;
  helper: () => PermissionHelper | null;
  /** The core's data folder, where reports are kept. */
  folder: string;
  versions: { app: string; core: string };
  /** The core's own process, where the native part can't say. */
  self: { pid: number; path: string };
  files?: ReportFiles;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  hidePanel: () => Promise<void>;
  /** Shows a notification; clicked, it shows `file` in Finder. */
  notify: (title: string, body: string, file?: string) => void;
  push: (view: LauncherView) => RunResult;
  log?: (message: string, error: unknown) => void;
}

/** Where a run's report was written. */
export interface ProbeWritten {
  report: ProbeReport;
  json: string;
  markdown: string;
}

export class PermissionCheck {
  private running = false;
  /** The rows handed to the panel this show, each the report's Markdown. */
  private handed = new Map<string, FoundFile>();

  constructor(private readonly deps: PermissionCheckDeps) {}

  private get files() {
    return this.deps.files ?? diskFiles;
  }

  private now() {
    return (this.deps.now ?? Date.now)();
  }

  private wait(ms: number) {
    return (this.deps.wait ?? ((n) => new Promise((r) => setTimeout(r, n))))(
      ms,
    );
  }

  /** Whether a check is under way. */
  busy(): boolean {
    return this.running;
  }

  /**
   * The command: the panel goes, so macOS's prompts aren't behind it, and
   * the check runs on; a notification says when it is done. Refused while
   * one runs already.
   */
  async start(): Promise<RunResult> {
    if (this.running) {
      return {
        kind: 'done',
        hide: false,
        toast: 'Permission Check is running',
      };
    }
    this.running = true;
    try {
      await this.deps.hidePanel();
    } catch (error) {
      this.running = false;
      throw error;
    }
    this.run()
      .then(({ markdown }) =>
        this.deps.notify(
          'Permission Check Done',
          `Open ${PERMISSION_RESULTS_COMMAND.title} in the launcher to see what macOS answered.`,
          markdown,
        ),
      )
      .catch((error: unknown) => {
        (this.deps.log ?? console.error)(
          '[launcher] Permission Check failed:',
          error,
        );
        this.deps.notify(
          'Permission Check Failed',
          'Its report couldn’t be written.',
        );
      })
      .finally(() => {
        this.running = false;
      });
    return { kind: 'done', hide: true };
  }

  /** Asks for each permission in turn, and writes the report. */
  async run(): Promise<ProbeWritten> {
    const native = this.deps.native();
    const helper = this.deps.helper();
    const startedAt = this.now();
    let reasons: Set<string> | null = null;
    let found: unknown = null;
    try {
      reasons = native?.probeReasons
        ? readReasons(native.probeReasons([...ALL_REASON_KEYS]))
        : null;
      found = native?.probeProcess?.() ?? null;
    } catch (error) {
      (this.deps.log ?? console.error)(
        '[launcher] The core couldn’t be described:',
        error,
      );
    }
    const core = readProcess('core', found);
    core.pid ??= this.deps.self.pid;
    core.path ??= this.deps.self.path;
    const entries: ProbeEntry[] = [];
    for (const permission of CORE_PROBES) {
      entries.push(await this.inCore(permission, core, reasons));
    }
    for (const permission of HELPER_PROBES) {
      entries.push(await this.inHelper(permission, reasons, helper));
    }
    const macos =
      found !== null && typeof found === 'object'
        ? (found as Record<string, unknown>).macos
        : null;
    const at = new Date(startedAt);
    const names = reportNames(at);
    const previousName = newestReport(
      await this.files.list(this.deps.folder),
      names.json,
    );
    const previous = previousName ? await this.readAt(previousName) : null;
    const report: ProbeReport = {
      v: 1,
      at: at.toISOString(),
      versions: {
        ...this.deps.versions,
        macos:
          typeof macos === 'string' && /^\d+(\.\d+){0,2}$/.test(macos)
            ? macos
            : null,
      },
      entries,
      previous: previous?.at ?? null,
      lost: lostSince(previous, entries),
    };
    const json = path.join(this.deps.folder, names.json);
    const markdown = path.join(this.deps.folder, names.markdown);
    await this.files.write(json, `${JSON.stringify(report, null, 2)}\n`);
    await this.files.write(markdown, reportMarkdown(report));
    return { report, json, markdown };
  }

  private async readAt(name: string): Promise<ProbeReport | null> {
    const text = await this.files.read(
      path.join(this.deps.folder, name),
      MAX_REPORT_BYTES,
    );
    if (text === null) return null;
    try {
      return readReport(JSON.parse(text));
    } catch {
      return null;
    }
  }

  /** What the core's native part says of one now; unknown where it can't. */
  private coreStatus(permission: ProbePermission): ProbeStatus {
    try {
      return readStatus(this.deps.native()?.probeStatus?.(permission));
    } catch {
      return 'unknown';
    }
  }

  /** What the helper says of one now, without asking; null where it
   *  can't. */
  private async helperStatus(
    permission: ProbePermission,
    helper: PermissionHelper | null,
  ): Promise<ProbeStatus | null> {
    if (!helper) return null;
    try {
      return (await helper.probe(permission, false)).after;
    } catch {
      return null;
    }
  }

  /** Reads a state again until it differs from `from`, for at most
   *  SETTLE_MS: the time the person took to answer in System Settings, or
   *  null if they didn't. */
  private async settle(
    from: ProbeStatus,
    read: () => Promise<ProbeStatus | null>,
  ): Promise<number | null> {
    const start = this.now();
    while (this.now() - start < SETTLE_MS) {
      await this.wait(SETTLE_STEP_MS);
      const now = await read();
      if (now !== null && now !== from) return this.now() - start;
    }
    return null;
  }

  /** One permission, asked from the core. */
  private async inCore(
    permission: ProbePermission,
    process: ProbeProcess,
    reasons: Set<string> | null,
  ): Promise<ProbeEntry> {
    const native = this.deps.native();
    const helper = this.deps.helper();
    const other = async () => {
      const status = await this.helperStatus(permission, helper);
      return status === null ? null : { role: 'helper' as const, status };
    };
    const entry = (fields: Partial<ProbeEntry>): ProbeEntry => ({
      permission,
      process,
      before: 'unknown',
      requested: false,
      skipped: null,
      answer: null,
      ms: null,
      after: 'unknown',
      other: null,
      ...fields,
    });
    if (!native?.probeStatus || !native.probeAsk) {
      return entry({ skipped: 'unavailable', other: await other() });
    }
    const before = this.coreStatus(permission);
    if (lacksReason(permission, reasons)) {
      return entry({
        before,
        skipped: 'no-reason',
        after: before,
        other: await other(),
      });
    }
    const start = this.now();
    const answered = await this.askCore(native, permission);
    if (answered === null) {
      return entry({
        before,
        skipped: 'failed',
        after: this.coreStatus(permission),
        other: await other(),
      });
    }
    let ms = this.now() - start;
    if (
      SETTLED_IN_SETTINGS.includes(permission) &&
      before !== 'granted' &&
      answered !== 'granted'
    ) {
      const took = await this.settle(before, async () =>
        this.coreStatus(permission),
      );
      if (took !== null) ms += took;
    }
    return entry({
      before,
      requested: true,
      answer: answered,
      ms,
      after: this.coreStatus(permission),
      other: await other(),
    });
  }

  /** Asks the core's native part, and waits for its answer for at most
   *  ASK_LIMIT_MS; null if it couldn't ask. */
  private askCore(
    native: Pick<LauncherNative, 'probeAsk'>,
    permission: ProbePermission,
  ): Promise<ProbeStatus | null> {
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (value: ProbeStatus | null) => {
        if (settled) return;
        settled = true;
        if (timer !== null) clearTimeout(timer);
        resolve(value);
      };
      try {
        const asked = native.probeAsk?.(permission, (answer) =>
          finish(readStatus(answer)),
        );
        if (asked !== true) finish(null);
      } catch {
        finish(null);
      }
      if (settled) return;
      // An answer that never comes leaves it unknown, and the check goes
      // on; the timer doesn't keep the core up.
      timer = setTimeout(() => finish('unknown'), ASK_LIMIT_MS);
      timer.unref?.();
    });
  }

  /** One permission, asked from the helper. */
  private async inHelper(
    permission: ProbePermission,
    reasons: Set<string> | null,
    helper: PermissionHelper | null,
  ): Promise<ProbeEntry> {
    const inCore = CORE_PROBES.includes(permission);
    const other = () =>
      inCore && this.deps.native()?.probeStatus
        ? { role: 'core' as const, status: this.coreStatus(permission) }
        : null;
    const unknown: ProbeProcess = {
      role: 'helper',
      pid: null,
      path: null,
      id: null,
      team: null,
    };
    const entry = (fields: Partial<ProbeEntry>): ProbeEntry => ({
      permission,
      process: unknown,
      before: 'unknown',
      requested: false,
      skipped: null,
      answer: null,
      ms: null,
      after: 'unknown',
      other: other(),
      ...fields,
    });
    if (!helper) return entry({ skipped: 'unavailable' });
    const ask = !lacksReason(permission, reasons);
    let found: HelperResults['permission-probe'];
    try {
      found = await helper.probe(permission, ask);
    } catch {
      return entry({ skipped: ask ? 'failed' : 'no-reason' });
    }
    const process = readProcess('helper', found.process);
    if (!ask) {
      return entry({
        process,
        before: found.before,
        skipped: 'no-reason',
        after: found.after,
      });
    }
    let ms = found.ms;
    let after = found.after;
    if (
      SETTLED_IN_SETTINGS.includes(permission) &&
      found.before !== 'granted' &&
      found.answer !== 'granted'
    ) {
      const took = await this.settle(found.before, () =>
        this.helperStatus(permission, helper),
      );
      if (took !== null) {
        ms = (ms ?? 0) + took;
        after = (await this.helperStatus(permission, helper)) ?? after;
      }
    }
    return entry({
      process,
      before: found.before,
      requested: true,
      answer: found.answer,
      ms,
      after,
      other: other(),
    });
  }

  /** Permission Check Results: the newest report's rows, each opening its
   *  Markdown file, ending with one that opens it by name. */
  async view(): Promise<RunResult> {
    this.handed.clear();
    const name = newestReport(await this.files.list(this.deps.folder));
    const report = name ? await this.readAt(name) : null;
    if (!name || !report) {
      return this.deps.push({
        type: 'list',
        title: PERMISSION_RESULTS_COMMAND.title,
        searchPlaceholder: 'No report yet: run Permission Check first',
        sections: [],
      });
    }
    const file: FoundFile = {
      path: path.join(this.deps.folder, markdownOf(name)),
      mtime: null,
      folder: false,
    };
    const idOf = (index: number) => `file:permission-check-${index}`;
    const rows = resultRows(report, idOf);
    for (const row of rows) this.handed.set(row.id, file);
    const openId = 'file:permission-check-report';
    this.handed.set(openId, file);
    return this.deps.push({
      type: 'list',
      title: PERMISSION_RESULTS_COMMAND.title,
      searchPlaceholder: `Run at ${report.at}`,
      detail: 'side',
      sections: [
        { title: 'Results', items: rows },
        {
          title: 'Report',
          items: [
            {
              id: openId,
              source: 'file',
              title: 'Open Report',
              subtitle: markdownOf(name),
              kind: 'file',
              actions: ['open', 'reveal', 'quick-look', 'copy-path'],
            },
          ],
        },
      ],
    });
  }

  /** Whether a row was handed to the panel this show. */
  has(itemId: string): boolean {
    return this.handed.has(itemId);
  }

  /** The file behind a row handed out this show. */
  lookup(itemId: string): FoundFile | undefined {
    return this.handed.get(itemId);
  }

  /** The panel hid: the rows handed out can't be named again. */
  hidden(): void {
    this.handed.clear();
  }
}
