// SPDX-License-Identifier: GPL-3.0-or-later
// Permission Check: what it asks, in what order, what it skips, what it
// writes, and how its report reads back. The native part, the helper, the
// files and the clock are fakes: nothing here asks macOS for anything.
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { HelperResults } from '../../shared/helper/protocol';
import { APP_COMMANDS } from '../../shared/launcher/commands';
import {
  ALL_REASON_KEYS,
  ASK_LIMIT_MS,
  askedWords,
  CORE_PROBES,
  doneHud,
  HELPER_GRACE_MS,
  SETTINGS_LIMIT_MS,
  HELPER_PROBES,
  homePath,
  isProbePermission,
  lacksReason,
  lostSince,
  newestReport,
  PERMISSION_CHECK_COMMAND,
  outcomeOf,
  PERMISSION_HUD_ID,
  PERMISSION_RESULTS_COMMAND,
  PROBE_TITLES,
  type ProbeEntry,
  type ProbePermission,
  type ProbeReport,
  type ProbeStatus,
  readProcess,
  readReasons,
  readReport,
  readStatus,
  REASON_KEYS,
  reportMarkdown,
  reportNames,
  resultRows,
  savedWords,
  stepHud,
} from '../../shared/launcher/permissionCheck';
import { overlayOf, type OverlayView } from '../../shared/launcher/overlay';
import type { RunResult } from '../../shared/launcher/types';
import type { LauncherView, ListView } from '../../shared/launcher/views';
import { HelperRunner } from '../../src/helper/run';
import {
  PermissionCheck,
  type PermissionCheckDeps,
  type PermissionHelper,
} from '../../src/launcher/features/permissionCheck';

const folders: string[] = [];
after(() => {
  for (const folder of folders)
    rmSync(folder, { recursive: true, force: true });
});

/** A new folder for reports; realpath, as macOS reaches its temporary
 *  folder through a link. */
function folder(): string {
  const made = realpathSync(mkdtempSync(path.join(tmpdir(), 'probe-')));
  folders.push(made);
  return made;
}

const EVERY_REASON = [
  'NSCameraUsageDescription',
  'NSMicrophoneUsageDescription',
  'NSCalendarsFullAccessUsageDescription',
  'NSContactsUsageDescription',
  'NSLocationUsageDescription',
  'NSSpeechRecognitionUsageDescription',
  'NSAudioCaptureUsageDescription',
];

/** Those the helper was asked for before Contacts and Speech Recognition
 *  were left out, as reports kept from then hold them. */
const OLD_HELPER_PROBES: readonly ProbePermission[] = [
  ...CORE_PROBES,
  'calendar',
  'contacts',
  'location',
  'speech-recognition',
  'system-audio',
];

/** A report as one kept from before holds it: all fifteen, each granted. */
function oldReport(at: string): ProbeReport {
  const one = (
    permission: ProbePermission,
    role: 'core' | 'helper',
  ): ProbeEntry => ({
    permission,
    process: { role, pid: 1, path: null, id: null, team: null },
    before: 'not-asked',
    requested: true,
    skipped: null,
    answer: 'granted',
    ms: 10,
    outcome: 'prompt',
    after: 'granted',
    other: null,
  });
  return {
    v: 1,
    at,
    versions: { app: '2.3.0', core: '1.16.0', macos: '26.1' },
    entries: [
      ...CORE_PROBES.map((permission) => one(permission, 'core')),
      ...OLD_HELPER_PROBES.map((permission) => one(permission, 'helper')),
    ],
    previous: '2026-12-07T09:00:00.000Z',
    lost: [
      { permission: 'contacts', role: 'helper', now: 'denied' },
      { permission: 'speech-recognition', role: 'helper', now: 'not-asked' },
    ],
  };
}

/** A clock that moves only when waited on, or when a fake says so. */
function clock(start = Date.UTC(2026, 11, 9, 10, 11, 12)) {
  let now = start;
  return {
    now: () => now,
    wait: async (ms: number) => {
      now += ms;
    },
    pass: (ms: number) => {
      now += ms;
    },
    /** A limit that runs out once whatever is already waiting has run,
     *  moving the clock on by it: an answer given at once comes first. */
    timer: (ms: number, fn: () => void) => {
      const soon = setImmediate(() => {
        now += ms;
        fn();
      });
      return () => clearImmediate(soon);
    },
  };
}

/** A core whose native part answers from `states`; asked, one never asked
 *  is granted after `promptMs`, and the others answer at once. */
function fakeNative(
  time: ReturnType<typeof clock>,
  options: {
    states?: Partial<Record<ProbePermission, ProbeStatus>>;
    reasons?: string[] | null;
    promptMs?: number;
  } = {},
) {
  const states: Partial<Record<ProbePermission, ProbeStatus>> = {
    ...options.states,
  };
  const asked: string[] = [];
  const native = {
    probeProcess: () => ({
      pid: 501,
      path: '/Applications/Offlane.app/Contents/MacOS/Offlane',
      id: 'app.offlane',
      team: 'ABCDE12345',
      macos: '26.1.0',
    }),
    probeReasons:
      options.reasons === null
        ? undefined
        : (keys: string[]) =>
            (options.reasons ?? EVERY_REASON).filter((key) =>
              keys.includes(key),
            ),
    probeStatus: (permission: string) =>
      states[permission as ProbePermission] ?? 'not-asked',
    probeAsk: (permission: string, done: (answer: unknown) => void) => {
      asked.push(permission);
      const name = permission as ProbePermission;
      const before = states[name] ?? 'not-asked';
      if (
        ['accessibility', 'input-monitoring', 'screen-recording'].includes(name)
      ) {
        // Answered in System Settings: the request comes back at once.
        setImmediate(() => done(before === 'granted' ? 'granted' : 'denied'));
        return true;
      }
      setImmediate(() => {
        if (before === 'not-asked') {
          time.pass(options.promptMs ?? 2500);
          states[name] = 'granted';
        }
        done(states[name]);
      });
      return true;
    },
  };
  return { native, asked, states };
}

/** A helper answering from `states`, as the fake helper program does. */
function fakeHelper(
  states: Partial<Record<ProbePermission, ProbeStatus>> = {},
  fail: ProbePermission[] = [],
) {
  const calls: { permission: ProbePermission; ask: boolean }[] = [];
  const helper: PermissionHelper = {
    probe: async (permission, ask) => {
      calls.push({ permission, ask });
      if (fail.includes(permission)) throw new Error('The helper stopped');
      const before = states[permission] ?? 'not-asked';
      let after = before;
      if (ask && before === 'not-asked') {
        after = permission === 'system-audio' ? 'unknown' : 'granted';
        states[permission] = after;
      }
      const answer: HelperResults['permission-probe'] = {
        process: {
          pid: 777,
          path: '/Applications/Offlane.app/Contents/Resources/offlane-helper',
          id: 'offlane-helper',
          team: 'ABCDE12345',
        },
        before,
        answer: ask ? after : null,
        ms: ask ? (before === 'not-asked' ? 1800 : 4) : null,
        after,
      };
      return answer;
    },
  };
  return { helper, calls, states };
}

function check(
  overrides: Partial<PermissionCheckDeps> & { folder?: string } = {},
) {
  const time = clock();
  const notes: { title: string; body: string; file?: string }[] = [];
  const pushed: LauncherView[] = [];
  const overlays: OverlayView[] = [];
  let hid = 0;
  const deps: PermissionCheckDeps = {
    native: () => null,
    helper: () => null,
    folder: overrides.folder ?? folder(),
    versions: { app: '2.4.0', core: '1.16.1' },
    self: { pid: 99, path: '/fallback/Offlane' },
    now: time.now,
    wait: time.wait,
    hidePanel: async () => {
      hid += 1;
    },
    overlay: (view) => {
      overlays.push(view);
      return true;
    },
    notify: (title, body, file) => notes.push({ title, body, file }),
    push: (view): RunResult => {
      pushed.push(view);
      return { kind: 'push', viewId: 'v', view };
    },
    log: () => {},
    ...overrides,
  };
  return {
    feature: new PermissionCheck(deps),
    deps,
    time,
    notes,
    pushed,
    overlays,
    hid: () => hid,
  };
}

const entryOf = (
  report: ProbeReport,
  role: 'core' | 'helper',
  permission: ProbePermission,
) => {
  const found = report.entries.find(
    (entry) => entry.permission === permission && entry.process.role === role,
  );
  assert.ok(found, `${role} ${permission}`);
  return found;
};

describe('Permission Check’s rules', () => {
  test('its commands are listed', () => {
    const ids = APP_COMMANDS.map(({ id }) => id as string);
    assert.ok(ids.includes(PERMISSION_CHECK_COMMAND.id));
    assert.ok(ids.includes(PERMISSION_RESULTS_COMMAND.id));
  });

  test('the core asks for five, and the helper for those and three more', () => {
    assert.deepEqual(CORE_PROBES, [
      'accessibility',
      'input-monitoring',
      'screen-recording',
      'camera',
      'microphone',
    ]);
    assert.deepEqual(HELPER_PROBES.slice(0, 5), CORE_PROBES);
    assert.deepEqual(HELPER_PROBES.slice(5), [
      'calendar',
      'location',
      'system-audio',
    ]);
    // Nothing in Offlane uses Contacts or Speech Recognition, so neither is
    // asked for, but both are still known, for reports kept from before.
    for (const permission of ['contacts', 'speech-recognition'] as const) {
      assert.equal(HELPER_PROBES.includes(permission), false, permission);
      assert.equal(isProbePermission(permission), true, permission);
    }
    assert.equal(PROBE_TITLES.contacts, 'Contacts');
    assert.equal(PROBE_TITLES['speech-recognition'], 'Speech Recognition');
    assert.deepEqual(REASON_KEYS.contacts, ['NSContactsUsageDescription']);
    assert.deepEqual(REASON_KEYS['speech-recognition'], [
      'NSSpeechRecognitionUsageDescription',
    ]);
    // Their reasons aren't looked for in the app's Info.plist.
    assert.equal(ALL_REASON_KEYS.includes('NSContactsUsageDescription'), false);
    assert.equal(
      ALL_REASON_KEYS.includes('NSSpeechRecognitionUsageDescription'),
      false,
    );
  });

  test('a request without its reason is never made, nor one whose reasons can’t be read', () => {
    const camera = new Set(['NSCameraUsageDescription']);
    assert.equal(lacksReason('camera', camera), false);
    assert.equal(lacksReason('microphone', camera), true);
    assert.equal(
      lacksReason('calendar', new Set(['NSCalendarsUsageDescription'])),
      true,
    );
    // Either of Location's will do.
    assert.equal(
      lacksReason('location', new Set(['NSLocationWhenInUseUsageDescription'])),
      false,
    );
    // Those asked in System Settings need none.
    assert.equal(lacksReason('accessibility', new Set()), false);
    assert.equal(lacksReason('screen-recording', null), false);
    for (const permission of ['camera', 'contacts', 'system-audio'] as const) {
      assert.equal(lacksReason(permission, null), true, permission);
    }
  });

  test('only known reason keys are read, and anything but a list of texts is unreadable', () => {
    assert.deepEqual(
      [...(readReasons(['NSCameraUsageDescription', 'Other']) ?? [])],
      ['NSCameraUsageDescription'],
    );
    assert.equal(readReasons('NSCameraUsageDescription'), null);
    assert.equal(readReasons([1]), null);
    assert.equal(readReasons(null), null);
  });

  test('states and processes are read as named, and nothing else', () => {
    assert.equal(readStatus('granted'), 'granted');
    assert.equal(readStatus('authorized'), 'unknown');
    assert.equal(readStatus(undefined), 'unknown');
    assert.deepEqual(
      readProcess('core', { pid: 12, path: '/a', id: 'x', team: 'nope' }),
      { role: 'core', pid: 12, path: '/a', id: 'x', team: null },
    );
    assert.deepEqual(readProcess('helper', 'junk'), {
      role: 'helper',
      pid: null,
      path: null,
      id: null,
      team: null,
    });
  });

  test('reports are named by when they ran, and the newest is found', () => {
    const names = reportNames(new Date(Date.UTC(2026, 11, 9, 8, 5, 3, 120)));
    assert.equal(names.json, 'permission-check-2026-12-09T08-05-03Z.json');
    assert.equal(names.markdown, 'permission-check-2026-12-09T08-05-03Z.md');
    const listed = [
      'launcher.json',
      'permission-check-2026-12-08T09-00-00Z.json',
      'permission-check-2026-12-09T08-05-03Z.json',
      'permission-check-2026-12-09T08-05-03Z.md',
      'permission-check-junk.json',
    ];
    assert.equal(
      newestReport(listed),
      'permission-check-2026-12-09T08-05-03Z.json',
    );
    assert.equal(
      newestReport(listed, 'permission-check-2026-12-09T08-05-03Z.json'),
      'permission-check-2026-12-08T09-00-00Z.json',
    );
    assert.equal(newestReport(['launcher.json']), null);
  });

  const entry = (
    permission: ProbePermission,
    role: 'core' | 'helper',
    after: ProbeStatus,
  ): ProbeEntry => ({
    permission,
    process: { role, pid: 1, path: null, id: null, team: null },
    before: 'not-asked',
    requested: true,
    skipped: null,
    answer: after,
    ms: 10,
    outcome: outcomeOf({ before: 'not-asked', answer: after, after }, false),
    after,
    other: null,
  });

  test('a prompt is taken as shown only where the state changed', () => {
    const seen = (
      before: ProbeStatus,
      answer: ProbeStatus | null,
      after: ProbeStatus,
    ) => ({ before, answer, after });
    assert.equal(
      outcomeOf(seen('not-asked', 'granted', 'granted'), false),
      'prompt',
    );
    assert.equal(
      outcomeOf(seen('not-asked', 'denied', 'denied'), false),
      'prompt',
    );
    // Refused at once, with nothing changed: no prompt.
    assert.equal(
      outcomeOf(seen('denied', 'denied', 'denied'), false),
      'refused',
    );
    assert.equal(
      outcomeOf(seen('granted', 'granted', 'granted'), false),
      'no-prompt',
    );
    // A state that can't be read is no change.
    assert.equal(
      outcomeOf(seen('unknown', 'unknown', 'unknown'), false),
      'no-prompt',
    );
    assert.equal(
      outcomeOf(seen('unknown', 'granted', 'granted'), false),
      'no-prompt',
    );
    // A time-out is never a prompt, whatever changed meanwhile.
    assert.equal(
      outcomeOf(seen('not-asked', null, 'not-asked'), true),
      'timeout',
    );
    assert.equal(
      outcomeOf(seen('denied', 'denied', 'granted'), true),
      'timeout',
    );

    const words = (outcome: ProbeEntry['outcome']) =>
      askedWords({ ...entry('camera', 'core', 'granted'), outcome });
    assert.equal(words('prompt'), 'Yes, prompt shown');
    assert.equal(words('refused'), 'Yes, no prompt, refused');
    assert.equal(words('no-prompt'), 'Yes, no prompt');
    assert.equal(words('timeout'), 'Yes, no answer in time');
  });

  test('an outcome is read back as kept, or worked out for a report without one', () => {
    const read = readReport({
      v: 1,
      at: '2026-12-08T09:00:00.000Z',
      entries: [
        { ...entry('camera', 'core', 'not-asked'), outcome: 'timeout' },
        // Written before outcomes were kept: a long answer is no prompt
        // unless the state changed.
        {
          ...entry('camera', 'helper', 'denied'),
          before: 'denied',
          ms: 5000,
          outcome: undefined,
        },
        { ...entry('location', 'helper', 'granted'), outcome: 'maybe' },
        {
          ...entry('contacts', 'helper', 'not-asked'),
          requested: false,
          outcome: 'prompt',
        },
      ],
    });
    assert.ok(read);
    assert.deepEqual(
      read.entries.map(({ outcome }) => outcome),
      ['timeout', 'refused', 'prompt', null],
    );
  });

  test('while it runs, a note says what is asked and from where; at the end, where the report is', () => {
    const view = stepHud({
      permission: 'location',
      role: 'helper',
      index: 11,
      total: 13,
    });
    assert.equal(view.id, PERMISSION_HUD_ID);
    assert.equal(view.clickThrough, true);
    assert.equal(view.ms, undefined);
    assert.deepEqual(view.content, {
      kind: 'hud',
      title: 'Asking for Location',
      detail: 'From the helper · 12 of 13',
      tone: 'plain',
      progress: (11 / 13) * 100,
    });
    assert.equal(overlayOf(view)?.id, PERMISSION_HUD_ID);
    const settings = stepHud({
      permission: 'accessibility',
      role: 'core',
      index: 0,
      total: 13,
      settings: true,
    });
    assert.equal(
      settings.content.kind === 'hud' && settings.content.detail,
      'From the core, answer in System Settings · 1 of 13',
    );

    assert.equal(homePath('/Users/a/x/r.md', '/Users/a'), '~/x/r.md');
    assert.equal(homePath('/Users/ab/r.md', '/Users/a'), '/Users/ab/r.md');
    assert.equal(homePath('/Users/a/r.md', null), '/Users/a/r.md');
    const done = doneHud('/Users/a/Data/permission-check-x.md', '/Users/a/');
    assert.ok(overlayOf(done));
    assert.equal(
      done.content.kind === 'hud' && done.content.detail,
      'Report saved in ~/Data/permission-check-x.md',
    );
    // A path too long for the note is said by the file's name alone.
    const long = `/${'deep/'.repeat(50)}permission-check-x.md`;
    assert.equal(
      savedWords(long, null),
      'Report saved as permission-check-x.md',
    );
    assert.ok(overlayOf(doneHud(long, null)));
  });

  test('what was granted before and isn’t now is found, process by process', () => {
    const previous: ProbeReport = {
      v: 1,
      at: '2026-12-08T09:00:00.000Z',
      versions: { app: '1', core: '1', macos: '26.1' },
      entries: [
        entry('camera', 'core', 'granted'),
        entry('camera', 'helper', 'granted'),
        entry('contacts', 'helper', 'denied'),
        entry('location', 'helper', 'granted'),
      ],
      previous: null,
      lost: [],
    };
    assert.deepEqual(
      lostSince(previous, [
        entry('camera', 'core', 'not-asked'),
        entry('camera', 'helper', 'granted'),
        entry('contacts', 'helper', 'not-asked'),
      ]),
      [{ permission: 'camera', role: 'core', now: 'not-asked' }],
    );
    assert.deepEqual(lostSince(null, []), []);
  });

  test('a report kept from before, with Contacts and Speech Recognition, is still read whole', () => {
    const saved = oldReport('2026-12-08T09:00:00.000Z');
    const read = readReport(JSON.parse(JSON.stringify(saved)));
    assert.ok(read);
    assert.equal(read.entries.length, 15);
    assert.deepEqual(read, saved);

    const titles = resultRows(read, (index) => `row-${index}`).map(
      ({ title }) => title,
    );
    assert.equal(titles.length, 15);
    assert.ok(titles.includes('Contacts · Helper'));
    assert.ok(titles.includes('Speech Recognition · Helper'));
    const text = reportMarkdown(read);
    assert.match(
      text,
      /\| Contacts \| Helper \(1\) \| Not asked \| Yes, prompt shown \|/,
    );
    assert.match(text, /\| Speech Recognition \| Helper \(1\) \|/);
    assert.match(text, /- Contacts, Helper: Not allowed now/);
    assert.match(text, /- Speech Recognition, Helper: Not asked now/);

    // A run now asks for neither, and says nothing of them being missing.
    const now = [
      ...CORE_PROBES.map((permission) => entry(permission, 'core', 'granted')),
      ...HELPER_PROBES.map((permission) =>
        entry(permission, 'helper', 'granted'),
      ),
    ];
    assert.deepEqual(lostSince(read, now), []);
  });

  test('a report read back keeps only what it should hold', () => {
    assert.equal(readReport(null), null);
    assert.equal(
      readReport({ v: 2, at: '2026-12-08T09:00:00Z', entries: [] }),
      null,
    );
    assert.equal(readReport({ v: 1, at: 'yesterday', entries: [] }), null);
    const read = readReport({
      v: 1,
      at: '2026-12-08T09:00:00.000Z',
      versions: { app: '1.0.0', core: '1.16.1', macos: '26.1' },
      entries: [
        entry('camera', 'core', 'granted'),
        { ...entry('camera', 'core', 'granted'), permission: 'bluetooth' },
        { ...entry('camera', 'core', 'granted'), after: 'yes' },
      ],
      lost: [{ permission: 'camera', role: 'core', now: 'denied' }, 'junk'],
      extra: 'dropped',
    });
    assert.ok(read);
    assert.equal(read.entries.length, 1);
    assert.deepEqual(read.lost, [
      { permission: 'camera', role: 'core', now: 'denied' },
    ]);
    assert.equal('extra' in read, false);
  });

  test('the Markdown names each process, keeps its tables whole, and says what was lost', () => {
    const report: ProbeReport = {
      v: 1,
      at: '2026-12-09T10:11:12.000Z',
      versions: { app: '2.4.0', core: '1.16.1', macos: null },
      entries: [
        {
          ...entry('camera', 'core', 'granted'),
          process: {
            role: 'core',
            pid: 501,
            path: '/Odd|Name/Offlane',
            id: 'app.offlane',
            team: 'ABCDE12345',
          },
          ms: 4000,
        },
        {
          ...entry('microphone', 'core', 'not-asked'),
          answer: null,
          ms: ASK_LIMIT_MS,
          outcome: 'timeout',
        },
        {
          ...entry('contacts', 'helper', 'not-asked'),
          requested: false,
          skipped: 'no-reason',
          answer: null,
          ms: null,
        },
      ],
      previous: '2026-12-08T09:00:00.000Z',
      lost: [{ permission: 'microphone', role: 'helper', now: 'denied' }],
    };
    const text = reportMarkdown(report);
    assert.match(text, /macOS unknown/);
    assert.match(text, /\/Odd\\\|Name\/Offlane/);
    assert.match(
      text,
      /\| Camera \| Core \(501\) \| Not asked \| Yes, prompt shown \|/,
    );
    assert.match(
      text,
      /\| Microphone \| Core \(1\) \| Not asked \| Yes, no answer in time \| — \| 30 s \|/,
    );
    assert.match(
      text,
      /Contacts, Helper: Not asked: the app’s Info\.plist has no NSContactsUsageDescription/,
    );
    assert.match(text, /- Microphone, Helper: Not allowed now/);
  });
});

describe('a Permission Check run', () => {
  test('asks the core’s five, then the helper’s eight, one at a time, and writes both files', async () => {
    const run = check();
    const core = fakeNative(run.time);
    const helper = fakeHelper();
    run.deps.native = () => core.native;
    run.deps.helper = () => helper.helper;
    const { report, json, markdown } = await run.feature.run();

    assert.deepEqual(core.asked, CORE_PROBES);
    assert.deepEqual(
      helper.calls.filter(({ ask }) => ask).map(({ permission }) => permission),
      HELPER_PROBES,
    );
    assert.deepEqual(
      report.entries.map(
        ({ process, permission }) => `${process.role} ${permission}`,
      ),
      [
        ...CORE_PROBES.map((one) => `core ${one}`),
        ...HELPER_PROBES.map((one) => `helper ${one}`),
      ],
    );
    assert.deepEqual(report.versions, {
      app: '2.4.0',
      core: '1.16.1',
      macos: '26.1.0',
    });

    const camera = entryOf(report, 'core', 'camera');
    assert.deepEqual(camera.process, {
      role: 'core',
      pid: 501,
      path: '/Applications/Offlane.app/Contents/MacOS/Offlane',
      id: 'app.offlane',
      team: 'ABCDE12345',
    });
    assert.equal(camera.before, 'not-asked');
    assert.equal(camera.requested, true);
    assert.equal(camera.answer, 'granted');
    assert.equal(camera.ms, 2500);
    assert.equal(camera.outcome, 'prompt');
    assert.equal(camera.after, 'granted');
    // The helper was looked at once the core had asked: it hadn't been.
    assert.deepEqual(camera.other, { role: 'helper', status: 'not-asked' });

    const helperCamera = entryOf(report, 'helper', 'camera');
    assert.equal(helperCamera.process.pid, 777);
    assert.equal(helperCamera.ms, 1800);
    assert.equal(helperCamera.outcome, 'prompt');
    // What can't be read never changed, so no prompt is claimed.
    assert.equal(
      entryOf(report, 'helper', 'system-audio').outcome,
      'no-prompt',
    );
    assert.deepEqual(helperCamera.other, { role: 'core', status: 'granted' });
    // Those only the helper asks for have nothing to compare in the core.
    assert.equal(entryOf(report, 'helper', 'calendar').other, null);

    assert.equal(path.dirname(json), run.deps.folder);
    assert.deepEqual(JSON.parse(readFileSync(json, 'utf8')), report);
    assert.equal(readFileSync(markdown, 'utf8'), reportMarkdown(report));
    assert.equal(report.previous, null);
  });

  test('a request whose reason the app lacks is skipped and noted, in both processes', async () => {
    const run = check();
    const core = fakeNative(run.time, {
      reasons: ['NSMicrophoneUsageDescription'],
    });
    const helper = fakeHelper();
    run.deps.native = () => core.native;
    run.deps.helper = () => helper.helper;
    const { report } = await run.feature.run();

    assert.ok(!core.asked.includes('camera'));
    assert.ok(core.asked.includes('microphone'));
    const asked = helper.calls
      .filter(({ ask }) => ask)
      .map(({ permission }) => permission);
    for (const permission of [
      'camera',
      'calendar',
      'location',
      'system-audio',
    ] as const) {
      assert.ok(!asked.includes(permission), permission);
      const noted = entryOf(report, 'helper', permission);
      assert.equal(noted.skipped, 'no-reason');
      assert.equal(noted.requested, false);
      assert.equal(noted.answer, null);
      assert.equal(noted.ms, null);
    }
    const camera = entryOf(report, 'core', 'camera');
    assert.equal(camera.skipped, 'no-reason');
    assert.equal(camera.before, 'not-asked');
    assert.equal(camera.after, 'not-asked');
  });

  test('where the app’s Info.plist can’t be read, nothing that needs a reason is asked', async () => {
    const run = check();
    const core = fakeNative(run.time, { reasons: null });
    const helper = fakeHelper();
    run.deps.native = () => core.native;
    run.deps.helper = () => helper.helper;
    const { report } = await run.feature.run();
    assert.deepEqual(core.asked, [
      'accessibility',
      'input-monitoring',
      'screen-recording',
    ]);
    assert.deepEqual(
      helper.calls.filter(({ ask }) => ask).map(({ permission }) => permission),
      ['accessibility', 'input-monitoring', 'screen-recording'],
    );
    assert.equal(entryOf(report, 'helper', 'location').skipped, 'no-reason');
  });

  test('one answered in System Settings is watched until it changes there', async () => {
    const run = check();
    const core = fakeNative(run.time, { states: { accessibility: 'denied' } });
    const helper = fakeHelper();
    run.deps.native = () => core.native;
    run.deps.helper = () => helper.helper;
    // The person turns it on in System Settings 4 seconds after the prompt.
    const started = run.time.now();
    const realStatus = core.native.probeStatus;
    core.native.probeStatus = (permission) =>
      permission === 'accessibility' && run.time.now() - started >= 4000
        ? 'granted'
        : realStatus(permission);
    const { report } = await run.feature.run();
    const accessibility = entryOf(report, 'core', 'accessibility');
    assert.equal(accessibility.before, 'denied');
    assert.equal(accessibility.answer, 'denied');
    assert.equal(accessibility.after, 'granted');
    assert.equal(accessibility.ms, 4000);
    assert.equal(accessibility.outcome, 'prompt');
  });

  test('one left unanswered in System Settings is given up on at the limit, as no answer in time', async () => {
    const run = check();
    const core = fakeNative(run.time, {
      states: { 'screen-recording': 'denied' },
    });
    run.deps.native = () => core.native;
    const before = run.time.now();
    const { report } = await run.feature.run();
    const screen = entryOf(report, 'core', 'screen-recording');
    assert.equal(screen.answer, 'denied');
    assert.equal(screen.after, 'denied');
    assert.equal(screen.ms, SETTINGS_LIMIT_MS);
    assert.equal(screen.outcome, 'timeout');
    // Each of the three is watched no longer than its limit.
    assert.ok(run.time.now() - before <= 3 * SETTINGS_LIMIT_MS + 2 * 2500);
  });

  test('one already granted isn’t watched, and is said to have needed no prompt', async () => {
    const run = check();
    const core = fakeNative(run.time, {
      states: { accessibility: 'granted', camera: 'denied' },
    });
    run.deps.native = () => core.native;
    const before = run.time.now();
    const { report } = await run.feature.run();
    const accessibility = entryOf(report, 'core', 'accessibility');
    assert.equal(accessibility.ms, 0);
    assert.equal(accessibility.outcome, 'no-prompt');
    const camera = entryOf(report, 'core', 'camera');
    assert.equal(camera.answer, 'denied');
    assert.equal(camera.outcome, 'refused');
    assert.ok(run.time.now() - before < 3 * SETTINGS_LIMIT_MS);
  });

  test('without the native part the core asks nothing, and the helper still does', async () => {
    const run = check();
    const helper = fakeHelper();
    run.deps.helper = () => helper.helper;
    const { report } = await run.feature.run();
    for (const permission of CORE_PROBES) {
      const one = entryOf(report, 'core', permission);
      assert.equal(one.skipped, 'unavailable');
      assert.equal(one.requested, false);
      assert.equal(one.process.pid, 99);
      assert.equal(one.process.path, '/fallback/Offlane');
    }
    // Without the core's reasons, only those that need none are asked.
    assert.equal(entryOf(report, 'helper', 'accessibility').requested, true);
    assert.equal(entryOf(report, 'helper', 'camera').skipped, 'no-reason');
    assert.equal(report.versions.macos, null);
  });

  test('a native part older than the check asks nothing in the core', async () => {
    const run = check();
    run.deps.native = () => ({});
    const { report } = await run.feature.run();
    assert.ok(report.entries.every(({ requested }) => !requested));
  });

  test('without the helper, or where it fails, its rows say so', async () => {
    const run = check();
    const core = fakeNative(run.time);
    run.deps.native = () => core.native;
    let { report } = await run.feature.run();
    for (const permission of HELPER_PROBES) {
      assert.equal(
        entryOf(report, 'helper', permission).skipped,
        'unavailable',
      );
    }
    assert.equal(entryOf(report, 'core', 'camera').other, null);

    const failing = fakeHelper({}, ['calendar']);
    run.deps.helper = () => failing.helper;
    run.time.pass(60_000);
    ({ report } = await run.feature.run());
    assert.equal(entryOf(report, 'helper', 'calendar').skipped, 'failed');
    assert.equal(entryOf(report, 'helper', 'location').requested, true);
  });

  test('a native request that is refused, throws or never answers is noted, and the run goes on', async () => {
    const run = check();
    const core = fakeNative(run.time);
    run.deps.native = () => ({
      ...core.native,
      probeAsk: (permission: string, done: (answer: unknown) => void) => {
        if (permission === 'camera') return false;
        if (permission === 'microphone') throw new Error('No');
        return core.native.probeAsk(permission, done);
      },
    });
    const { report } = await run.feature.run();
    assert.equal(entryOf(report, 'core', 'camera').skipped, 'failed');
    assert.equal(entryOf(report, 'core', 'microphone').skipped, 'failed');
    assert.equal(entryOf(report, 'core', 'accessibility').requested, true);
  });

  test('a native request macOS never answers is given up on at the limit, and the run goes on', async () => {
    const run = check({});
    run.deps.timer = run.time.timer;
    const core = fakeNative(run.time);
    run.deps.native = () => ({
      ...core.native,
      probeAsk: (permission: string, done: (answer: unknown) => void) =>
        permission === 'camera' ? true : core.native.probeAsk(permission, done),
    });
    const { report } = await run.feature.run();
    const camera = entryOf(report, 'core', 'camera');
    assert.equal(camera.requested, true);
    assert.equal(camera.skipped, null);
    assert.equal(camera.answer, null);
    assert.equal(camera.ms, ASK_LIMIT_MS);
    assert.equal(camera.outcome, 'timeout');
    assert.equal(camera.after, 'not-asked');
    assert.equal(entryOf(report, 'core', 'microphone').outcome, 'prompt');
  });

  test('a helper that never answers is ended a little after the limit, and the run goes on', async () => {
    const run = check();
    run.deps.timer = run.time.timer;
    const core = fakeNative(run.time);
    run.deps.native = () => core.native;
    const { helper, calls } = fakeHelper();
    let ended = 0;
    run.deps.helper = () => ({
      probe: (permission, ask, signal) => {
        if (permission !== 'location' || !ask) {
          return helper.probe(permission, ask, signal);
        }
        calls.push({ permission, ask });
        // As an older helper waiting on Location: only the end stops it.
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            ended += 1;
            reject(new Error('Cancelled'));
          });
        });
      },
    });
    const { report } = await run.feature.run();
    assert.equal(ended, 1);
    const location = entryOf(report, 'helper', 'location');
    assert.equal(location.requested, true);
    assert.equal(location.skipped, null);
    assert.equal(location.answer, null);
    assert.equal(location.ms, ASK_LIMIT_MS + HELPER_GRACE_MS);
    assert.equal(location.outcome, 'timeout');
    // Read again, by another helper, once the one that asked had gone.
    assert.equal(location.after, 'not-asked');
    assert.equal(entryOf(report, 'helper', 'system-audio').requested, true);
  });

  test('a helper that gave up by itself is noted as no answer in time', async () => {
    const run = check();
    const core = fakeNative(run.time);
    run.deps.native = () => core.native;
    const { helper } = fakeHelper();
    run.deps.helper = () => ({
      probe: async (permission, ask, signal) => {
        const found = await helper.probe(permission, ask, signal);
        return permission === 'location' && ask
          ? { ...found, answer: null, ms: ASK_LIMIT_MS, after: found.before }
          : found;
      },
    });
    const { report } = await run.feature.run();
    const location = entryOf(report, 'helper', 'location');
    assert.equal(location.process.pid, 777);
    assert.equal(location.answer, null);
    assert.equal(location.ms, ASK_LIMIT_MS);
    assert.equal(location.outcome, 'timeout');
  });

  test('one in System Settings is watched only for what is left of the helper’s limit', async () => {
    const run = check();
    const { helper } = fakeHelper({ accessibility: 'denied' });
    run.deps.helper = () => ({
      probe: async (permission, ask, signal) => {
        const found = await helper.probe(permission, ask, signal);
        // macOS came back denied after 10 s, and nothing changed since.
        return permission === 'accessibility' && ask
          ? { ...found, ms: 10_000 }
          : found;
      },
    });
    const { report } = await run.feature.run();
    const accessibility = entryOf(report, 'helper', 'accessibility');
    assert.equal(accessibility.ms, SETTINGS_LIMIT_MS);
    assert.equal(accessibility.outcome, 'timeout');
  });

  test('a run is compared with the one before it', async () => {
    const dir = folder();
    const first = check({ folder: dir });
    const core = fakeNative(first.time);
    first.deps.native = () => core.native;
    await first.feature.run();

    // The person turned the camera off in System Settings since.
    const second = check({ folder: dir });
    second.time.pass(3_600_000);
    const again = fakeNative(second.time, {
      states: { ...core.states, camera: 'denied' },
    });
    second.deps.native = () => again.native;
    const { report, markdown } = await second.feature.run();
    assert.equal(report.previous, '2026-12-09T10:11:12.000Z');
    assert.deepEqual(report.lost, [
      { permission: 'camera', role: 'core', now: 'denied' },
    ]);
    assert.match(
      readFileSync(markdown, 'utf8'),
      /- Camera, Core: Not allowed now/,
    );
    assert.equal(
      readdirSync(dir).filter((name) => name.endsWith('.json')).length,
      2,
    );
  });

  test('a previous report that isn’t one is not compared with', async () => {
    const dir = folder();
    const run = check({
      folder: dir,
      files: {
        list: async () => ['permission-check-2026-12-01T00-00-00Z.json'],
        read: async () => '{ not json',
        write: async () => {},
      },
    });
    const { report } = await run.feature.run();
    assert.equal(report.previous, null);
  });
});

describe('the Permission Check command', () => {
  test('hides the panel, runs on, shows each step, and says where its report is', async () => {
    const run = check();
    run.deps.home = path.dirname(run.deps.folder);
    const core = fakeNative(run.time);
    run.deps.native = () => core.native;
    const result = await run.feature.start();
    assert.deepEqual(result, { kind: 'done', hide: true });
    assert.equal(run.hid(), 1);
    assert.equal(run.feature.busy(), true);
    // A second run waits for the first.
    const second = await run.feature.start();
    assert.equal(second.kind, 'done');
    assert.equal(
      second.kind === 'done' && second.toast,
      'Permission Check is running',
    );
    assert.equal(run.hid(), 1);
    while (run.feature.busy()) await new Promise((r) => setImmediate(r));
    assert.equal(run.notes.length, 1);
    assert.equal(run.notes[0].title, 'Permission Check Done');
    const file = run.notes[0].file ?? '';
    assert.match(file, /permission-check-.*\.md$/);
    const said = `Report saved in ~/${path.relative(path.dirname(run.deps.folder), file)}`;
    assert.ok(
      run.notes[0].body.startsWith(`${said}. Open Permission Check Results`),
    );

    // Each step was shown as it was asked, in order, then where the report is.
    const huds = run.overlays.map(({ id, content }) => {
      assert.equal(id, PERMISSION_HUD_ID);
      assert.equal(content.kind, 'hud');
      return content.kind === 'hud' ? content : null;
    });
    const steps = huds
      .slice(0, -1)
      .filter((hud) => !hud?.detail?.includes('System Settings'));
    assert.deepEqual(
      steps.map((hud) => `${hud?.title} | ${hud?.detail}`),
      [
        ...CORE_PROBES.map((one) => ['core', one]),
        ...HELPER_PROBES.map((one) => ['helper', one]),
      ].map(
        ([role, one], index) =>
          `Asking for ${PROBE_TITLES[one as ProbePermission]} | From the ${role} · ${index + 1} of ${CORE_PROBES.length + HELPER_PROBES.length}`,
      ),
    );
    // Those answered in System Settings say so while they are watched.
    assert.ok(
      huds.some(
        (hud) =>
          hud?.title === 'Asking for Accessibility' &&
          hud.detail?.startsWith('From the core, answer in System Settings'),
      ),
    );
    assert.deepEqual(huds.at(-1), {
      kind: 'hud',
      title: 'Permission Check Done',
      detail: said,
      tone: 'done',
    });
    assert.ok(run.overlays.at(-1)?.ms);
  });

  test('a report that can’t be written is said plainly, with no path', async () => {
    const run = check({
      files: {
        list: async () => [],
        read: async () => null,
        write: async () => {
          throw new Error('EACCES: /secret/place');
        },
      },
    });
    await run.feature.start();
    while (run.feature.busy()) await new Promise((r) => setImmediate(r));
    const last = run.overlays.at(-1)?.content;
    assert.equal(last?.kind === 'hud' && last.title, 'Permission Check Failed');
    assert.equal(last?.kind === 'hud' && last.tone, 'warning');
    assert.deepEqual(run.notes, [
      {
        title: 'Permission Check Failed',
        body: 'Its report couldn’t be written.',
        file: undefined,
      },
    ]);
  });
});

describe('Permission Check Results', () => {
  test('with no report yet, says to run the check', async () => {
    const run = check();
    await run.feature.view();
    const view = run.pushed[0] as ListView;
    assert.equal(view.title, 'Permission Check Results');
    assert.deepEqual(view.sections, []);
    assert.match(view.searchPlaceholder ?? '', /run Permission Check/);
  });

  test('lists the newest report, and ends with a row that opens it', async () => {
    const run = check();
    const core = fakeNative(run.time);
    const helper = fakeHelper();
    run.deps.native = () => core.native;
    run.deps.helper = () => helper.helper;
    const { markdown } = await run.feature.run();
    await run.feature.view();
    const view = run.pushed[0] as ListView;
    const rows = view.sections.flatMap(({ items }) => items);
    assert.equal(rows.length, CORE_PROBES.length + HELPER_PROBES.length + 1);
    const last = rows.at(-1);
    assert.equal(last?.title, 'Open Report');
    assert.equal(last?.actions[0], 'open');
    for (const row of rows) {
      assert.ok(run.feature.has(row.id), row.id);
      assert.equal(run.feature.lookup(row.id)?.path, markdown);
    }
    assert.equal(rows[0].title, 'Accessibility · Core');
    // Once the panel hides, none of its rows can be run.
    run.feature.hidden();
    assert.equal(run.feature.has(last?.id ?? ''), false);
    assert.equal(run.feature.lookup(rows[0].id), undefined);
  });
});

describe('a report kept from before Contacts and Speech Recognition were left out', () => {
  test('is listed whole, and the next run neither asks for them nor says they are missing', async () => {
    const run = check();
    const saved = oldReport('2026-12-08T09:00:00.000Z');
    const names = reportNames(new Date(saved.at));
    writeFileSync(
      path.join(run.deps.folder, names.json),
      `${JSON.stringify(saved, null, 2)}\n`,
    );
    writeFileSync(
      path.join(run.deps.folder, names.markdown),
      reportMarkdown(saved),
    );

    await run.feature.view();
    let rows = (run.pushed[0] as ListView).sections.flatMap(
      ({ items }) => items,
    );
    assert.equal(rows.length, 15 + 1);
    assert.ok(rows.some(({ title }) => title === 'Contacts · Helper'));
    assert.ok(
      rows.some(({ title }) => title === 'Speech Recognition · Helper'),
    );

    // Those answered in System Settings are granted already, so that all
    // still asked for are granted again, as they were then.
    const settled = {
      accessibility: 'granted',
      'input-monitoring': 'granted',
      'screen-recording': 'granted',
    } as const;
    const core = fakeNative(run.time, { states: { ...settled } });
    const helper = fakeHelper({ ...settled, 'system-audio': 'granted' });
    run.deps.native = () => core.native;
    run.deps.helper = () => helper.helper;
    const { report, markdown } = await run.feature.run();
    assert.ok(report.entries.every(({ after }) => after === 'granted'));
    const asked = helper.calls.map(({ permission }) => permission);
    assert.equal(asked.includes('contacts'), false);
    assert.equal(asked.includes('speech-recognition'), false);
    assert.equal(report.previous, saved.at);
    assert.ok(
      report.entries.every(
        ({ permission }) =>
          permission !== 'contacts' && permission !== 'speech-recognition',
      ),
    );
    // Everything else is granted again, and those two aren't compared.
    assert.deepEqual(report.lost, []);
    assert.match(
      readFileSync(markdown, 'utf8'),
      /nothing allowed then is missing now/,
    );

    await run.feature.view();
    rows = (run.pushed[1] as ListView).sections.flatMap(({ items }) => items);
    assert.equal(rows.length, CORE_PROBES.length + HELPER_PROBES.length + 1);
    assert.equal(rows.length, 13 + 1);
  });
});

describe('the helper’s side, through the runner', () => {
  const fake = path.resolve(__dirname, '../fakes/helper.mjs');
  const program = () => ({ file: process.execPath, args: [fake] });

  test('says what it sees, and asks only when told to', async () => {
    const runner = new HelperRunner({
      program,
      env: {
        FAKE_HELPER_PERMISSIONS: JSON.stringify({
          contacts: 'denied',
          location: 'silent',
        }),
      },
    });
    try {
      const looked = await runner.run('permission-probe', {
        permission: 'calendar',
        ask: false,
      });
      assert.equal(looked.before, 'not-asked');
      assert.equal(looked.answer, null);
      assert.equal(looked.ms, null);
      assert.ok(looked.process.pid > 0);
      const asked = await runner.run('permission-probe', {
        permission: 'calendar',
        ask: true,
      });
      assert.equal(asked.answer, 'granted');
      assert.equal(asked.ms, 1500);
      const refused = await runner.run('permission-probe', {
        permission: 'contacts',
        ask: true,
      });
      assert.equal(refused.after, 'denied');
      assert.equal(refused.answer, 'denied');
      // One with no answer in time says so with none, and how long it
      // waited.
      const silent = await runner.run('permission-probe', {
        permission: 'location',
        ask: true,
      });
      assert.equal(silent.answer, null);
      assert.equal(silent.ms, ASK_LIMIT_MS);
      assert.equal(silent.after, 'not-asked');
    } finally {
      runner.stop();
    }
  });
});
