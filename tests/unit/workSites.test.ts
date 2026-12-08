// SPDX-License-Identifier: GPL-3.0-or-later
// Work Sessions' sites: which page is kept away, the page shown in its
// place, the scripts that replace a tab, and the look each second on fakes.
// No browser is asked: the scripts, the app in front, the clock and the
// timer are fakes.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { BROWSER_IDS, browserFor } from '../../shared/launcher/browserTab';
import type { Job } from '../../shared/launcher/timers';
import {
  readSite,
  readWorkSessions,
  type RunningSession,
  type WorkList,
  type WorkSessionsKept,
} from '../../shared/launcher/workSessions';
import {
  addressOf,
  keepsSites,
  keptAwayPage,
  listBlocksPage,
  replaceScript,
  sessionBlocksPage,
  sessionKeepsSites,
  SITE_CHECK_MS,
  siteMatches,
  siteRules,
  type SiteRules,
} from '../../shared/launcher/workSites';
import { runAppleScript, type RunScript } from '../../src/launcher/applescript';
import { WorkSessions } from '../../src/launcher/features/workSessions';
import { REFUSED_RETRY_MS } from '../../src/launcher/features/workSites';

const MINUTE = 60_000;
/** 8 December 2026, 10:00 UTC. */
const T0 = Date.UTC(2026, 11, 8, 10);
const SAFARI = 'com.apple.Safari';
const CHROME = 'com.google.Chrome';

const site = (typed: string) => readSite(typed)!;
const matches = (typed: string, url: string) => siteMatches(site(typed), url);

const BLOCK: WorkList = {
  name: 'Distractions',
  mode: 'block',
  apps: [],
  sites: ['example.com', '*.video.test', 'news.test/world'],
};
const ALLOW: WorkList = {
  name: 'Research',
  mode: 'allow',
  apps: [],
  sites: ['docs.test'],
};
const APPS_ONLY: WorkList = {
  name: 'Apps',
  mode: 'allow',
  apps: [{ bundleId: 'com.example.editor', name: 'Editor' }],
  sites: [],
};

const session = (more: Partial<RunningSession> = {}): RunningSession => ({
  id: 's1',
  goal: 'Write the report',
  startedAt: T0,
  length: 50 * MINUTE,
  list: BLOCK,
  breaks: [],
  blocked: 0,
  ...more,
});

describe('which site is kept away', () => {
  test('a host takes in itself, "www." and every site under it', () => {
    assert.equal(matches('example.com', 'https://example.com/'), true);
    assert.equal(matches('example.com', 'http://www.example.com/a?b#c'), true);
    assert.equal(matches('example.com', 'https://news.example.com/'), true);
    assert.equal(matches('example.com', 'https://a.b.example.com/'), true);
    assert.equal(matches('www.example.com', 'https://example.com/'), true);
    assert.equal(matches('EXAMPLE.com', 'https://Example.COM/'), true);
    assert.equal(matches('example.com', 'https://example.com.:8443/'), true);
  });

  test('never a site that only looks like it', () => {
    assert.equal(matches('example.com', 'https://notexample.com/'), false);
    assert.equal(matches('example.com', 'https://example.co/'), false);
    assert.equal(
      matches('example.com', 'https://example.com.other.test/'),
      false,
    );
    assert.equal(
      matches('example.com', 'https://other.test/?q=example.com'),
      false,
    );
    assert.equal(
      matches('example.com', 'https://example.com@other.test/'),
      false,
    );
  });

  test('a wildcard takes in only the sites under it', () => {
    assert.equal(matches('*.video.test', 'https://video.test/'), false);
    assert.equal(matches('*.video.test', 'https://www.video.test/'), false);
    assert.equal(matches('*.video.test', 'https://m.video.test/'), true);
    assert.equal(matches('*.video.test', 'https://a.b.video.test/x'), true);
    assert.equal(matches('*.video.test', 'https://othervideo.test/'), false);
  });

  test('a path takes in that page and those below it, never one that starts the same', () => {
    assert.equal(matches('news.test/world', 'https://news.test/world'), true);
    assert.equal(matches('news.test/world', 'https://news.test/world/'), true);
    assert.equal(
      matches('news.test/world', 'https://news.test/world/europe?x=1'),
      true,
    );
    assert.equal(matches('news.test/world', 'https://news.test/WORLD'), true);
    assert.equal(
      matches('news.test/world', 'https://news.test/worldcup'),
      false,
    );
    assert.equal(matches('news.test/world', 'https://news.test/'), false);
    assert.equal(
      matches('news.test/world', 'https://news.test/sport?w=/world'),
      false,
    );
    assert.equal(
      matches('*.news.test/world', 'https://uk.news.test/world'),
      true,
    );
    assert.equal(
      matches('news.test/café', 'https://news.test/caf%C3%A9/c'),
      true,
    );
  });

  test('only web pages: never the browser’s own, files or the page shown in place of one', () => {
    for (const url of [
      'chrome://settings',
      'about:blank',
      'file:///Users/a/example.com/index.html',
      'favorites://',
      keptAwayPage({ goal: 'g', site: 'example.com', endsAt: T0, now: T0 }),
      'not a url',
      '',
    ]) {
      assert.equal(siteMatches('example.com', url), false, url);
      assert.equal(listBlocksPage(ALLOW, url), false, url);
    }
  });

  test('block these: the sites listed, and no other', () => {
    assert.equal(listBlocksPage(BLOCK, 'https://example.com/'), true);
    assert.equal(listBlocksPage(BLOCK, 'https://docs.test/'), false);
  });

  test('allow only these: every site not listed', () => {
    assert.equal(listBlocksPage(ALLOW, 'https://example.com/'), true);
    assert.equal(listBlocksPage(ALLOW, 'https://docs.test/guide'), false);
    assert.equal(listBlocksPage(ALLOW, 'https://api.docs.test/'), false);
  });

  test('a list with no sites leaves every site alone, whatever its mode', () => {
    assert.equal(keepsSites(APPS_ONLY), false);
    assert.equal(keepsSites(null), false);
    assert.equal(listBlocksPage(APPS_ONLY, 'https://example.com/'), false);
    assert.equal(listBlocksPage(null, 'https://example.com/'), false);
  });

  test('only while the session runs, and not on a break', () => {
    const running = session({
      breaks: [{ start: T0 + 10 * MINUTE, end: T0 + 15 * MINUTE }],
    });
    const at = (ms: number) =>
      sessionBlocksPage(running, 'https://example.com/', ms);
    assert.equal(at(T0 - 1), false);
    assert.equal(at(T0), true);
    assert.equal(at(T0 + 12 * MINUTE), false);
    assert.equal(at(T0 + 15 * MINUTE), true);
    assert.equal(at(T0 + 55 * MINUTE - 1), true);
    assert.equal(at(T0 + 55 * MINUTE), false);
    assert.equal(sessionBlocksPage(null, 'https://example.com/', T0), false);
    assert.equal(
      sessionBlocksPage(session({ list: null }), 'https://example.com/', T0),
      false,
    );
    assert.equal(sessionKeepsSites(session({ list: APPS_ONLY }), T0), false);
  });

  test('the address is read as the browser gave it', () => {
    assert.equal(
      addressOf('https://Example.com/A\0Title\0more'),
      'https://Example.com/A',
    );
    assert.equal(addressOf('  https://a.test/  '), 'https://a.test/');
    assert.equal(addressOf(''), '');
  });

  test('an add-on is told the rules, and none while nothing is kept away', () => {
    assert.deepEqual(siteRules(session(), T0), {
      session: 's1',
      goal: 'Write the report',
      mode: 'block',
      sites: BLOCK.sites,
      endsAt: T0 + 50 * MINUTE,
    });
    assert.equal(siteRules(session({ list: APPS_ONLY }), T0), null);
    assert.equal(siteRules(session(), T0 + 50 * MINUTE), null);
    assert.equal(siteRules(null, T0), null);
  });
});

/** The HTML inside a page's data: address. */
const htmlOf = (page: string) => {
  const prefix = 'data:text/html;charset=utf-8,';
  assert.ok(page.startsWith(prefix));
  return decodeURIComponent(page.slice(prefix.length));
};

describe('the page shown in place of a site', () => {
  test('shows the goal, the time left and the site, and counts down', () => {
    const html = htmlOf(
      keptAwayPage({
        goal: 'Write the report',
        site: 'example.com',
        endsAt: T0 + 85 * MINUTE,
        now: T0,
      }),
    );
    assert.match(html, /<title>Work Session<\/title>/);
    assert.match(html, /<h1>Back to Work<\/h1>/);
    assert.match(html, /<p class="goal">Write the report<\/p>/);
    assert.match(html, /<p id="left">1 h 25 min left<\/p>/);
    assert.match(html, /example\.com is kept away until the work session ends/);
    assert.match(html, new RegExp(`const end = ${T0 + 85 * MINUTE};`));
    assert.match(html, /setInterval\(show, 15000\)/);
  });

  test('says under a minute when that is all that is left', () => {
    const html = htmlOf(
      keptAwayPage({ goal: 'g', site: 's.test', endsAt: T0 + 1000, now: T0 }),
    );
    assert.match(html, /<p id="left">Under a minute left<\/p>/);
  });

  test('the goal is escaped: nothing in it is read as markup', () => {
    const html = htmlOf(
      keptAwayPage({
        goal: '</p><script>alert("x")</script> & \'more\'',
        site: '<b>example.com</b>',
        endsAt: T0 + MINUTE * 10,
        now: T0,
      }),
    );
    assert.equal(html.match(/<script>/g)?.length, 1);
    assert.match(
      html,
      /&lt;\/p&gt;&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt; &amp; &#39;more&#39;/,
    );
    assert.match(html, /&lt;b&gt;example\.com&lt;\/b&gt;/);
  });

  test('the address holds no quote mark, backslash or line break', () => {
    const page = keptAwayPage({
      goal: 'a "quoted" \\ goal\nwith a line',
      site: 'example.com',
      endsAt: T0,
      now: T0,
    });
    assert.doesNotMatch(page, /["\\\n\r ]/);
  });
});

describe('the script that replaces a tab', () => {
  test('Safari: its front document, only if it still shows the address read', () => {
    assert.deepEqual(replaceScript(SAFARI), {
      name: 'Safari',
      script: `on run argv
  set expected to item 1 of argv
  set page to item 2 of argv
  tell application id "com.apple.Safari"
    if (count of documents) is 0 then return "moved"
    set shown to URL of front document
    if shown is missing value then return "moved"
    considering case
      if shown is not expected then return "moved"
    end considering
    set URL of front document to page
  end tell
  return "replaced"
end run`,
    });
  });

  test('Chromium browsers: the active tab of the front window, on the same terms', () => {
    assert.deepEqual(replaceScript(CHROME), {
      name: 'Google Chrome',
      script: `on run argv
  set expected to item 1 of argv
  set page to item 2 of argv
  tell application id "com.google.Chrome"
    if (count of windows) is 0 then return "moved"
    set front_tab to active tab of front window
    set shown to URL of front_tab
    if shown is missing value then return "moved"
    considering case
      if shown is not expected then return "moved"
    end considering
    set URL of front_tab to page
  end tell
  return "replaced"
end run`,
    });
  });

  test('every browser that can be asked has one, naming only itself', () => {
    for (const id of BROWSER_IDS) {
      const replace = replaceScript(id);
      assert.ok(replace, id);
      assert.match(replace.script, new RegExp(`tell application id "${id}"`));
      assert.equal(replace.script.match(/"/g)?.length, 10, id);
    }
  });

  test('none for an app that isn’t a browser, or nothing in front', () => {
    assert.equal(replaceScript('com.example.chat'), null);
    assert.equal(replaceScript('constructor'), null);
    assert.equal(replaceScript(''), null);
    assert.equal(replaceScript(null), null);
    assert.equal(replaceScript(undefined), null);
  });

  test('its arguments reach the script runner as arguments', async () => {
    const calls: unknown[][] = [];
    const run: RunScript = async (...args) => {
      calls.push(args);
      return { stdout: 'replaced\n', failure: null };
    };
    assert.deepEqual(await runAppleScript('s', 5, run, ['a', 'b']), {
      kind: 'ok',
      output: 'replaced',
    });
    await runAppleScript('t', 6, run);
    assert.deepEqual(calls, [
      ['s', 5, ['a', 'b']],
      ['t', 6],
    ]);
  });
});

// ---- On fakes

interface Call {
  script: string;
  args?: readonly string[];
}

function harness(
  options: {
    hidden?: boolean;
    front?: string | null;
    list?: string;
    bridge?: (rules: SiteRules | null) => readonly string[];
  } = {},
) {
  let now = T0;
  let kept: WorkSessionsKept = {
    lists: [BLOCK, ALLOW, APPS_ONLY],
    running: null,
    history: [],
  };
  let front: string | null =
    options.front === undefined ? SAFARI : options.front;
  let tab = 'https://www.example.com/feed\0Example';
  /** What the next replace script answers. */
  let replied: { stdout: string; failure: string | null } = {
    stdout: 'replaced',
    failure: null,
  };
  /** What the next read script answers, in place of the tab. */
  let readFailure: string | null = null;
  let hold: Promise<void> | null = null;
  const calls: Call[] = [];
  const told: { title: string; body: string }[] = [];
  const toldBridge: (SiteRules | null)[] = [];
  const jobs: Job[] = [];
  let tick: (() => void) | null = null;
  let stops = 0;
  const run: RunScript = async (script, _timeout, args) => {
    calls.push(args ? { script, args } : { script });
    if (hold) await hold;
    if (args) return replied;
    return readFailure
      ? { stdout: '', failure: readFailure }
      : { stdout: tab, failure: null };
  };
  const work = new WorkSessions({
    native: () => null,
    kept: () => kept,
    keep: (next) => {
      kept = readWorkSessions(next);
    },
    scheduler: {
      schedule: (kind, at, payload = {}) => {
        const job = { id: `j${jobs.length + 1}`, kind, at, payload };
        jobs.push(job);
        return job;
      },
      cancel: (id) => {
        const at = jobs.findIndex((job) => job.id === id);
        if (at !== -1) jobs.splice(at, 1);
        return at !== -1;
      },
      list: () => [...jobs],
    },
    views: {
      push: (view) => ({ kind: 'push', viewId: 'v1', view }),
      pushForm: (view) => ({ kind: 'push', viewId: 'f1', view }),
    },
    tell: (title, body) => told.push({ title, body }),
    changed: () => {},
    hidden: options.hidden ?? false,
    locale: () => 'en-GB',
    timeZone: () => 'UTC',
    now: () => now,
    front: () =>
      front === null ? null : { pid: 42, bundleId: front, name: 'Browser' },
    run,
    bridge: options.bridge
      ? () => ({
          keepSitesAway: (rules) => {
            toldBridge.push(rules);
            return options.bridge!(rules);
          },
        })
      : undefined,
    every: (fn, ms) => {
      assert.equal(ms, SITE_CHECK_MS);
      tick = fn;
      return () => {
        stops += 1;
        tick = null;
      };
    },
  });
  /** Lets the fakes' promises settle. */
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return {
    work,
    calls,
    told,
    toldBridge,
    kept: () => kept,
    looking: () => tick !== null,
    stops: () => stops,
    /** One tick of the timer, and what it started allowed to finish. */
    tick: async () => {
      tick?.();
      await settle();
    },
    settle,
    begin: (list = options.list ?? 'Distractions') =>
      work.begin({ goal: 'Write the report', length: 50 * MINUTE, list }),
    at: (ms: number) => {
      now = ms;
    },
    setFront: (id: string | null) => {
      front = id;
    },
    setTab: (text: string) => {
      tab = text;
    },
    reply: (stdout: string, failure: string | null = null) => {
      replied = { stdout, failure };
    },
    failRead: (failure: string | null) => {
      readFailure = failure;
    },
    hold: () => {
      let release!: () => void;
      hold = new Promise((resolve) => {
        release = resolve;
      });
      return () => {
        hold = null;
        release();
      };
    },
    runDue: () => {
      // A copy: the jobs change as each is run.
      for (const job of jobs.filter(({ at }) => at <= now)) {
        jobs.splice(jobs.indexOf(job), 1);
        work.due(job);
      }
    },
  };
}

describe('sites kept away on fakes', () => {
  test('a page the list keeps away is replaced, and counted', async () => {
    const h = harness();
    h.work.start();
    assert.equal(h.looking(), false);
    h.begin();
    assert.equal(h.looking(), true);
    assert.equal(h.work.lookingAtSites(), true);
    await h.settle();
    assert.equal(h.calls.length, 2);
    assert.equal(h.calls[0].script, browserFor(SAFARI)!.script);
    assert.equal(h.calls[0].args, undefined);
    assert.equal(h.calls[1].script, replaceScript(SAFARI)!.script);
    const [address, page] = h.calls[1].args!;
    assert.equal(address, 'https://www.example.com/feed');
    const html = htmlOf(page);
    assert.match(html, /Write the report/);
    assert.match(html, /50 min left/);
    assert.match(html, /example\.com is kept away/);
    assert.equal(h.kept().running?.blocked, 1);
    assert.deepEqual(h.told, []);
  });

  test('a page the list allows is only read', async () => {
    const h = harness();
    h.setTab('https://docs.test/\0Docs');
    h.work.start();
    h.begin();
    await h.settle();
    await h.tick();
    assert.equal(h.calls.length, 2);
    assert.ok(h.calls.every((call) => call.args === undefined));
    assert.equal(h.kept().running?.blocked, 0);
  });

  test('allow only these replaces every other site', async () => {
    const h = harness({ list: 'Research' });
    h.work.start();
    h.begin();
    await h.settle();
    assert.equal(h.calls.length, 2);
    h.setTab('https://api.docs.test/v1\0API');
    await h.tick();
    assert.equal(h.calls.length, 3);
    assert.equal(h.kept().running?.blocked, 1);
  });

  test('a tab the person moved away from meanwhile isn’t counted', async () => {
    const h = harness();
    h.reply('moved');
    h.work.start();
    h.begin();
    await h.settle();
    assert.equal(h.calls.length, 2);
    assert.equal(h.kept().running?.blocked, 0);
  });

  test('an app that isn’t a browser, or none in front, is never asked', async () => {
    const h = harness({ front: 'com.example.chat' });
    h.work.start();
    h.begin();
    await h.tick();
    h.setFront(null);
    await h.tick();
    h.setFront('com.mozilla.firefox');
    await h.tick();
    assert.equal(h.looking(), true);
    assert.deepEqual(h.calls, []);
  });

  test('every Chromium browser is asked in its own words', async () => {
    const h = harness({ front: CHROME });
    h.work.start();
    h.begin();
    await h.settle();
    assert.equal(h.calls[1].script, replaceScript(CHROME)!.script);
  });

  test('one look at a time: a browser slow to answer isn’t asked again meanwhile', async () => {
    const h = harness();
    h.work.start();
    const release = h.hold();
    h.begin();
    await h.tick();
    await h.tick();
    assert.equal(h.calls.length, 1);
    release();
    await h.settle();
    await h.settle();
    assert.equal(h.calls.length, 2);
  });

  test('a browser that refuses is told of once a session, and asked again a minute on', async () => {
    const h = harness();
    h.failRead(
      'execution error: Not authorised to send Apple events to Safari. (-1743)',
    );
    h.work.start();
    h.begin();
    await h.settle();
    assert.deepEqual(h.told, [
      {
        title: 'Work Session',
        body: 'Allow Offlane to control Safari in System Settings › Privacy & Security › Automation to keep sites away.',
      },
    ]);
    await h.tick();
    h.at(T0 + REFUSED_RETRY_MS - 1);
    await h.tick();
    assert.equal(h.calls.length, 1);
    h.at(T0 + REFUSED_RETRY_MS);
    await h.tick();
    assert.equal(h.calls.length, 2);
    assert.equal(h.told.length, 1);
    // Allowed now: the page is replaced.
    h.failRead(null);
    h.at(T0 + 2 * REFUSED_RETRY_MS);
    await h.tick();
    assert.equal(h.calls.length, 4);
    assert.equal(h.kept().running?.blocked, 1);
  });

  test('a browser that refuses to have its tab replaced is told of too', async () => {
    const h = harness();
    h.reply('', 'execution error: Not authorised (-1743)');
    h.work.start();
    h.begin();
    await h.settle();
    assert.equal(h.told.length, 1);
    assert.equal(h.kept().running?.blocked, 0);
    await h.tick();
    assert.equal(h.calls.length, 2);
  });

  test('a browser that fails is left for the next look, without a word', async () => {
    const h = harness();
    h.failRead('execution error: Safari got an error (-1728)');
    h.work.start();
    h.begin();
    await h.settle();
    await h.tick();
    assert.equal(h.calls.length, 2);
    assert.deepEqual(h.told, []);
  });

  test('a session whose list names no site never looks', async () => {
    const h = harness({ list: 'Apps' });
    h.work.start();
    h.begin();
    assert.equal(h.looking(), false);
    await h.settle();
    assert.deepEqual(h.calls, []);
  });

  test('no look on a break; it starts again as the break ends', async () => {
    const h = harness();
    h.work.start();
    h.begin();
    await h.settle();
    h.at(T0 + MINUTE);
    h.work.pause(5);
    assert.equal(h.looking(), false);
    h.at(T0 + 6 * MINUTE);
    h.runDue();
    assert.equal(h.looking(), true);
  });

  test('looking stops as the session ends, early or on time', async () => {
    const h = harness();
    h.work.start();
    h.begin();
    await h.settle();
    h.at(T0 + 50 * MINUTE);
    h.runDue();
    assert.equal(h.looking(), false);
    assert.equal(h.kept().running, null);
    assert.equal(h.kept().history[0].blocked, 1);
    h.begin();
    assert.equal(h.looking(), true);
    h.work.end();
    h.work.end();
    assert.equal(h.looking(), false);
  });

  test('a look under way when the session ends replaces nothing', async () => {
    const h = harness();
    h.work.start();
    const release = h.hold();
    h.begin();
    h.work.end();
    h.work.end();
    release();
    await h.settle();
    assert.equal(h.calls.length, 1);
  });

  test('nothing is looked at with the launcher off, or in the tests’ hidden mode', async () => {
    const off = harness();
    off.begin();
    assert.equal(off.looking(), false);
    off.work.start();
    assert.equal(off.looking(), true);
    off.work.stop();
    assert.equal(off.looking(), false);
    assert.equal(off.stops(), 1);

    const hidden = harness({ hidden: true });
    hidden.work.start();
    hidden.begin();
    await hidden.tick();
    assert.equal(hidden.looking(), false);
    assert.deepEqual(hidden.calls, []);
  });

  test('a paired add-on is told first, and its browsers aren’t asked', async () => {
    const h = harness({ bridge: () => [SAFARI] });
    h.work.start();
    h.begin();
    await h.settle();
    assert.deepEqual(h.toldBridge, [
      {
        session: h.kept().running!.id,
        goal: 'Write the report',
        mode: 'block',
        sites: BLOCK.sites,
        endsAt: T0 + 50 * MINUTE,
      },
    ]);
    assert.deepEqual(h.calls, []);
    // Another browser the add-on isn't in is still asked.
    h.setFront(CHROME);
    await h.tick();
    assert.equal(h.calls.length, 2);
    // Told of the break: nothing is kept away on one.
    h.at(T0 + MINUTE);
    h.work.pause(5);
    assert.equal(h.toldBridge.length, 2);
    assert.equal(h.toldBridge[1], null);
  });

  test('an add-on that throws leaves the browsers to the scripts', async () => {
    const h = harness({
      bridge: () => {
        throw new Error('gone');
      },
    });
    h.work.start();
    h.begin();
    await h.settle();
    assert.equal(h.calls.length, 2);
  });
});
