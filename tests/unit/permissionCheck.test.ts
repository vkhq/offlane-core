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
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { HelperResults } from '../../shared/helper/protocol';
import { APP_COMMANDS } from '../../shared/launcher/commands';
import {
  CORE_PROBES,
  HELPER_PROBES,
  lacksReason,
  lostSince,
  newestReport,
  PERMISSION_CHECK_COMMAND,
  PERMISSION_RESULTS_COMMAND,
  PROMPT_MS,
  type ProbeEntry,
  type ProbePermission,
  type ProbeReport,
  type ProbeStatus,
  readProcess,
  readReasons,
  readReport,
  readStatus,
  reportMarkdown,
  reportNames,
  SETTLE_MS,
} from '../../shared/launcher/permissionCheck';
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

  test('the core asks for five, and the helper for those and five more', () => {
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
      'contacts',
      'location',
      'speech-recognition',
      'system-audio',
    ]);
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
    after,
    other: null,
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
          ms: PROMPT_MS + 1,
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
      /Contacts, Helper: Not asked: the app’s Info\.plist has no NSContactsUsageDescription/,
    );
    assert.match(text, /- Microphone, Helper: Not allowed now/);
  });
});

describe('a Permission Check run', () => {
  test('asks the core’s five, then the helper’s ten, one at a time, and writes both files', async () => {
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
    assert.equal(camera.after, 'granted');
    // The helper was looked at once the core had asked: it hadn't been.
    assert.deepEqual(camera.other, { role: 'helper', status: 'not-asked' });

    const helperCamera = entryOf(report, 'helper', 'camera');
    assert.equal(helperCamera.process.pid, 777);
    assert.equal(helperCamera.ms, 1800);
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
      'contacts',
      'location',
      'speech-recognition',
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
  });

  test('one left unanswered in System Settings is given up on, with no time', async () => {
    const run = check();
    const core = fakeNative(run.time, {
      states: { 'screen-recording': 'denied' },
    });
    run.deps.native = () => core.native;
    const before = run.time.now();
    const { report } = await run.feature.run();
    const screen = entryOf(report, 'core', 'screen-recording');
    assert.equal(screen.after, 'denied');
    assert.equal(screen.ms, 0);
    // Each of the three is watched no longer than its limit.
    assert.ok(run.time.now() - before <= 3 * SETTLE_MS + 2 * 2500);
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
    const camera = entryOf(report, 'core', 'camera');
    assert.equal(camera.answer, 'denied');
    assert.ok((camera.ms ?? 0) < PROMPT_MS);
    assert.ok(run.time.now() - before < 3 * SETTLE_MS);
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

    const failing = fakeHelper({}, ['contacts']);
    run.deps.helper = () => failing.helper;
    run.time.pass(60_000);
    ({ report } = await run.feature.run());
    assert.equal(entryOf(report, 'helper', 'contacts').skipped, 'failed');
    assert.equal(entryOf(report, 'helper', 'calendar').requested, true);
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
  test('hides the panel, runs on, and says where its report is', async () => {
    const run = check();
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
    assert.match(run.notes[0].file ?? '', /permission-check-.*\.md$/);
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

describe('the helper’s side, through the runner', () => {
  const fake = path.resolve(__dirname, '../fakes/helper.mjs');
  const program = () => ({ file: process.execPath, args: [fake] });

  test('says what it sees, and asks only when told to', async () => {
    const runner = new HelperRunner({
      program,
      env: { FAKE_HELPER_PERMISSIONS: JSON.stringify({ contacts: 'denied' }) },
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
      assert.ok((asked.ms ?? 0) >= PROMPT_MS);
      const refused = await runner.run('permission-probe', {
        permission: 'contacts',
        ask: true,
      });
      assert.equal(refused.after, 'denied');
      assert.ok((refused.ms ?? Infinity) < PROMPT_MS);
    } finally {
      runner.stop();
    }
  });
});
