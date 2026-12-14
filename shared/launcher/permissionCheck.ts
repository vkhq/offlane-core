// SPDX-License-Identifier: GPL-3.0-or-later
// Permission Check: a launcher command that finds out which process macOS
// gives each permission to, the core or the Mac helper. It asks, one at a
// time, for each permission the core may need from the core itself, then
// for those and the rest from the helper, and writes down for each what was
// seen: the process, the state before, whether it was asked, the answer,
// how long that took, the state after, and what the other process sees then.
// A report is kept as JSON with a readable Markdown file beside it, and is
// compared with the one before. What is asked, what is skipped, how answers
// are read, what the person sees while it runs and what the report says
// are decided here. No Electron, Node or React.
import { MAX_OVERLAY_LINE, type OverlayView } from './overlay';
import type { LauncherItem } from './types';

export const PERMISSION_CHECK_COMMAND = {
  id: 'command:permission-check',
  title: 'Permission Check',
  keywords: [
    'permissions',
    'privacy',
    'accessibility',
    'camera',
    'microphone',
    'screen recording',
    'probe',
  ],
} as const;

export const PERMISSION_RESULTS_COMMAND = {
  id: 'command:permission-check-results',
  title: 'Permission Check Results',
  keywords: ['permissions', 'privacy', 'report', 'probe'],
} as const;

export const PERMISSION_CHECK_COMMANDS = [
  PERMISSION_CHECK_COMMAND,
  PERMISSION_RESULTS_COMMAND,
] as const;

/** Each permission the check knows: those it asks for, and those it once
 *  asked for, which reports already kept may still hold. */
export type ProbePermission =
  | 'accessibility'
  | 'input-monitoring'
  | 'screen-recording'
  | 'camera'
  | 'microphone'
  | 'calendar'
  | 'contacts'
  | 'location'
  | 'speech-recognition'
  | 'system-audio';

/** Those asked from the core, through its native part, in this order. */
export const CORE_PROBES: readonly ProbePermission[] = [
  'accessibility',
  'input-monitoring',
  'screen-recording',
  'camera',
  'microphone',
];

/**
 * Those asked from the helper, after the core's, in this order. Only those
 * something in Offlane uses are asked for, so no one is asked for access
 * for nothing: Calendar for the agenda, Location for travel times.
 */
export const HELPER_PROBES: readonly ProbePermission[] = [
  ...CORE_PROBES,
  'calendar',
  'location',
  'system-audio',
];

/**
 * Every permission a report may hold. Contacts and Speech Recognition are
 * no longer asked for, as nothing in Offlane uses either, but reports
 * kept from before hold them, and are still read whole.
 */
export const PROBE_PERMISSIONS: readonly ProbePermission[] = [
  ...HELPER_PROBES,
  'contacts',
  'speech-recognition',
];

export const isProbePermission = (value: unknown): value is ProbePermission =>
  PROBE_PERMISSIONS.includes(value as ProbePermission);

/** What each is called in the report. */
export const PROBE_TITLES: Record<ProbePermission, string> = {
  accessibility: 'Accessibility',
  'input-monitoring': 'Input Monitoring',
  'screen-recording': 'Screen Recording',
  camera: 'Camera',
  microphone: 'Microphone',
  calendar: 'Calendar',
  contacts: 'Contacts',
  location: 'Location',
  'speech-recognition': 'Speech Recognition',
  'system-audio': 'System Audio Recording',
};

/**
 * The reason strings the app's Info.plist must hold before macOS may be
 * asked: any one of those listed will do. macOS ends a process that asks
 * for one of these without its reason, so such a request is never made.
 * Those with none are asked in System Settings, which needs no reason.
 */
export const REASON_KEYS: Record<ProbePermission, readonly string[]> = {
  accessibility: [],
  'input-monitoring': [],
  'screen-recording': [],
  camera: ['NSCameraUsageDescription'],
  microphone: ['NSMicrophoneUsageDescription'],
  calendar: ['NSCalendarsFullAccessUsageDescription'],
  contacts: ['NSContactsUsageDescription'],
  location: [
    'NSLocationUsageDescription',
    'NSLocationWhenInUseUsageDescription',
  ],
  'speech-recognition': ['NSSpeechRecognitionUsageDescription'],
  'system-audio': ['NSAudioCaptureUsageDescription'],
};

/** Every reason key the check looks for, for the native part to read:
 *  those of the permissions it asks for. */
export const ALL_REASON_KEYS: readonly string[] = [
  ...new Set(HELPER_PROBES.flatMap((permission) => REASON_KEYS[permission])),
];

/**
 * Whether the app lacks the reason a permission needs. `present` is the
 * keys its Info.plist holds, or null where that couldn't be read: then
 * every permission that needs one is taken to lack it, as asking anyway
 * could end the process.
 */
export function lacksReason(
  permission: ProbePermission,
  present: ReadonlySet<string> | null,
): boolean {
  const keys = REASON_KEYS[permission];
  if (keys.length === 0) return false;
  return present === null || !keys.some((key) => present.has(key));
}

/** The reason keys a native part says the app's Info.plist holds: only
 *  those the check knows of; null if the answer isn't a list of them. */
export function readReasons(value: unknown): Set<string> | null {
  if (!Array.isArray(value)) return null;
  const found = new Set<string>();
  for (const key of value) {
    if (typeof key !== 'string') return null;
    if (ALL_REASON_KEYS.includes(key)) found.add(key);
  }
  return found;
}

/**
 * Those asked for in System Settings: macOS's request comes back at once,
 * and the person answers there, so the state is read again, within the
 * request's limit, to see the answer.
 */
export const SETTLED_IN_SETTINGS: readonly ProbePermission[] = [
  'accessibility',
  'input-monitoring',
  'screen-recording',
];

/** How often the state of one asked in System Settings is read while it
 *  is watched for a change. */
export const SETTLE_STEP_MS = 500;

/**
 * The longest one request may take, watching System Settings included.
 * macOS may show no prompt at all, as for Location with Location Services
 * off, and a check that waited on would look stuck; one not answered by
 * then is noted as no answer in time, and the check goes on. The helper
 * keeps to the same limit itself.
 */
export const ASK_LIMIT_MS = 30_000;

/** How much longer than the limit the core waits for the helper's own
 *  answer, before it gives up on the helper too: one older than the limit
 *  may wait much longer. */
export const HELPER_GRACE_MS = 5_000;

/**
 * The longest one asked for in System Settings is watched, from the
 * request on: turning a switch on there may first need Touch ID or the
 * password, which takes longer than a prompt's click. The watch ends as
 * soon as the switch changes.
 */
export const SETTINGS_LIMIT_MS = 90_000;

/** What macOS says of a permission. `limited` is less than asked for:
 *  Calendar allowed to add events only. */
export type ProbeStatus =
  | 'granted'
  | 'denied'
  | 'not-asked'
  | 'restricted'
  | 'limited'
  | 'unknown';

export const PROBE_STATUSES: readonly ProbeStatus[] = [
  'granted',
  'denied',
  'not-asked',
  'restricted',
  'limited',
  'unknown',
];

/** A state as a native part gives it; anything else is unknown. */
export const readStatus = (value: unknown): ProbeStatus =>
  PROBE_STATUSES.includes(value as ProbeStatus)
    ? (value as ProbeStatus)
    : 'unknown';

const STATUS_WORDS: Record<ProbeStatus, string> = {
  granted: 'Allowed',
  denied: 'Not allowed',
  'not-asked': 'Not asked',
  restricted: 'Restricted',
  limited: 'Limited',
  unknown: 'Unknown',
};

/** Which process asked. */
export type ProbeRole = 'core' | 'helper';

/** A process as the report names it: its id, its program, and who signed
 *  it; null for what couldn't be read. */
export interface ProbeProcess {
  role: ProbeRole;
  pid: number | null;
  path: string | null;
  /** Its signing identifier and team; null for code not signed so. */
  id: string | null;
  team: string | null;
}

/** The longest path or identifier kept. */
const MAX_TEXT = 4096;

const text = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' && value.length <= MAX_TEXT
    ? value
    : null;

const TEAM = /^[A-Z0-9]{10}$/;

/** A process as a native part or the helper describes it, with what can't
 *  be read left null. */
export function readProcess(role: ProbeRole, value: unknown): ProbeProcess {
  const raw =
    typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)
      : {};
  const pid =
    typeof raw.pid === 'number' && Number.isSafeInteger(raw.pid) && raw.pid > 0
      ? raw.pid
      : null;
  const team = text(raw.team);
  return {
    role,
    pid,
    path: text(raw.path),
    id: text(raw.id),
    team: team && TEAM.test(team) ? team : null,
  };
}

/** Why one wasn't asked. */
export type ProbeSkip =
  /** The app's Info.plist lacks its reason. */
  | 'no-reason'
  /** That process can't ask for it here: its native part or the helper
   *  isn't there, or is older than the check. */
  | 'unavailable'
  /** Asking failed. */
  | 'failed';

/**
 * What came of a request, as seen from the states either side of it: a
 * prompt only where the state changed once it was answered; refused with
 * no prompt where it was turned down and nothing changed; and no answer in
 * time where it ran out its limit. Any other answer changed nothing and
 * needed no prompt, as one already allowed.
 */
export type ProbeOutcome = 'prompt' | 'refused' | 'no-prompt' | 'timeout';

const OUTCOMES: readonly ProbeOutcome[] = [
  'prompt',
  'refused',
  'no-prompt',
  'timeout',
];

/** The outcome of a request made, from what was seen of it. A state that
 *  can't be read is never taken as a change. */
export function outcomeOf(
  seen: Pick<ProbeEntry, 'before' | 'answer' | 'after'>,
  timedOut: boolean,
): ProbeOutcome {
  if (timedOut) return 'timeout';
  const { before, answer, after } = seen;
  if (before !== after && before !== 'unknown' && after !== 'unknown') {
    return 'prompt';
  }
  return answer === 'denied' || answer === 'restricted'
    ? 'refused'
    : 'no-prompt';
}

/** What was seen of one permission in one process. */
export interface ProbeEntry {
  permission: ProbePermission;
  process: ProbeProcess;
  before: ProbeStatus;
  /** Whether macOS was asked. */
  requested: boolean;
  skipped: ProbeSkip | null;
  /** What the request answered; null where none was made, or none came
   *  in time. */
  answer: ProbeStatus | null;
  /** How long the answer took, in ms, or how long was waited for one;
   *  null where no request was made. */
  ms: number | null;
  /** What came of the request; null where none was made. */
  outcome: ProbeOutcome | null;
  after: ProbeStatus;
  /** What the other process sees once this one has asked; null where it
   *  can't say (only the core's five can be read in the core). */
  other: { role: ProbeRole; status: ProbeStatus } | null;
}

/** One granted in an earlier run that isn't now. */
export interface ProbeLost {
  permission: ProbePermission;
  role: ProbeRole;
  now: ProbeStatus;
}

export interface ProbeVersions {
  app: string;
  core: string;
  /** As "26.1"; null where it couldn't be read. */
  macos: string | null;
}

/** One run's report, as its JSON file holds it. */
export interface ProbeReport {
  v: 1;
  /** When it ran, as an ISO 8601 time. */
  at: string;
  versions: ProbeVersions;
  entries: ProbeEntry[];
  /** The run compared with, by when it ran; null for none. */
  previous: string | null;
  lost: ProbeLost[];
}

/** Those granted in `previous` that aren't now, in the same process. */
export function lostSince(
  previous: ProbeReport | null,
  entries: readonly ProbeEntry[],
): ProbeLost[] {
  if (!previous) return [];
  const lost: ProbeLost[] = [];
  for (const before of previous.entries) {
    if (before.after !== 'granted') continue;
    const now = entries.find(
      (entry) =>
        entry.permission === before.permission &&
        entry.process.role === before.process.role,
    );
    if (now && now.after !== 'granted') {
      lost.push({
        permission: before.permission,
        role: before.process.role,
        now: now.after,
      });
    }
  }
  return lost;
}

/** The file names a report is kept as, made from when it ran: colons are
 *  left out, as Finder shows them as slashes. */
export function reportNames(at: Date): { json: string; markdown: string } {
  const stamp = at
    .toISOString()
    .replace(/\.\d+Z$/, 'Z')
    .replaceAll(':', '-');
  const base = `permission-check-${stamp}`;
  return { json: `${base}.json`, markdown: `${base}.md` };
}

const REPORT_NAME = /^permission-check-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ\.json$/;

/** The newest report among a folder's file names, other than `except`;
 *  null for none. The names sort as the times they hold. */
export function newestReport(
  names: readonly string[],
  except?: string,
): string | null {
  const reports = names
    .filter((name) => REPORT_NAME.test(name) && name !== except)
    .sort();
  return reports.at(-1) ?? null;
}

/** The Markdown file kept beside a report's JSON. */
export const markdownOf = (json: string): string =>
  json.replace(/\.json$/, '.md');

/** The most bytes of a report read back. */
export const MAX_REPORT_BYTES = 1024 * 1024;

const status = (value: unknown): ProbeStatus | null =>
  PROBE_STATUSES.includes(value as ProbeStatus) ? (value as ProbeStatus) : null;

const isRole = (value: unknown): value is ProbeRole =>
  value === 'core' || value === 'helper';

const SKIPS: readonly ProbeSkip[] = ['no-reason', 'unavailable', 'failed'];

function readEntry(value: unknown): ProbeEntry | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  const process = raw.process as Record<string, unknown> | null | undefined;
  if (!isProbePermission(raw.permission) || !isRole(process?.role)) {
    return null;
  }
  const before = status(raw.before);
  const after = status(raw.after);
  if (!before || !after || typeof raw.requested !== 'boolean') return null;
  const skipped = SKIPS.includes(raw.skipped as ProbeSkip)
    ? (raw.skipped as ProbeSkip)
    : null;
  const answer = status(raw.answer);
  const ms =
    typeof raw.ms === 'number' && Number.isFinite(raw.ms) && raw.ms >= 0
      ? raw.ms
      : null;
  const other = raw.other as Record<string, unknown> | null | undefined;
  const otherStatus = status(other?.status);
  // A report written before outcomes were kept has its outcome worked out
  // again; a time-out then can't be told, and none is taken.
  const outcome = !raw.requested
    ? null
    : OUTCOMES.includes(raw.outcome as ProbeOutcome)
      ? (raw.outcome as ProbeOutcome)
      : outcomeOf({ before, answer, after }, false);
  return {
    permission: raw.permission,
    process: readProcess(process.role, process),
    before,
    requested: raw.requested,
    skipped,
    answer,
    ms,
    outcome,
    after,
    other:
      other && isRole(other.role) && otherStatus
        ? { role: other.role, status: otherStatus }
        : null,
  };
}

/** A report read back from its file, which anything may have changed:
 *  only what it should hold, or null if it isn't one. */
export function readReport(value: unknown): ProbeReport | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  if (raw.v !== 1 || typeof raw.at !== 'string') return null;
  if (Number.isNaN(Date.parse(raw.at)) || !Array.isArray(raw.entries)) {
    return null;
  }
  const versions = raw.versions as Record<string, unknown> | undefined;
  const entries: ProbeEntry[] = [];
  for (const one of raw.entries.slice(0, 2 * PROBE_PERMISSIONS.length)) {
    const entry = readEntry(one);
    if (entry) entries.push(entry);
  }
  const lost: ProbeLost[] = [];
  if (Array.isArray(raw.lost)) {
    for (const one of raw.lost.slice(0, 2 * PROBE_PERMISSIONS.length)) {
      const item = one as Record<string, unknown> | null;
      const now = status(item?.now);
      if (item && isProbePermission(item.permission) && isRole(item.role)) {
        if (now)
          lost.push({ permission: item.permission, role: item.role, now });
      }
    }
  }
  return {
    v: 1,
    at: raw.at,
    versions: {
      app: text(versions?.app) ?? 'unknown',
      core: text(versions?.core) ?? 'unknown',
      macos: text(versions?.macos),
    },
    entries,
    previous:
      typeof raw.previous === 'string' &&
      !Number.isNaN(Date.parse(raw.previous))
        ? raw.previous
        : null,
    lost,
  };
}

const ROLE_TITLES: Record<ProbeRole, string> = {
  core: 'Core',
  helper: 'Helper',
};

/** A time an answer took, as "0.2 s" or "12 s". */
export function tookWords(ms: number | null): string {
  if (ms === null) return '—';
  const seconds = ms / 1000;
  return seconds < 10 ? `${seconds.toFixed(1)} s` : `${Math.round(seconds)} s`;
}

/** Why one was skipped, in a sentence. */
export function skipWords(entry: ProbeEntry): string | null {
  switch (entry.skipped) {
    case 'no-reason':
      return `Not asked: the app’s Info.plist has no ${REASON_KEYS[entry.permission].join(' or ')}, and macOS would end the process.`;
    case 'unavailable':
      return 'Not asked: this process can’t ask for it in this build.';
    case 'failed':
      return 'Asking failed.';
    default:
      return null;
  }
}

const OUTCOME_WORDS: Record<ProbeOutcome, string> = {
  prompt: 'Yes, prompt shown',
  refused: 'Yes, no prompt, refused',
  'no-prompt': 'Yes, no prompt',
  timeout: 'Yes, no answer in time',
};

/** Whether the request was made, and what came of it, in a few words. */
export function askedWords(entry: ProbeEntry): string {
  if (!entry.requested) return entry.skipped === 'no-reason' ? 'Skipped' : 'No';
  return entry.outcome === null ? 'Yes' : OUTCOME_WORDS[entry.outcome];
}

/** A cell of a Markdown table: a bar or a line break would end it. */
const cell = (value: string) =>
  value.replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/\s+/g, ' ');

/** The readable report kept beside the JSON. */
export function reportMarkdown(report: ProbeReport): string {
  const lines: string[] = ['# Permission Check', ''];
  const { app, core, macos } = report.versions;
  lines.push(
    `Run at ${report.at}. Offlane ${app}, core ${core}, macOS ${macos ?? 'unknown'}.`,
    '',
    'A prompt is taken as shown only when the state changed once the ' +
      'request was answered; one turned down with no change is refused ' +
      'with no prompt. Each request is given at most ' +
      `${ASK_LIMIT_MS / 1000} s, and one with no answer by then is noted ` +
      'as no answer in time. Accessibility, Input Monitoring and Screen ' +
      'Recording are answered in System Settings, so their time is how ' +
      'long the state took to change there, watched for at most ' +
      `${SETTINGS_LIMIT_MS / 1000} s.`,
    '',
    '## Processes',
    '',
    '| Process | PID | Path | Identifier | Team |',
    '| --- | --- | --- | --- | --- |',
  );
  const seen = new Set<string>();
  for (const { process } of report.entries) {
    const key = `${process.role} ${process.pid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(
      `| ${ROLE_TITLES[process.role]} | ${process.pid ?? '—'} | ${cell(process.path ?? '—')} | ${cell(process.id ?? 'not signed')} | ${process.team ?? '—'} |`,
    );
  }
  lines.push(
    '',
    '## Results',
    '',
    '| Permission | Process | Before | Asked | Answer | Took | After | Other Process Sees |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  );
  for (const entry of report.entries) {
    const other = entry.other
      ? `${ROLE_TITLES[entry.other.role]}: ${STATUS_WORDS[entry.other.status]}`
      : '—';
    lines.push(
      `| ${PROBE_TITLES[entry.permission]} | ${ROLE_TITLES[entry.process.role]} (${entry.process.pid ?? '—'}) | ${STATUS_WORDS[entry.before]} | ${askedWords(entry)} | ${entry.answer ? STATUS_WORDS[entry.answer] : '—'} | ${tookWords(entry.ms)} | ${STATUS_WORDS[entry.after]} | ${other} |`,
    );
  }
  const notes = report.entries.flatMap((entry) => {
    const words = skipWords(entry);
    return words
      ? [
          `- ${PROBE_TITLES[entry.permission]}, ${ROLE_TITLES[entry.process.role]}: ${words}`,
        ]
      : [];
  });
  if (notes.length > 0) lines.push('', '## Not Asked', '', ...notes);
  lines.push('', '## Since the Last Run', '');
  if (report.previous === null) {
    lines.push('No earlier run to compare with.');
  } else if (report.lost.length === 0) {
    lines.push(
      `Compared with the run at ${report.previous}: nothing allowed then is missing now.`,
    );
  } else {
    lines.push(
      `Compared with the run at ${report.previous}, these were allowed then and aren’t now:`,
      '',
      ...report.lost.map(
        (one) =>
          `- ${PROBE_TITLES[one.permission]}, ${ROLE_TITLES[one.role]}: ${STATUS_WORDS[one.now]} now`,
      ),
    );
  }
  lines.push('');
  return lines.join('\n');
}

/** What a row of the results view does: each is the report's Markdown
 *  file, as a file's row is. */
export const REPORT_ACTIONS = [
  'open',
  'reveal',
  'quick-look',
  'copy-path',
] as const;

/** The rows of the results view: one for each permission in each process,
 *  by the ids given, each with its detail for the side pane. */
export function resultRows(
  report: ProbeReport,
  idOf: (index: number) => string,
): LauncherItem[] {
  return report.entries.map((entry, index) => {
    const metadata = [
      { label: 'Process', value: ROLE_TITLES[entry.process.role] },
      { label: 'PID', value: String(entry.process.pid ?? '—') },
      { label: 'Identifier', value: entry.process.id ?? 'Not signed' },
      { label: 'Team', value: entry.process.team ?? '—' },
      { label: 'Before', value: STATUS_WORDS[entry.before] },
      { label: 'Asked', value: askedWords(entry) },
      {
        label: 'Answer',
        value: entry.answer ? STATUS_WORDS[entry.answer] : '—',
      },
      { label: 'Took', value: tookWords(entry.ms) },
      { label: 'After', value: STATUS_WORDS[entry.after] },
    ];
    if (entry.other) {
      metadata.push({
        label: `${ROLE_TITLES[entry.other.role]} Sees`,
        value: STATUS_WORDS[entry.other.status],
      });
    }
    const skipped = skipWords(entry);
    return {
      id: idOf(index),
      source: 'file',
      title: `${PROBE_TITLES[entry.permission]} · ${ROLE_TITLES[entry.process.role]}`,
      subtitle:
        skipped ??
        `${STATUS_WORDS[entry.before]} → ${STATUS_WORDS[entry.after]}`,
      kind: 'file',
      detail: { metadata },
      actions: [...REPORT_ACTIONS],
    };
  });
}

// ---- What the person sees while it runs

/** The id of the note Permission Check shows while it runs. */
export const PERMISSION_HUD_ID = 'permission-check';

/** How long the note at the end stays. */
export const PERMISSION_DONE_MS = 10_000;

/** One step of a run: a permission, asked from one process. */
export interface ProbeStep {
  permission: ProbePermission;
  role: ProbeRole;
  /** Counted from 0, of `total`. */
  index: number;
  total: number;
  /** Waiting for the person to answer in System Settings. */
  settings?: boolean;
}

/** The note while one is asked: which, from which process, and how far
 *  along the run is. It lets clicks through, and stays until replaced. */
export function stepHud(step: ProbeStep): OverlayView {
  const from = step.role === 'core' ? 'From the core' : 'From the helper';
  const where = step.settings ? ', answer in System Settings' : '';
  return {
    type: 'overlay',
    id: PERMISSION_HUD_ID,
    place: { at: 'bottom' },
    content: {
      kind: 'hud',
      title: `Asking for ${PROBE_TITLES[step.permission]}`,
      detail: `${from}${where} · ${step.index + 1} of ${step.total}`,
      tone: 'plain',
      progress: (step.index / step.total) * 100,
    },
    clickThrough: true,
  };
}

/** A file's path as the person reads it: their home folder as ~. */
export function homePath(file: string, home: string | null): string {
  if (!home) return file;
  const base = home.endsWith('/') ? home.slice(0, -1) : home;
  return base !== '' && file.startsWith(`${base}/`)
    ? `~${file.slice(base.length)}`
    : file;
}

/** Where the report was saved, in a line: by its path, or by its name
 *  where the path is too long to show. */
export function savedWords(markdown: string, home: string | null): string {
  const said = `Report saved in ${homePath(markdown, home)}`;
  if (said.length <= MAX_OVERLAY_LINE) return said;
  const name = markdown.slice(markdown.lastIndexOf('/') + 1);
  return `Report saved as ${name}`;
}

/** The note at the end, saying where the report is. */
export function doneHud(markdown: string, home: string | null): OverlayView {
  return {
    type: 'overlay',
    id: PERMISSION_HUD_ID,
    place: { at: 'bottom' },
    content: {
      kind: 'hud',
      title: 'Permission Check Done',
      detail: savedWords(markdown, home),
      tone: 'done',
    },
    clickThrough: true,
    ms: PERMISSION_DONE_MS,
  };
}

/** The note at the end when the report couldn't be written. */
export function failedHud(): OverlayView {
  return {
    type: 'overlay',
    id: PERMISSION_HUD_ID,
    place: { at: 'bottom' },
    content: {
      kind: 'hud',
      title: 'Permission Check Failed',
      detail: 'Its report couldn’t be written.',
      tone: 'warning',
    },
    clickThrough: true,
    ms: PERMISSION_DONE_MS,
  };
}
