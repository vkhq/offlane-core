// SPDX-License-Identifier: GPL-3.0-or-later
// Permission Check: finds out which process macOS gives each permission to.
// It asks, one at a time, from the core through its native part, then from
// the Mac helper, and keeps a report in the core's data folder as JSON with
// a Markdown file beside it, compared with the one before. While it runs, a
// note away from the panel says which permission is asked, and from which
// process; at the end it says where the report is. Each request is given a
// short limit, so one macOS never answers can't hold the check up.
// Permission Check Results lists the newest report, each row opening its
// Markdown file. Run only by the person, never at start. What is asked,
// skipped and written is decided in shared/launcher/permissionCheck.ts. No
// Electron import: the native part, the helper, the screen, the files and
// the clock are passed in, so unit tests can load it.
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { runHelper } from '../../helper/run';
import type { HelperResults } from '../../../shared/helper/protocol';
import {
  ALL_REASON_KEYS,
  ASK_LIMIT_MS,
  CORE_PROBES,
  doneHud,
  failedHud,
  HELPER_GRACE_MS,
  HELPER_PROBES,
  lacksReason,
  lostSince,
  markdownOf,
  MAX_REPORT_BYTES,
  newestReport,
  outcomeOf,
  PERMISSION_RESULTS_COMMAND,
  type ProbeEntry,
  type ProbePermission,
  type ProbeProcess,
  type ProbeReport,
  type ProbeStatus,
  type ProbeStep,
  readProcess,
  readReasons,
  readReport,
  readStatus,
  reportMarkdown,
  reportNames,
  resultRows,
  savedWords,
  SETTINGS_LIMIT_MS,
  SETTLE_STEP_MS,
  SETTLED_IN_SETTINGS,
  stepHud,
} from '../../../shared/launcher/permissionCheck';
import type { OverlayView } from '../../../shared/launcher/overlay';
import type { RunResult } from '../../../shared/launcher/types';
import type { LauncherView } from '../../../shared/launcher/views';
import type { LauncherNative } from '../../native/launcher';
import type { FoundFile } from '../providers/files';

type ProbeFound = HelperResults['permission-probe'];

/** What Permission Check asks of the Mac helper. Aborting `signal` ends
 *  the request, and its helper with it. */
export interface PermissionHelper {
  probe(
    permission: ProbePermission,
    ask: boolean,
    signal?: AbortSignal,
  ): Promise<ProbeFound>;
}

/** The app's own helper. */
export const appPermissionHelper: PermissionHelper = {
  probe: (permission, ask, signal) =>
    runHelper('permission-probe', { permission, ask }, { signal }),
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
  /** The person's home folder, shown as ~ in where the report is. */
  home?: string | null;
  files?: ReportFiles;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  /** Calls `fn` once `ms` have passed, unless the function it gives back
   *  is called first. It mustn't keep the core up. */
  timer?: (ms: number, fn: () => void) => () => void;
  hidePanel: () => Promise<void>;
  /** Shows a note away from the panel; missing where there is no screen. */
  overlay?: (view: OverlayView) => boolean;
  /** Shows a notification; clicked, it shows `file` in Finder. */
  notify: (title: string, body: string, file?: string) => void;
  push: (view: LauncherView) => RunResult;
  log?: (message: string, error: unknown) => void;
}

/** A timer that doesn't keep the core up. */
const realTimer = (ms: number, fn: () => void) => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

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

  private timer(ms: number, fn: () => void) {
    return (this.deps.timer ?? realTimer)(ms, fn);
  }

  /** Shows how far along the run is. A screen that can't show it doesn't
   *  stop the check. */
  private show(view: OverlayView) {
    try {
      this.deps.overlay?.(view);
    } catch (error) {
      (this.deps.log ?? console.error)(
        '[launcher] Permission Check’s note couldn’t be shown:',
        error,
      );
    }
  }

  /** Whether a check is under way. */
  busy(): boolean {
    return this.running;
  }

  /**
   * The command: the panel goes, so macOS's prompts aren't behind it, and
   * the check runs on, with a note saying what it asks as it goes; a note
   * and a notification say where the report is once it is done. Refused
   * while one runs already.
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
      .then(({ markdown }) => {
        const home = this.deps.home ?? null;
        this.show(doneHud(markdown, home));
        this.deps.notify(
          'Permission Check Done',
          `${savedWords(markdown, home)}. Open ${PERMISSION_RESULTS_COMMAND.title} in the launcher to see what macOS answered.`,
          markdown,
        );
      })
      .catch((error: unknown) => {
        (this.deps.log ?? console.error)(
          '[launcher] Permission Check failed:',
          error,
        );
        this.show(failedHud());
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
    const total = CORE_PROBES.length + HELPER_PROBES.length;
    for (const permission of CORE_PROBES) {
      const step: ProbeStep = {
        permission,
        role: 'core',
        index: entries.length,
        total,
      };
      this.show(stepHud(step));
      entries.push(await this.inCore(step, core, reasons));
    }
    for (const permission of HELPER_PROBES) {
      const step: ProbeStep = {
        permission,
        role: 'helper',
        index: entries.length,
        total,
      };
      this.show(stepHud(step));
      entries.push(await this.inHelper(step, reasons, helper));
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
   *  `most` ms, what is left of the request's limit: whether it changed,
   *  and how long that took or was waited. */
  private async settle(
    from: ProbeStatus,
    read: () => Promise<ProbeStatus | null>,
    most: number,
  ): Promise<{ changed: boolean; ms: number }> {
    const start = this.now();
    while (this.now() - start < most) {
      await this.wait(SETTLE_STEP_MS);
      const now = await read();
      if (now !== null && now !== from) {
        return { changed: true, ms: this.now() - start };
      }
    }
    return { changed: false, ms: this.now() - start };
  }

  /** One permission, asked from the core. */
  private async inCore(
    step: ProbeStep,
    process: ProbeProcess,
    reasons: Set<string> | null,
  ): Promise<ProbeEntry> {
    const { permission } = step;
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
      outcome: null,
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
    let timedOut = answered === 'timeout';
    const answer = answered === 'timeout' ? null : answered;
    if (
      !timedOut &&
      SETTLED_IN_SETTINGS.includes(permission) &&
      before !== 'granted' &&
      answer !== 'granted'
    ) {
      this.show(stepHud({ ...step, settings: true }));
      const settled = await this.settle(
        before,
        async () => this.coreStatus(permission),
        SETTINGS_LIMIT_MS - (this.now() - start),
      );
      timedOut = !settled.changed;
    }
    const after = this.coreStatus(permission);
    return entry({
      before,
      requested: true,
      answer,
      ms: this.now() - start,
      outcome: outcomeOf({ before, answer, after }, timedOut),
      after,
      other: await other(),
    });
  }

  /** Asks the core's native part, and waits for its answer for at most
   *  ASK_LIMIT_MS: 'timeout' if none came by then, null if it couldn't
   *  ask. */
  private askCore(
    native: Pick<LauncherNative, 'probeAsk'>,
    permission: ProbePermission,
  ): Promise<ProbeStatus | 'timeout' | null> {
    return new Promise((resolve) => {
      let settled = false;
      let cancel: (() => void) | null = null;
      const finish = (value: ProbeStatus | 'timeout' | null) => {
        if (settled) return;
        settled = true;
        cancel?.();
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
      // An answer that never comes is noted as none in time, and the check
      // goes on; one that comes later is ignored.
      cancel = this.timer(ASK_LIMIT_MS, () => finish('timeout'));
    });
  }

  /**
   * Asks the helper, which gives up by itself at ASK_LIMIT_MS and says it
   * had no answer. One that hasn't answered a little after that, such as
   * one older than the limit, is ended: 'timeout'. Null if asking failed.
   */
  private async askHelper(
    helper: PermissionHelper,
    permission: ProbePermission,
  ): Promise<ProbeFound | 'timeout' | null> {
    const stop = new AbortController();
    let cancel = () => {};
    const late = new Promise<'timeout'>((resolve) => {
      cancel = this.timer(ASK_LIMIT_MS + HELPER_GRACE_MS, () => {
        // Settled before the helper is ended, so its refusal can't win.
        resolve('timeout');
        stop.abort();
      });
    });
    const asked = helper.probe(permission, true, stop.signal).catch(() => null);
    try {
      return await Promise.race([asked, late]);
    } finally {
      cancel();
    }
  }

  /** One permission, asked from the helper. */
  private async inHelper(
    step: ProbeStep,
    reasons: Set<string> | null,
    helper: PermissionHelper | null,
  ): Promise<ProbeEntry> {
    const { permission } = step;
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
      outcome: null,
      after: 'unknown',
      other: other(),
      ...fields,
    });
    if (!helper) return entry({ skipped: 'unavailable' });
    const ask = !lacksReason(permission, reasons);
    const start = this.now();
    const found = ask
      ? await this.askHelper(helper, permission)
      : await helper.probe(permission, false).catch(() => null);
    if (found === null) {
      return entry({ skipped: ask ? 'failed' : 'no-reason' });
    }
    if (found === 'timeout') {
      // The helper that asked was ended: what it saw is gone, and only
      // the state now can be read, by another.
      return entry({
        requested: true,
        ms: this.now() - start,
        outcome: 'timeout',
        after: (await this.helperStatus(permission, helper)) ?? 'unknown',
      });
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
    let ms = found.ms ?? 0;
    let after = found.after;
    // The helper says it had no answer in time with none.
    let timedOut = found.answer === null;
    if (
      !timedOut &&
      SETTLED_IN_SETTINGS.includes(permission) &&
      found.before !== 'granted' &&
      found.answer !== 'granted'
    ) {
      this.show(stepHud({ ...step, settings: true }));
      const settled = await this.settle(
        found.before,
        () => this.helperStatus(permission, helper),
        SETTINGS_LIMIT_MS - ms,
      );
      ms += settled.ms;
      timedOut = !settled.changed;
      if (settled.changed) {
        after = (await this.helperStatus(permission, helper)) ?? after;
      }
    }
    return entry({
      process,
      before: found.before,
      requested: true,
      answer: found.answer,
      ms,
      outcome: outcomeOf(
        { before: found.before, answer: found.answer, after },
        timedOut,
      ),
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
