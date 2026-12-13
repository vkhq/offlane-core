// SPDX-License-Identifier: GPL-3.0-or-later
// Background Services: what `launchctl list` printed, read from fixed
// texts; the person's own LaunchAgents read from a folder of their own,
// never Apple's or Offlane's; what each row says and offers; the arguments
// each move is made with; and the list, whose rows stop and start a
// service only when pressed twice in the panel, never from a link, a
// hotkey, a script or an AI app, and put it back exactly as it was. launchd
// is a fake: nothing here runs launchctl.
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import type { ListView, ViewPatch } from '../../../shared/launcher/views';
import type { EndFrom } from '../../../shared/system/endProcess';
import {
  type AgentFile,
  type KeptService,
  type LaunchListed,
  putBackMove,
  readKeptServices,
  readLaunchctlList,
  serviceArgs,
  serviceName,
  serviceOffers,
  servicesOf,
  serviceText,
} from '../../../shared/system/services';
import type { LaunchAgentFacts } from '../../../shared/tidy/apps';
import {
  BackgroundServices,
  SERVICE_BY_HAND,
} from '../../../src/launcher/features/backgroundServices';
import { CARDS } from '../../../src/launcher/system/cards';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { readLaunchAgents } from '../../../src/system/launchAgents';
import { Views } from '../../../src/launcher/views';

const LIST = `PID\tStatus\tLabel
-\t0\tcom.apple.SafariHistoryServiceAgent
812\t0\thomebrew.mxcl.postgresql@16
-\t78\tcom.example.sync
4021\t-9\tcom.example.helper
garbage line
`;

const facts = (over: Partial<LaunchAgentFacts> = {}): LaunchAgentFacts => ({
  label: null,
  program: null,
  runAtLoad: false,
  keepAlive: false,
  disabled: false,
  ...over,
});

const agent = (
  label: string,
  over: Partial<LaunchAgentFacts> = {},
): AgentFile => ({
  file: `${label}.plist`,
  path: `/Users/someone/Library/LaunchAgents/${label}.plist`,
  facts: facts({ label, ...over }),
});

describe('reading what launchctl printed', () => {
  test('each job by its label, running or waiting', () => {
    const listed = readLaunchctlList(LIST);
    assert.deepEqual(listed.get('homebrew.mxcl.postgresql@16'), {
      label: 'homebrew.mxcl.postgresql@16',
      pid: 812,
    });
    assert.equal(listed.get('com.example.sync')?.pid, null);
    assert.equal(listed.get('com.example.helper')?.pid, 4021);
    assert.equal(listed.has('Label'), false);
    assert.equal(listed.size, 4);
    assert.equal(readLaunchctlList('').size, 0);
  });
});

describe('the services', () => {
  const listed = readLaunchctlList(LIST);
  const services = servicesOf(
    [
      agent('homebrew.mxcl.postgresql@16', {
        program: '/opt/homebrew/opt/postgresql@16/bin/postgres',
        keepAlive: true,
      }),
      agent('com.example.sync', {
        program: '/Applications/Example Sync.app/Contents/MacOS/sync',
        runAtLoad: true,
      }),
      agent('com.example.helper', {
        program: '/Applications/Example Sync.app/Contents/MacOS/helper',
      }),
      agent('com.example.off', { disabled: true }),
      { file: 'unreadable.plist', path: '/x/unreadable.plist', facts: null },
    ],
    listed,
  );

  test('each with its state, as launchd has it', () => {
    assert.deepEqual(
      services.map(({ label, state, pid }) => [label, state, pid]),
      [
        ['homebrew.mxcl.postgresql@16', 'running', 812],
        ['com.example.sync', 'loaded', null],
        ['com.example.helper', 'running', 4021],
        ['com.example.off', 'stopped', null],
        ['unreadable', 'stopped', null],
      ],
    );
  });

  test('named by its formula, its app or its label, never its arguments', () => {
    assert.deepEqual(services.map(serviceName), [
      'postgresql@16',
      'Example Sync',
      'Example Sync',
      'com.example.off',
      'unreadable',
    ]);
  });

  test('no two rows say the same', () => {
    const said = services.map(
      (one) => `${serviceName(one)}\n${serviceText(one)}`,
    );
    assert.equal(new Set(said).size, said.length);
    assert.equal(
      serviceText(services[0]),
      'Running · Kept running · Homebrew · homebrew.mxcl.postgresql@16',
    );
    assert.equal(
      serviceText(services[1]),
      'Waiting · Starts at login · com.example.sync',
    );
    assert.equal(
      serviceText(services[3]),
      'Stopped · Turned off · com.example.off',
    );
    assert.equal(serviceText(services[4]), 'Stopped · unreadable');
  });

  test('each offers what fits it, ↵ first', () => {
    assert.deepEqual(serviceOffers(services[0], null), [
      'run',
      'restart-app',
      'reveal',
      'copy-pid',
    ]);
    assert.deepEqual(serviceOffers(services[3], null), ['run', 'reveal']);
    const kept: KeptService = {
      label: 'com.example.off',
      path: services[3].path,
      wasLoaded: true,
    };
    assert.deepEqual(serviceOffers(services[3], kept), [
      'run',
      'undo',
      'reveal',
    ]);
  });

  test('put back starts what was loaded and stops what wasn’t', () => {
    const was = (wasLoaded: boolean): KeptService => ({
      label: 'a',
      path: '/a.plist',
      wasLoaded,
    });
    assert.equal(putBackMove(was(true), 'stopped'), 'start');
    assert.equal(putBackMove(was(false), 'running'), 'stop');
    assert.equal(putBackMove(was(false), 'loaded'), 'stop');
    assert.equal(putBackMove(was(true), 'loaded'), null);
    assert.equal(putBackMove(null, 'stopped'), null);
  });
});

describe('what launchctl is given', () => {
  const one = { label: 'homebrew.mxcl.redis', path: '/Users/a/L/x.plist' };

  test('the person’s own domain, the plist by path, the label to restart', () => {
    assert.deepEqual(serviceArgs('stop', 501, one), [
      'bootout',
      'gui/501',
      '/Users/a/L/x.plist',
    ]);
    assert.deepEqual(serviceArgs('start', 501, one), [
      'bootstrap',
      'gui/501',
      '/Users/a/L/x.plist',
    ]);
    assert.deepEqual(serviceArgs('restart', 501, one), [
      'kickstart',
      '-k',
      'gui/501/homebrew.mxcl.redis',
    ]);
  });

  test('nothing for a label or a path that isn’t safe to pass', () => {
    for (const label of ['-k', 'a b', 'a/b', '', 'x\0y']) {
      assert.equal(serviceArgs('restart', 501, { ...one, label }), null);
    }
    for (const where of ['x.plist', '-x.plist', '/a\0b']) {
      assert.equal(serviceArgs('stop', 501, { ...one, path: where }), null);
    }
    assert.equal(serviceArgs('stop', -1, one), null);
  });

  test('what is kept is read back checked', () => {
    assert.deepEqual(
      readKeptServices([
        { label: 'a.b', path: '/a.plist', wasLoaded: true },
        { label: 'a.b', path: '/b.plist', wasLoaded: false },
        { label: '-x', path: '/x.plist', wasLoaded: true },
        { label: 'c', path: 'relative', wasLoaded: true },
        { label: 'd', path: '/d.plist', wasLoaded: 'yes' },
        null,
      ]),
      [{ label: 'a.b', path: '/a.plist', wasLoaded: true }],
    );
    assert.deepEqual(readKeptServices('junk'), []);
  });

  test('its phrases are read as its card', () => {
    for (const text of ['services', 'brew services', 'Launch Agents']) {
      assert.equal(readPhrase(CARDS, text, 'en-GB')?.card, 'services', text);
    }
  });
});

describe('reading the LaunchAgents folder', () => {
  let home = '';
  before(async () => {
    home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'agents-')));
    const folder = path.join(home, 'Library/LaunchAgents');
    await mkdir(folder, { recursive: true });
    const plist = (label: string) =>
      `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>/usr/local/bin/thing</string><string>--token=secret</string></array><key>RunAtLoad</key><true/></dict></plist>`;
    await writeFile(
      path.join(folder, 'com.example.a.plist'),
      plist('com.example.a'),
    );
    await writeFile(
      path.join(folder, 'com.apple.b.plist'),
      plist('com.apple.b'),
    );
    await writeFile(
      path.join(folder, 'own.plist'),
      plist('app.offlane.mac.helper'),
    );
    await writeFile(path.join(folder, 'notes.txt'), 'x');
    await writeFile(path.join(home, 'elsewhere.plist'), plist('com.example.c'));
    await symlink(
      path.join(home, 'elsewhere.plist'),
      path.join(folder, 'com.example.c.plist'),
    );
  });
  after(() => rm(home, { recursive: true, force: true }));

  test('only the person’s own plain files, never Apple’s or Offlane’s', async () => {
    const found = await readLaunchAgents(home, 'app.offlane.mac');
    assert.deepEqual(
      found.map(({ file, facts }) => [file, facts?.label, facts?.program]),
      [['com.example.a.plist', 'com.example.a', '/usr/local/bin/thing']],
    );
  });

  test('none where there is no folder', async () => {
    assert.deepEqual(
      await readLaunchAgents(path.join(home, 'nobody'), 'app.offlane.mac'),
      [],
    );
  });
});

/** launchd as a fake: what is loaded, and what each run does. */
function setup() {
  const loaded = new Map<string, number | null>([
    ['homebrew.mxcl.redis', 900],
    ['com.example.sync', null],
  ]);
  const agents: AgentFile[] = [
    agent('homebrew.mxcl.redis', { keepAlive: true }),
    agent('com.example.sync', { runAtLoad: true }),
    agent('com.example.off'),
  ];
  const runs: string[][] = [];
  const patches: ViewPatch[] = [];
  let kept: KeptService[] = [];
  let fails = false;
  let readFails = false;
  let time = 0;
  const list = new BackgroundServices({
    agents: async () => agents,
    listed: async () => {
      if (readFails) throw new Error('no');
      const listed = new Map<string, LaunchListed>();
      for (const [label, pid] of loaded) listed.set(label, { label, pid });
      return listed;
    },
    launchctl: async (args) => {
      runs.push([...args]);
      if (fails) return false;
      const [verb, domain, target] = args;
      const label =
        verb === 'kickstart'
          ? (args[2].split('/').at(-1) as string)
          : (agents.find((one) => one.path === target)?.facts?.label ?? '');
      assert.equal(domain === 'gui/501' || verb === 'kickstart', true);
      if (verb === 'bootout') loaded.delete(label);
      if (verb === 'bootstrap') loaded.set(label, 1000);
      if (verb === 'kickstart') loaded.set(label, 1001);
      return true;
    },
    uid: 501,
    kept: {
      get: () => kept,
      set: (next) => {
        kept = next;
      },
    },
    reveal: async () => {},
    copy: () => {},
    views: new Views((patch) => patches.push(patch)),
    now: () => time,
  });
  return {
    list,
    loaded,
    runs,
    patches,
    kept: () => kept,
    fail: () => {
      fails = true;
    },
    failReads: () => {
      readFails = true;
    },
    later: (ms: number) => {
      time += ms;
    },
  };
}

const listOf = (result: RunResult) => {
  assert.ok(result.kind === 'push' && result.view.type === 'list');
  return result.view as ListView;
};

const rowNamed = (items: LauncherItem[], title: string): LauncherItem => {
  const row = items.find((item) => item.title === title);
  assert.ok(row, title);
  return row;
};

const press = (
  list: BackgroundServices,
  row: LauncherItem,
  action = row.actions[0],
  from: EndFrom = 'panel',
) => list.run({ itemId: row.id, action, query: '' } as ProcessRun, from);

const pressTwice = async (
  list: BackgroundServices,
  row: LauncherItem,
  action = row.actions[0],
) => {
  const first = await press(list, row, action);
  assert.equal(first.kind === 'done' && first.confirm, true);
  return press(list, row, action);
};

const toastOf = (result: RunResult) =>
  result.kind === 'done' ? result.toast : undefined;

/** The rows as last patched. */
const lastRows = (patches: ViewPatch[]) => {
  const last = patches.at(-1);
  assert.ok(last?.op === 'set-items');
  return last.payload[0].items;
};

describe('the list', () => {
  test('read once opened, running first, each under a new id', async () => {
    const one = setup();
    const view = listOf(await one.list.open());
    assert.equal(view.title, 'Background Services');
    const items = view.sections[0].items;
    assert.deepEqual(
      items.map(({ title }) => title),
      ['redis', 'com.example.sync', 'com.example.off'],
    );
    for (const row of items) {
      assert.match(row.id, /^process:[0-9a-f-]{36}$/);
      assert.equal(row.source, 'process');
    }
    assert.deepEqual(
      one.list.actions(items[0].id).map(({ title }) => title),
      ['Stop', 'Restart', 'Show in Finder', 'Copy Process ID'],
    );
    assert.deepEqual(
      one.list.actions(items[2].id).map(({ title }) => title),
      ['Start', 'Show in Finder'],
    );
    assert.deepEqual(one.runs, []);
  });

  test('a stop is asked twice, kept, and put back exactly', async () => {
    const one = setup();
    const view = listOf(await one.list.open());
    const redis = rowNamed(view.sections[0].items, 'redis');
    const asked = await press(one.list, redis);
    assert.equal(toastOf(asked), 'Press ↵ again to stop redis, which ends it');
    assert.deepEqual(one.runs, []);
    const done = await press(one.list, redis);
    assert.equal(toastOf(done), 'redis is stopped until you log in again');
    assert.deepEqual(one.runs, [
      [
        'bootout',
        'gui/501',
        '/Users/someone/Library/LaunchAgents/homebrew.mxcl.redis.plist',
      ],
    ]);
    assert.deepEqual(one.kept(), [
      {
        label: 'homebrew.mxcl.redis',
        path: '/Users/someone/Library/LaunchAgents/homebrew.mxcl.redis.plist',
        wasLoaded: true,
      },
    ]);
    const stopped = rowNamed(lastRows(one.patches), 'redis');
    assert.deepEqual(stopped.actions, ['run', 'undo', 'reveal']);
    one.later(10_000);
    const back = await pressTwice(one.list, stopped, 'undo');
    assert.equal(toastOf(back), 'redis is back as it was');
    assert.equal(one.loaded.has('homebrew.mxcl.redis'), true);
    assert.deepEqual(one.kept(), []);
  });

  test('a second press counts only for the row the first was', async () => {
    const one = setup();
    const items = listOf(await one.list.open()).sections[0].items;
    await press(one.list, rowNamed(items, 'redis'));
    const other = await press(one.list, rowNamed(items, 'com.example.off'));
    assert.equal(other.kind === 'done' && other.confirm, true);
    assert.deepEqual(one.runs, []);
  });

  test('never from a link, a hotkey, a script or an AI app', async () => {
    const one = setup();
    const items = listOf(await one.list.open()).sections[0].items;
    const redis = rowNamed(items, 'redis');
    for (const from of ['link', 'hotkey', 'script', 'ai'] as const) {
      for (const action of ['run', 'restart-app'] as const) {
        assert.equal(
          toastOf(await press(one.list, redis, action, from)),
          SERVICE_BY_HAND,
        );
        assert.equal(
          toastOf(await press(one.list, redis, action, from)),
          SERVICE_BY_HAND,
        );
      }
    }
    assert.deepEqual(one.runs, []);
    assert.deepEqual(one.kept(), []);
  });

  test('a restart leaves nothing to put back', async () => {
    const one = setup();
    const items = listOf(await one.list.open()).sections[0].items;
    const done = await pressTwice(
      one.list,
      rowNamed(items, 'redis'),
      'restart-app',
    );
    assert.equal(toastOf(done), 'redis was restarted');
    assert.deepEqual(one.runs, [
      ['kickstart', '-k', 'gui/501/homebrew.mxcl.redis'],
    ]);
    assert.deepEqual(one.kept(), []);
  });

  test('one that couldn’t be started says so, and keeps nothing', async () => {
    const one = setup();
    one.fail();
    const items = listOf(await one.list.open()).sections[0].items;
    const done = await pressTwice(one.list, rowNamed(items, 'com.example.off'));
    assert.equal(toastOf(done), 'com.example.off couldn’t be started');
    assert.deepEqual(one.kept(), []);
  });

  test('one changed meanwhile is left alone', async () => {
    const one = setup();
    const items = listOf(await one.list.open()).sections[0].items;
    one.loaded.delete('homebrew.mxcl.redis');
    const done = await pressTwice(one.list, rowNamed(items, 'redis'));
    assert.equal(toastOf(done), 'redis was changed meanwhile');
    assert.deepEqual(one.runs, []);
  });

  test('once the panel has hidden, no row runs', async () => {
    const one = setup();
    const items = listOf(await one.list.open()).sections[0].items;
    one.list.clear();
    assert.equal(one.list.has(items[0].id), false);
    await assert.rejects(press(one.list, items[0]));
  });

  test('a read that fails says so', async () => {
    const one = setup();
    one.failReads();
    assert.equal(
      toastOf(await one.list.open()),
      'Background services couldn’t be read',
    );
  });
});
