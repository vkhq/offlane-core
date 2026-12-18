import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { NO_BROWSER, type TabAnswer } from '../../src/launcher/browserTab';
import { Quicklinks } from '../../src/launcher/features/quicklinks';
import { DISK, type DiskLook, reachesFolder } from '../../src/folder/reach';
import { type FolderGuard, LauncherStore } from '../../src/launcher/store';
import { Views } from '../../src/launcher/views';
import {
  automaticIcon,
  exportQuicklinks,
  matchAlias,
  MAX_QUICKLINKS,
  nameOfLink,
  planImport,
  type Quicklink,
  quicklinkErrors,
  quicklinkItem,
  readQuicklink,
  readQuicklinkImport,
  summaryOf,
  taggedWith,
  tagQuery,
  targetKind,
  wholeTemplate,
} from '../../shared/launcher/quicklinks';
import { quicklinkLibrary } from '../../shared/launcher/quicklinks-library';
import type { FormView, ViewPatch } from '../../shared/launcher/views';

const yt: Quicklink = {
  id: 'yt',
  name: 'YouTube',
  template: 'https://www.youtube.com/results?search_query={query}',
  alias: 'yt',
};

describe('the model', () => {
  test('what a template names is told from its own text', () => {
    const kinds: [string, ReturnType<typeof targetKind>][] = [
      ['https://e.com', 'web'],
      ['HTTP://e.com', 'web'],
      ['file:///tmp', 'file'],
      ['/tmp', 'path'],
      ['~/Movies', 'path'],
      ['~', 'path'],
      ['dict://{query}', 'other'],
      ['mailto:{query}', 'other'],
      ['javascript:alert(1)', null],
      ['JavaScript:alert(1)', null],
      ['data:text/html,x', null],
      ['{query}', null],
      ['{query}://x', null],
      ['relative/path', null],
      ['', null],
    ];
    for (const [template, kind] of kinds) {
      assert.equal(targetKind(template), kind, template);
    }
  });

  test('a web address without https:// gets one', () => {
    assert.equal(
      wholeTemplate(' example.com/{query} '),
      'https://example.com/{query}',
    );
    assert.equal(wholeTemplate('localhost:3000'), 'https://localhost:3000');
    for (const whole of ['/tmp', '~/x', 'dict://x', 'http://a.b', 'word']) {
      assert.equal(wholeTemplate(whole), whole);
    }
  });

  test('what is wrong is said by field', () => {
    const wrong = (change: Partial<Quicklink>, others: Quicklink[] = []) =>
      quicklinkErrors({ ...yt, ...change }, others);
    assert.deepEqual(wrong({}), {});
    assert.ok(wrong({ name: '' }).name);
    assert.ok(wrong({ name: 'x'.repeat(81) }).name);
    for (const template of [
      '',
      'word',
      '{query}',
      'javascript:x',
      'https://',
      'https://e.com/\n',
      'https://e.com/{selection}',
      'https://e.com/{selection | trim}',
      'https://e.com/{clipboard | shout}',
      'https://e.com/{date format="{time}"}',
      'https://e.com/{date offset="soon"}',
      'https://e.com/{query}{argument name="a"}{argument name="b"}{argument name="c"}',
      `https://e.com/${'x'.repeat(2000)}`,
    ]) {
      assert.ok(wrong({ template }).template, template);
    }
    for (const alias of ['', 'a  b', 'f', 'O', 'a', '-x', 'x'.repeat(41)]) {
      assert.ok(wrong({ alias }).alias, alias);
    }
    assert.ok(wrong({ alias: 'YT' }, [{ ...yt, id: 'other' }]).alias);
    assert.deepEqual(wrong({ alias: 'über-2.0' }), {});
  });

  test('every one in the library is sound, its id and alias its own', () => {
    assert.ok(quicklinkLibrary.length >= 20);
    const kept: Quicklink[] = [];
    for (const entry of quicklinkLibrary) {
      const link = readQuicklink(
        { ...entry, template: entry.template || '/tmp' },
        kept,
      );
      assert.ok(link, entry.id);
      assert.equal(link.alias, entry.alias, entry.id);
      kept.push(link);
    }
  });
});

describe('aliases', () => {
  const links = [
    summaryOf(yt),
    summaryOf({ id: 'home', name: 'Home', template: '~/', alias: 'h' }),
    summaryOf({
      id: 'tr',
      name: 'Translate',
      template: 'https://e.com/{argument name="to" default="en"}/{query}',
      alias: 'tr',
    }),
    summaryOf({
      id: 'repo',
      name: 'Repo',
      template: 'https://e.com/{argument name="owner"}/{argument name="repo"}',
      alias: 'repo',
    }),
    summaryOf({ id: 'none', name: 'None', template: 'https://e.com/{query}' }),
  ];
  const matched = (query: string) => {
    const match = matchAlias(query, links);
    return match && [match.link.id, match.args];
  };

  test('what follows one fills {query}, or the first thing asked for', () => {
    assert.deepEqual(matched('yt cats'), ['yt', { query: 'cats' }]);
    assert.deepEqual(matched('YT  funny cats '), [
      'yt',
      { query: 'funny cats' },
    ]);
    assert.deepEqual(matched('tr hello'), ['tr', { query: 'hello' }]);
    assert.deepEqual(matched('repo vercel'), ['repo', { owner: 'vercel' }]);
  });

  test('alone, it is just the quicklink', () => {
    assert.deepEqual(matched('yt'), ['yt', {}]);
    assert.deepEqual(matched('yt '), ['yt', {}]);
    assert.deepEqual(matched('h'), ['home', {}]);
  });

  test('one may be several words, and the longer wins', () => {
    const several = [
      ...links,
      summaryOf({
        id: 'music',
        name: 'YT Music',
        template: 'https://e.com/{query}',
        alias: 'yt music',
      }),
    ];
    const id = (query: string) => {
      const match = matchAlias(query, several);
      return match && [match.link.id, match.text];
    };
    assert.deepEqual(id('yt music abba'), ['music', 'abba']);
    assert.deepEqual(id('YT  Music'), ['music', '']);
    assert.deepEqual(id('yt musical'), ['yt', 'musical']);
    assert.deepEqual(id('yt mus'), ['yt', 'mus']);
  });

  test('no other text is taken for one', () => {
    for (const query of [
      '',
      ' ',
      'ytcats',
      'y',
      'cats yt',
      'h more',
      'none x',
    ]) {
      assert.equal(matched(query), null, query);
    }
  });

  test('its row says what it is filled with, and fills in only if it can', () => {
    const row = quicklinkItem(links[0], 'cats');
    assert.deepEqual(
      [row.id, row.title, row.subtitle, row.actions[0]],
      ['quicklink:yt', 'YouTube', 'cats', 'open'],
    );
    assert.ok(row.actions.includes('fill'));
    assert.ok(!quicklinkItem(links[1]).actions.includes('fill'));
    // Where it goes is never told.
    assert.ok(!JSON.stringify(links[0]).includes('youtube.com'));
  });
});

const dir = mkdtempSync(path.join(tmpdir(), 'quicklinks-'));
const stores: LauncherStore[] = [];
after(() => {
  for (const store of stores) store.flush();
  rmSync(dir, { recursive: true, force: true });
});
let made = 0;

/** The feature, with everything that opens something noted instead. */
function setup(...links: Quicklink[]) {
  const store = new LauncherStore(path.join(dir, `${++made}.json`));
  stores.push(store);
  for (const link of links) store.saveQuicklink(link);
  const done: string[] = [];
  const asked: string[] = [];
  const chosen: { file: string | null } = { file: null };
  /** What asking for the browser's tab gives; null as no browser in front. */
  const tab: { answer: TabAnswer | null; asked: number } = {
    answer: {
      kind: 'tab',
      tab: {
        url: 'https://www.example.com/a?b={c}',
        title: 'An Example',
        domain: 'example.com',
      },
    },
    asked: 0,
  };
  const patches: ViewPatch[] = [];
  const views = new Views((patch) => patches.push(patch));
  /** Links still being taken in from the Offlane folder: not listed. */
  const hidden = new Set<string>();
  /** The Offlane folder's guard, once one is in use. */
  const folder: { guard: FolderGuard | null } = { guard: null };
  const quicklinks = new Quicklinks({
    store,
    views,
    apps: () => [
      {
        bundleId: 'com.b',
        name: 'Browser',
        path: dir,
        altNames: [],
        mtime: 1,
      } as never,
    ],
    home: homedir(),
    saveFolder: () => dir,
    locale: () => 'en-US',
    readClipboard: () => ' copied text\n',
    hidePanel: async () => void done.push('hide'),
    openLink: async (url) => void done.push(url),
    openPath: async (target) => {
      done.push(target);
      return '';
    },
    openIn: async (appPath, target) => void done.push(`${appPath} ${target}`),
    hasHandler: async (url) => url.startsWith('dict:'),
    defaultApp: async (url) => {
      asked.push(url);
      if (url.startsWith('nope:')) throw new Error('none');
      // A browser that isn't among the apps listed.
      if (url.startsWith('https://elsewhere.example/')) {
        return {
          name: 'Other Browser',
          path: '/Applications/Other Browser.app',
          icon: () => 'data:image/png;c',
        };
      }
      return url.startsWith('http')
        ? { name: 'Browser.app', path: dir, icon: () => 'data:image/png;x' }
        : { name: 'Other', path: '/Other.app', icon: () => 'data:image/png;y' };
    },
    held: (id) => store.quicklinkHold(id) !== undefined,
    listed: () => store.quicklinks().filter(({ id }) => !hidden.has(id)),
    folder: () => folder.guard,
    approve: (id) => store.approveQuicklink(id),
    chooseFile: async () => chosen.file,
    chooseImport: async () => chosen.file,
    reveal: async (file) => void done.push(`reveal ${file}`),
    today: () => '2026-12-07',
    browserTab: async () => {
      tab.asked += 1;
      if (!tab.answer) throw new Error(NO_BROWSER);
      return tab.answer;
    },
  });
  const submit = (pushed: unknown, values: object) => {
    const { viewId, view } = pushed as { viewId: string; view: FormView };
    const start = Object.fromEntries(
      view.fields.map(({ id, value }) => [id, value]),
    );
    return views.submit(viewId, { ...start, ...values });
  };
  return {
    store,
    hidden,
    folder,
    done,
    patches,
    quicklinks,
    submit,
    views,
    asked,
    chosen,
    tab,
  };
}

const link = (template: string, more: Partial<Quicklink> = {}): Quicklink => ({
  id: 'x',
  name: 'X',
  template,
  ...more,
});

describe('opening', () => {
  const opened = async (
    template: string,
    args: Record<string, string> = {},
    more: Partial<Quicklink> = {},
  ) => {
    const { quicklinks, done } = setup(link(template, more));
    await quicklinks.open('x', args, '');
    assert.equal(done[0], 'hide');
    return done.slice(1);
  };
  const refused = async (template: string, why: RegExp, more = {}) => {
    const { quicklinks, done } = setup(link(template, more));
    await assert.rejects(quicklinks.open('x', {}, ''), why);
    // Nothing happened, and the panel is there to say so.
    assert.deepEqual(done, []);
  };

  test('one from the Offlane folder that would run something opens only once approved here', async () => {
    const { quicklinks, store, done } = setup(
      link('https://e.com', { openWith: dir }),
    );
    store.holdQuicklink('x', 'a'.repeat(64));
    const row = quicklinks.summaries()[0]!;
    assert.equal(row.needsApproval, true);
    assert.equal(quicklinkItem(row).subtitle, 'Needs approval on this Mac');
    // The first ↵ asks, and nothing is opened.
    const asked = await quicklinks.open('x', {}, '', 'panel');
    assert.equal(asked.kind, 'done');
    assert.equal((asked as { confirm?: boolean }).confirm, true);
    // It says what it opens, and in what.
    assert.equal(
      (asked as { toast?: string }).toast,
      `“X” came from the Offlane folder and opens https://e.com/ in ${path.basename(dir)}: press ↵ again to trust it and open it`,
    );
    assert.deepEqual(done, []);
    assert.ok(store.quicklinkHold('x'));
    // The second ↵ approves it, here, and opens it.
    await quicklinks.open('x', {}, '', 'panel');
    assert.deepEqual(done, ['hide', `${dir} https://e.com/`]);
    assert.equal(store.quicklinkHold('x'), undefined);
    assert.equal(quicklinks.summaries()[0]!.needsApproval, undefined);
    // From then on, one ↵ opens it.
    await quicklinks.open('x', {}, '', 'panel');
    assert.equal(done.length, 4);
  });

  test('a held one asks once Tab has filled it in, saying where it goes', async () => {
    const { quicklinks, store, done, submit } = setup(
      link(`${path.dirname(dir)}/{query}`),
    );
    store.holdQuicklink('x', 'b'.repeat(64));
    const form = await quicklinks.fillIn('x', {}, 'panel');
    assert.deepEqual(done, []);
    const asked = (await submit(form, { arg0: path.basename(dir) })) as {
      confirm?: boolean;
      toast?: string;
    };
    assert.equal(asked.confirm, true);
    // The path as filled in, not only the link's name.
    assert.ok(asked.toast?.includes(`opens ${dir}:`), String(asked.toast));
    assert.deepEqual(done, []);
    assert.ok(store.quicklinkHold('x'));
    // Filled in another way, it asks again: what was asked about isn't
    // what would open.
    const other = await quicklinks.fillIn('x', {}, 'panel');
    const again = (await submit(other, { arg0: 'elsewhere' })) as {
      confirm?: boolean;
    };
    assert.equal(again.confirm, true);
    assert.ok(store.quicklinkHold('x'));
  });

  test('a held one is refused from a hotkey or a link, and only the panel approves it', async () => {
    const { quicklinks, store, done } = setup(
      link('https://e.com/{query}', { openWith: dir }),
    );
    store.holdQuicklink('x', 'c'.repeat(64));
    // Two presses of its hotkey, two of a link to it, or another quicklink
    // opening that link: there is nowhere to ask, so each is refused.
    for (const from of ['hotkey', 'hotkey', 'link', 'link'] as const) {
      await assert.rejects(
        quicklinks.open('x', { query: 'a' }, '', from),
        /from the launcher first, to approve it/,
      );
      assert.throws(
        () => quicklinks.fillIn('x', {}, from),
        /from the launcher first/,
      );
    }
    // A caller that doesn't say where it came from is taken for a link.
    await assert.rejects(quicklinks.open('x', { query: 'a' }, ''), /first/);
    assert.deepEqual(done, []);
    assert.ok(store.quicklinkHold('x'));
    // None of those counted: the panel's first ↵ still only asks.
    const asked = (await quicklinks.open('x', { query: 'a' }, '', 'panel')) as {
      confirm?: boolean;
    };
    assert.equal(asked.confirm, true);
    // A hotkey between the panel's two presses approves nothing.
    await assert.rejects(quicklinks.open('x', { query: 'a' }, '', 'hotkey'));
    assert.ok(store.quicklinkHold('x'));
    await quicklinks.open('x', { query: 'a' }, '', 'panel');
    assert.equal(store.quicklinkHold('x'), undefined);
    // Approved, it opens from a hotkey too.
    await quicklinks.open('x', { query: 'b' }, '', 'hotkey');
    assert.deepEqual(done, [
      'hide',
      `${dir} https://e.com/a`,
      'hide',
      `${dir} https://e.com/b`,
    ]);
  });

  test('one made on this Mac opens at the first ↵', async () => {
    const { quicklinks, done } = setup(
      link('https://e.com', { openWith: dir }),
    );
    assert.equal(quicklinks.summaries()[0]!.needsApproval, undefined);
    await quicklinks.open('x', {}, '');
    assert.deepEqual(done, ['hide', `${dir} https://e.com/`]);
  });

  test('a web link, its values encoded', async () => {
    assert.deepEqual(await opened(yt.template, { query: 'cats & dogs' }), [
      'https://www.youtube.com/results?search_query=cats%20%26%20dogs',
    ]);
    assert.deepEqual(await opened('https://e.com/{clipboard}'), [
      'https://e.com/copied%20text',
    ]);
    // Read when it is changed on its way in, too.
    assert.deepEqual(await opened('https://e.com/{clipboard | uppercase}'), [
      'https://e.com/COPIED%20TEXT',
    ]);
  });

  test('{calculator} is the last answer copied, or nothing', async () => {
    const { quicklinks, store, done } = setup(
      link('https://e.com/{calculator}'),
    );
    await quicklinks.open('x', {}, '');
    store.recordCalc({ result: '50 %', copy: '50 %', expression: 'x' });
    await quicklinks.open('x', {}, '');
    assert.deepEqual(
      done.filter((what) => what !== 'hide'),
      ['https://e.com/', 'https://e.com/50%20%25'],
    );
  });

  test('in an app, if it has one', async () => {
    assert.deepEqual(await opened('https://e.com', {}, { openWith: dir }), [
      `${dir} https://e.com/`,
    ]);
    assert.deepEqual(await opened('foo://x', {}, { openWith: dir }), [
      `${dir} foo://x`,
    ]);
    await refused('https://e.com', /Gone isn’t installed/, {
      openWith: '/nowhere/Gone.app',
    });
  });

  test('a path or file: URL, if it is there', async () => {
    assert.deepEqual(
      await opened(`${path.dirname(dir)}/{query}`, {
        query: path.basename(dir),
      }),
      [dir],
    );
    assert.deepEqual(await opened(`file://${dir}`), [dir]);
    assert.deepEqual(await opened('~'), [homedir()]);
    assert.deepEqual(await opened(dir, {}, { openWith: dir }), [
      `${dir} ${dir}`,
    ]);
    await refused('/nowhere/at/all', /nothing at \/nowhere\/at\/all/);
    await refused('file://host/x', /isn’t a file on this Mac/);
  });

  test('another scheme, only if an app opens it', async () => {
    assert.deepEqual(await opened('dict://{query}', { query: 'a b' }), [
      'dict://a%20b',
    ]);
    await refused('foo://x', /No app here opens foo: links/);
  });

  test('its use is remembered once it opens', async () => {
    const { quicklinks, store } = setup(yt);
    await quicklinks.open('yt', {}, 'yt');
    assert.deepEqual(store.snapshot().frecency, {});
    await quicklinks.open('yt', { query: 'cats' }, 'yt');
    assert.deepEqual(Object.keys(store.snapshot().frecency), ['quicklink:yt']);
    assert.deepEqual(Object.keys(store.snapshot().affinity), ['y', 'yt']);
  });

  test('what it needs and hasn’t is asked for, then it opens', async () => {
    const template =
      'https://e.com/{argument name="to" options="en,fr" default="fr"}/{query}?d={argument name="extra"}';
    const { quicklinks, done, submit } = setup(link(template));
    const asked = await quicklinks.open('x', { query: 'hi' }, '');
    assert.ok(asked.kind === 'push' && asked.view.type === 'form');
    assert.deepEqual(
      asked.view.fields.map(({ label }) => label),
      ['Extra'],
    );
    assert.deepEqual(done, []);
    await submit(asked, { arg0: 'z' });
    assert.deepEqual(done, ['hide', 'https://e.com/fr/hi?d=z']);
  });

  test('Tab asks for everything, with what is known filled in', async () => {
    const template =
      'https://e.com/{argument name="to" options="en,fr" default="fr"}/{query}';
    const { quicklinks, done, submit } = setup(link(template));
    const asked = await quicklinks.fillIn('x', { query: 'hi' });
    assert.ok(asked.kind === 'push' && asked.view.type === 'form');
    assert.deepEqual(
      asked.view.fields.map(({ kind, value }) => [kind, value]),
      [
        ['dropdown', 'fr'],
        ['text', 'hi'],
      ],
    );
    await submit(asked, { arg0: 'en' });
    assert.deepEqual(done, ['hide', 'https://e.com/en/hi']);
  });

  test('one deleted meanwhile isn’t opened', async () => {
    const { quicklinks, submit, done } = setup(yt);
    const asked = await quicklinks.open('yt', {}, '');
    quicklinks.remove('yt');
    await assert.rejects(submit(asked, { arg0: 'x' }), /any more/);
    await assert.rejects(quicklinks.open('yt', {}, ''), /any more/);
    assert.deepEqual(done, []);
  });
});

describe('making and changing', () => {
  test('a form makes one', async () => {
    const { quicklinks, store, submit } = setup();
    const result = await submit(quicklinks.form(), {
      template: 'youtube.com/results?search_query={query}',
      alias: ' my  yt ',
      openWith: 'com.b',
    });
    assert.deepEqual(result, {
      kind: 'done',
      hide: false,
      pop: true,
      toast: 'Quicklink created',
    });
    const [{ id, ...kept }] = store.quicklinks();
    assert.match(id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(kept, {
      // Left without a name, its alias names it.
      name: 'my yt',
      template: 'https://youtube.com/results?search_query={query}',
      alias: 'my yt',
      openWith: dir,
      // Its app by bundle id too, so it is found on another Mac.
      openWithBundleId: 'com.b',
    });
    assert.ok(quicklinks.summaries()[0].iconKey);
  });

  test('one not listed yet can’t be found, opened, or have its alias count', async () => {
    const { quicklinks, store, submit, hidden, done } = setup(yt);
    hidden.add(yt.id);
    assert.equal(quicklinks.get(yt.id), undefined);
    assert.deepEqual(quicklinks.summaries(), []);
    for (const from of ['panel', 'hotkey', 'link'] as const) {
      await assert.rejects(
        quicklinks.open(yt.id, { query: 'a' }, '', from),
        /isn’t there any more/,
      );
    }
    assert.deepEqual(done, []);
    // Its alias is free for one made meanwhile.
    const made = await submit(quicklinks.form(), {
      template: 'https://e.com/{query}',
      alias: yt.alias,
    });
    assert.equal(made.kind, 'done');
    assert.equal(store.quicklinks().length, 2);
    // Once listed, it is there.
    hidden.clear();
    assert.equal(quicklinks.get(yt.id)?.name, yt.name);
  });

  test('what is wrong comes back, and nothing is kept', async () => {
    const { quicklinks, store, submit } = setup(yt);
    const result = await submit(quicklinks.form(), {
      template: 'javascript:x',
      alias: 'YT',
    });
    assert.ok(result.kind === 'errors');
    assert.deepEqual(Object.keys(result.errors), ['template', 'alias']);
    // A name is wrong only where it was typed; one left empty for a link
    // that isn't there yet is said at the link.
    const empty = await submit(quicklinks.form(), {});
    assert.ok(empty.kind === 'errors');
    assert.deepEqual(Object.keys(empty.errors), ['template']);
    const long = await submit(quicklinks.form(), {
      template: 'https://e.com',
      name: 'x'.repeat(81),
    });
    assert.ok(long.kind === 'errors');
    assert.deepEqual(long.errors, { name: 'That name is too long' });
    assert.deepEqual(store.quicklinks(), [yt]);
  });

  test('changing one keeps its id, its own alias, and an app that has gone', async () => {
    const before = { ...yt, openWith: '/nowhere/Gone.app' };
    const { quicklinks, store, submit } = setup(before);
    const form = quicklinks.form('yt');
    assert.ok(form.kind === 'push' && form.view.type === 'form');
    assert.match(JSON.stringify(form.view.fields), /Gone \(not found\)/);
    // Apps come with their icon's key; the others have none to come.
    const choice = form.view.fields.find(({ id }) => id === 'openWith');
    assert.ok(choice?.kind === 'dropdown');
    assert.deepEqual(
      choice.options.map(({ value, iconKey }) => [value, Boolean(iconKey)]),
      [
        ['', false],
        ['keep', false],
        ['com.b', true],
      ],
    );
    // It came with a name of its own, which stays.
    await submit(form, { alias: 'tube' });
    assert.deepEqual(store.quicklinks(), [{ ...before, alias: 'tube' }]);
    await submit(quicklinks.form('yt'), { openWith: '' });
    assert.deepEqual(store.quicklinks(), [
      { id: 'yt', name: 'YouTube', template: yt.template, alias: 'tube' },
    ]);
  });

  test('the form shows its own name and alias apart, neither one needed', () => {
    const { alias: _none, ...named } = yt;
    const { quicklinks } = setup(named);
    const form = quicklinks.form('yt');
    assert.ok(form.kind === 'push' && form.view.type === 'form');
    const field = (id: string) =>
      form.view.type === 'form'
        ? form.view.fields.find((one) => one.id === id)
        : undefined;
    assert.deepEqual(
      [field('name')?.value, field('alias')?.value],
      ['YouTube', ''],
    );
    for (const id of ['name', 'alias']) {
      const one = field(id);
      assert.ok(one?.kind === 'text' && !one.required, id);
    }
    // An empty alias box reads as an example, not as an alias kept.
    const alias = field('alias');
    assert.ok(alias?.kind === 'text');
    assert.equal(alias.placeholder, 'e.g. yt');
  });

  test('saving one as it is writes no alias it didn’t have', async () => {
    const { alias: _none, ...named } = yt;
    const { quicklinks, store, submit } = setup(named);
    await submit(quicklinks.form('yt'), {});
    assert.deepEqual(store.quicklinks(), [named]);
    // Nor changes the name and alias of one that has both, the same or not.
    for (const before of [yt, { ...yt, name: 'yt' }]) {
      const again = setup(before);
      await again.submit(again.quicklinks.form('yt'), {});
      assert.deepEqual(again.store.quicklinks(), [before]);
    }
  });

  test('saving one as it is keeps a name from elsewhere just as it was', async () => {
    // A file in the Offlane folder can give it a name the form would tidy.
    for (const name of ['You  Tube', 'You\u200FTube', 'YouTube\t']) {
      const before = { ...yt, name };
      const { quicklinks, store, submit } = setup(before);
      await submit(quicklinks.form('yt'), {});
      assert.deepEqual(store.quicklinks(), [before], JSON.stringify(name));
    }
  });

  test('an alias typed is kept, and one cleared is gone, the name as it was', async () => {
    const { alias: _none, ...named } = yt;
    const { quicklinks, store, submit } = setup(named);
    await submit(quicklinks.form('yt'), { alias: ' my  tube ' });
    assert.deepEqual(store.quicklinks(), [{ ...named, alias: 'my tube' }]);
    await submit(quicklinks.form('yt'), { alias: '' });
    assert.deepEqual(store.quicklinks(), [named]);
    assert.ok(!('alias' in store.quicklinks()[0]));
    // A name typed is kept beside it, made plain.
    await submit(quicklinks.form('yt'), {
      name: ' Tube\u202E \n Search ',
      alias: 'ts',
    });
    assert.deepEqual(store.quicklinks(), [
      { ...named, name: 'Tube Search', alias: 'ts' },
    ]);
  });

  test('one with no name of its own still gets one', async () => {
    const { quicklinks, store, submit } = setup();
    await submit(quicklinks.form(), {
      template: 'www.example.com/search?q={query}',
    });
    assert.deepEqual(
      store.quicklinks().map(({ name, alias }) => [name, alias]),
      [['example.com', undefined]],
    );
    // A name cleared on one it had is taken from its alias, else its link.
    const { quicklinks: more, store: kept, submit: send } = setup(yt);
    await send(more.form('yt'), { name: '' });
    assert.equal(kept.quicklinks()[0].name, 'yt');
    await send(more.form('yt'), { name: '', alias: '' });
    assert.deepEqual(kept.quicklinks(), [
      { id: 'yt', name: 'youtube.com', template: yt.template },
    ]);
  });

  test('a name from a link: its site, its file or folder, or its scheme', () => {
    for (const [template, name] of [
      ['https://www.youtube.com/results?search_query={query}', 'youtube.com'],
      ['https://docs.example.com:8080/a', 'docs.example.com'],
      ['~/Movies', 'Movies'],
      ['~/Movies/{query}', 'Movies'],
      ['/', '/'],
      ['file:///Users/me/My%20Notes/', 'My Notes'],
      ['file:///a/b%0Ac', 'b c'],
      ['file:///a/%E0%A4%A', 'file:///a/%E0%A4%A'],
      ['dict://{query}', 'dict'],
      ['https://{query}.example.com/', 'example.com'],
      ['https://{query}/', 'https://{query}/'],
    ]) {
      assert.equal(nameOfLink(template), name, template);
    }
    assert.equal(nameOfLink(`~/${'x'.repeat(79)}😀`), 'x'.repeat(79));
  });

  test('there can be 200', () => {
    const links = Array.from({ length: 200 }, (_, n) =>
      link('https://e.com', { id: `l${n}` }),
    );
    const { quicklinks, store } = setup(...links);
    assert.throws(() => quicklinks.form(), /200/);
    assert.throws(() => quicklinks.add('library:google'), /200/);
    assert.throws(() => store.saveQuicklink(yt), /200/);
    assert.ok(quicklinks.form('l0'));
  });

  test('the list of them follows what is changed', async () => {
    const { quicklinks, patches, submit } = setup(yt);
    const view = quicklinks.editView();
    assert.ok(view.kind === 'push' && view.view.type === 'list');
    assert.deepEqual(view.view.sections[0].items[0].actions, [
      'edit',
      'delete',
    ]);
    await submit(quicklinks.form('yt'), { alias: 'tube' });
    quicklinks.remove('yt');
    assert.deepEqual(
      patches.map((patch) =>
        patch.op === 'set-items'
          ? patch.payload[0].items.map(({ title }) => title)
          : null,
      ),
      [['YouTube'], []],
    );
  });
});

describe('the form', () => {
  const opened = () => {
    const all = setup(yt);
    const form = all.quicklinks.form();
    assert.ok(form.kind === 'push' && form.view.type === 'form');
    return { ...all, viewId: form.viewId, view: form.view };
  };

  test('knows the app a link opens in by itself', async () => {
    const { views, viewId, view, asked } = opened();
    assert.equal(view.resolvesFrom, 'template');
    const first = (text: string) =>
      views.resolveForm(viewId, text).then(({ openWith }) => openWith);
    const browser = await first('youtube.com/results?search_query={query}');
    // Named and drawn as the list has it.
    assert.deepEqual([browser.value, browser.label], ['', 'Browser']);
    assert.ok(browser.iconKey && !browser.iconUrl);
    assert.deepEqual(asked, ['https://youtube.com/results?search_query=x']);
    // What the change from Finder means is said under the field.
    assert.equal(browser.hint, 'Opens in Browser, your default browser');
    asked.length = 0;
    // So too for a browser that isn't among the apps, by its own name.
    assert.deepEqual(await first('https://elsewhere.example/{query}'), {
      value: '',
      label: 'Other Browser',
      iconUrl: 'data:image/png;c',
      hint: 'Opens in Other Browser, your default browser',
    });
    asked.length = 0;
    // Anything but a web link opens in no browser, and says nothing.
    assert.equal((await first('dict://{query}')).hint, undefined);
    asked.length = 0;
    assert.deepEqual(await first('~/Movies'), {
      value: '',
      label: 'Other',
      iconUrl: 'data:image/png;y',
    });
    assert.match(asked[0], /^file:\/\/\/.*\/Movies$/);
    for (const text of ['', 'word', 'javascript:x', 'nope://x', 'https://']) {
      assert.deepEqual(await first(text), { value: '', label: 'Finder' }, text);
    }
  });

  test('puts in a chosen file as a link, none of it a placeholder', async () => {
    const { views, viewId, chosen } = opened();
    assert.equal(await views.formTool(viewId, 'file'), null);
    chosen.file = '/a b/{query}.mov';
    const result = await views.formTool(viewId, 'file');
    assert.deepEqual(result, {
      kind: 'text',
      text: 'file:///a%20b/%7Bquery%7D.mov',
    });
  });

  test('opens a guide over itself', async () => {
    const { views, viewId, view } = opened();
    assert.equal(view.aside, 'Quicklinks Guide');
    const guide = await views.formTool(viewId, 'aside');
    assert.ok(guide?.kind === 'push' && guide.view.type === 'detail');
    // The folder an export goes to is named as Settings names it.
    assert.match(
      (guide.view as { markdown: string }).markdown,
      /a JSON file in your Download Folder\n/,
    );
    // It can still be sent.
    await assert.doesNotReject(views.resolveForm(viewId, ''));
  });

  test('anything else asked of it is refused', async () => {
    const { views, viewId } = opened();
    for (const [id, tool] of [
      [viewId, 'nope'],
      [viewId, 'constructor'],
      [viewId, undefined],
      ['nope', 'file'],
    ]) {
      await assert.rejects(views.formTool(id, tool));
    }
    await assert.rejects(views.resolveForm('nope', ''));
    await assert.rejects(views.resolveForm(viewId, 5));
    await assert.rejects(views.resolveForm(viewId, 'x'.repeat(4001)));
    views.clear();
    await assert.rejects(views.formTool(viewId, 'file'));
  });

  test('keeps an icon and tags, and shows them again', async () => {
    const { quicklinks, store, submit } = setup();
    await submit(quicklinks.form(), {
      alias: 'Work',
      template: 'https://e.com',
      icon: 'calendar',
      tags: 'work, Team ,work,,',
      openWith: 'com.b',
    });
    const [kept] = store.quicklinks();
    assert.equal(kept.icon, 'calendar');
    assert.deepEqual(kept.tags, ['work', 'Team']);
    const [summary] = quicklinks.summaries();
    // The icon picked, rather than the app's.
    assert.deepEqual([summary.icon, summary.iconKey], ['calendar', undefined]);
    assert.ok(quicklinkItem(summary).keywords?.includes('Team'));
    const form = quicklinks.form(kept.id);
    assert.ok(form.kind === 'push' && form.view.type === 'form');
    const value = (id: string) =>
      form.view.type === 'form' &&
      form.view.fields.find((field) => field.id === id)?.value;
    assert.deepEqual([value('icon'), value('tags')], ['calendar', 'work,Team']);
    await submit(form, { icon: '', tags: '' });
    const [plain] = store.quicklinks();
    assert.ok(!('icon' in plain) && !('tags' in plain));
  });

  test('odd icons and too many tags', async () => {
    const { quicklinks, store, submit } = setup();
    const fields = { alias: 'X', template: 'https://e.com' };
    const many = Array.from({ length: 11 }, (_, n) => `t${n}`).join(',');
    for (const tags of [many, 'x'.repeat(31)]) {
      const result = await submit(quicklinks.form(), { ...fields, tags });
      assert.ok(result.kind === 'errors' && result.errors.tags);
    }
    await submit(quicklinks.form(), { ...fields, icon: 'nope' });
    assert.ok(!('icon' in store.quicklinks()[0]));
    assert.deepEqual(readQuicklink({ ...yt, icon: 'nope', tags: [1] }, []), yt);
  });

  test('without one picked, the icon follows from the link', () => {
    for (const [text, icon] of [
      ['https://e.com', 'globe'],
      ['e.com', 'globe'],
      ['~/Movies', 'folder'],
      ['file:///tmp', 'folder'],
      ['dict://x', 'link'],
      ['', 'link'],
    ]) {
      assert.equal(automaticIcon(text), icon, text);
    }
  });
});

describe('the library', () => {
  test('adds one, which then leaves the list', () => {
    const { quicklinks, store, patches } = setup();
    const view = quicklinks.libraryView();
    assert.ok(view.kind === 'push' && view.view.type === 'list');
    const before = view.view.sections[0].items.length;
    assert.equal(before, quicklinkLibrary.length);
    const result = quicklinks.add('library:youtube');
    assert.ok(result.kind === 'done' && result.toast?.includes('yt'));
    assert.deepEqual(store.quicklinks()[0].alias, 'yt');
    const [patch] = patches;
    assert.ok(patch.op === 'set-items');
    assert.equal(patch.payload[0].items.length, before - 1);
    assert.throws(() => quicklinks.add('library:youtube'), /already/);
    assert.throws(() => quicklinks.add('library:nope'));
  });

  test('without its alias, if that is taken', () => {
    const { quicklinks, store } = setup(
      link('https://mine.com', { alias: 'yt' }),
    );
    quicklinks.add('library:youtube');
    assert.equal(store.quicklinks()[1].alias, undefined);
  });

  test('the save folder is where Offlane saves now', async () => {
    const { quicklinks, store, done } = setup();
    quicklinks.add('library:save-folder');
    await quicklinks.open(store.quicklinks()[0].id, {}, '');
    assert.deepEqual(done, ['hide', dir]);
  });
});

describe('tags, typed', () => {
  test('# and a word ask for a tag, with what follows to narrow it', () => {
    assert.deepEqual(tagQuery('#Work'), { tag: 'work', rest: '' });
    assert.deepEqual(tagQuery(' #work  jira board '), {
      tag: 'work',
      rest: 'jira board',
    });
    assert.deepEqual(tagQuery('#'), { tag: '', rest: '' });
    assert.equal(tagQuery('work'), null);
    assert.equal(tagQuery('c# docs'), null);
  });

  test('finds those whose tag starts so, by name; all tagged for # alone', () => {
    const links = [
      { name: 'Zed', tags: ['Work'] },
      { name: 'Jira', tags: ['play', 'workshop'] },
      { name: 'News', tags: ['reading'] },
      { name: 'Bare' },
    ];
    const names = (tag: string) => taggedWith(links, tag).map((l) => l.name);
    assert.deepEqual(names('work'), ['Jira', 'Zed']);
    assert.deepEqual(names('read'), ['News']);
    assert.deepEqual(names('ork'), []);
    assert.deepEqual(names(''), ['Jira', 'News', 'Zed']);
  });
});

describe('backup', () => {
  const full: Quicklink = {
    id: 'full',
    name: 'Docs',
    template: 'https://example.com/docs?q={query}',
    alias: 'docs',
    openWith: '/Applications/Browser.app',
    icon: 'globe',
    tags: ['Work', 'reading'],
  };
  let n = 0;
  const newId = () => `new-${++n}`;
  const entriesOf = (links: readonly Quicklink[]) => {
    const read = readQuicklinkImport(
      JSON.parse(JSON.stringify(exportQuicklinks(links))),
    );
    assert.ok(read);
    assert.deepEqual(read.leftOut, []);
    return read.entries;
  };

  test('what is exported comes back the same, under new ids', () => {
    const plain = link('~/Movies', { id: 'plain', name: 'Movies' });
    const file = exportQuicklinks([full, yt, plain]);
    assert.equal(JSON.stringify(file).includes('"id"'), false);
    const plan = planImport(
      [],
      entriesOf([full, yt, plain]),
      'keep-both',
      newId,
    );
    assert.equal(plan.added, 3);
    assert.equal(plan.clashes, 0);
    const strip = (one: Quicklink) => ({ ...one, id: '' });
    assert.deepEqual(plan.links.map(strip), [full, yt, plain].map(strip));
    assert.ok(plan.links.every(({ id }) => id.startsWith('new-')));
    // Each is one the store would read back.
    plan.links.forEach((one, index) =>
      assert.deepEqual(readQuicklink(one, plan.links.slice(0, index)), one),
    );
  });

  test('importing the same file again adds nothing', () => {
    const plan = planImport(
      [full, yt],
      entriesOf([full, yt]),
      'replace',
      newId,
    );
    assert.deepEqual(
      [plan.added, plan.replaced, plan.same, plan.clashes],
      [0, 0, 2, 0],
    );
    assert.deepEqual(plan.links, [full, yt]);
  });

  test('a bare list is read too; anything else, or a later version, isn’t', () => {
    assert.equal(
      readQuicklinkImport([{ name: 'A', template: 'e.com' }])?.entries[0]
        .template,
      'https://e.com',
    );
    for (const bad of [
      null,
      'text',
      7,
      {},
      { quicklinks: [] },
      { offlane: 'quicklinks', version: 2, quicklinks: [] },
      { offlane: 'snippets', version: 1, quicklinks: [] },
      { offlane: 'quicklinks', version: 1, quicklinks: {} },
    ]) {
      assert.equal(readQuicklinkImport(bad), null);
    }
  });

  test('a bad entry is left out, with why, and the rest are taken', () => {
    const read = readQuicklinkImport([
      { name: 'Fine', template: 'https://e.com', openWith: 'relative.app' },
      'text',
      { name: 'No Link' },
      { name: 'Script', template: 'javascript:alert(1)' },
      { name: 'Odd Alias', template: 'https://e.com', alias: 7 },
      { name: 'Odd Tags', template: 'https://e.com', tags: 'a,b' },
      {
        name: 'Many',
        template: 'https://e.com',
        tags: Array(11)
          .fill(0)
          .map((_, i) => `t${i}`),
      },
      { name: ' ', template: 'https://e.com' },
      { name: 'Icon', template: 'https://e.com', icon: 'nope', tags: null },
    ]);
    assert.ok(read);
    // An app that isn't a place on the Mac, or an icon there isn't, is
    // dropped; the link is kept.
    assert.deepEqual(read.entries, [
      { name: 'Fine', template: 'https://e.com', at: 1 },
      { name: 'Icon', template: 'https://e.com', at: 9 },
    ]);
    assert.deepEqual(read.leftOut, [
      { at: 2, reason: 'Not a quicklink' },
      { at: 3, name: 'No Link', reason: 'It needs a name and a link' },
      {
        at: 4,
        name: 'Script',
        reason: 'Link: Links of that kind can’t be opened',
      },
      { at: 5, name: 'Odd Alias', reason: 'Its alias isn’t text' },
      { at: 6, name: 'Odd Tags', reason: 'Its tags aren’t a list of words' },
      { at: 7, name: 'Many', reason: 'Tags: Use up to 10' },
      { at: 8, reason: 'Name: Give it a name' },
    ]);
  });

  test('only the first thousand of a file are looked at, and it says so', () => {
    const read = readQuicklinkImport(
      Array(1001).fill({ name: 'A', template: 'https://e.com' }),
    );
    assert.equal(read?.entries.length, 1000);
    assert.equal(read?.leftOut[0].at, 1001);
  });

  const incoming = [
    {
      at: 1,
      name: 'youtube',
      template: 'https://youtube.com/new?q={query}',
      alias: 'yt',
      tags: ['video'],
    },
  ];

  test('Keep Both: a clash is added beside, without the alias the other has', () => {
    const plan = planImport([yt], incoming, 'keep-both', () => 'n');
    assert.deepEqual([plan.added, plan.replaced, plan.clashes], [1, 0, 1]);
    assert.deepEqual(plan.links, [
      yt,
      {
        id: 'n',
        name: 'youtube',
        template: 'https://youtube.com/new?q={query}',
        tags: ['video'],
      },
    ]);
  });

  test('Replace: a clash takes the other’s place and id, alias and all', () => {
    const plan = planImport([full, yt], incoming, 'replace', () => 'n');
    assert.deepEqual([plan.added, plan.replaced, plan.clashes], [0, 1, 1]);
    assert.deepEqual(plan.links, [
      full,
      {
        id: 'yt',
        name: 'youtube',
        template: 'https://youtube.com/new?q={query}',
        alias: 'yt',
        tags: ['video'],
      },
    ]);
  });

  test('a clash is by name, however capitalised, or by alias alone', () => {
    const byAlias = [
      { at: 1, name: 'Tube', template: 'https://t.com', alias: 'YT' },
    ];
    assert.equal(planImport([yt], byAlias, 'keep-both', newId).clashes, 1);
    const neither = [{ at: 1, name: 'Tube', template: yt.template }];
    assert.equal(planImport([yt], neither, 'keep-both', newId).clashes, 0);
    // The one of its name is replaced, not the one that has its alias.
    const both = [
      { at: 1, name: 'Docs', template: 'https://d.com', alias: 'yt' },
    ];
    const plan = planImport([yt, full], both, 'replace', newId);
    assert.deepEqual(plan.links, [
      yt,
      { id: 'full', name: 'Docs', template: 'https://d.com' },
    ]);
  });

  test('an alias something else has is never taken, replacing or not', () => {
    const taken = (alias: string) => alias === 'yt';
    for (const choice of ['keep-both', 'replace'] as const) {
      const plan = planImport([], incoming, choice, () => 'n', taken);
      assert.equal(plan.links[0].alias, undefined);
    }
  });

  test('past 200, the rest are left out; replacing still works', () => {
    const many = Array.from({ length: MAX_QUICKLINKS }, (_, i) =>
      link('https://e.com', { id: `l${i}`, name: `L${i}` }),
    );
    const plan = planImport(
      many,
      [
        { at: 1, name: 'Extra', template: 'https://x.com' },
        { at: 2, name: 'l0', template: 'https://y.com' },
      ],
      'replace',
      newId,
    );
    assert.equal(plan.links.length, MAX_QUICKLINKS);
    assert.equal(plan.links[0].template, 'https://y.com');
    assert.deepEqual(plan.leftOut, [
      { at: 1, name: 'Extra', reason: 'There can be 200 quicklinks at most' },
    ]);
  });

  test('exporting writes a file in the save folder, never over another', async () => {
    const { quicklinks, done } = setup(full, yt);
    const first = path.join(dir, 'Quicklinks 2026-12-07.json');
    writeFileSync(first, 'mine');
    await quicklinks.exportFile();
    const second = path.join(dir, 'Quicklinks 2026-12-07 2.json');
    assert.deepEqual(done, ['hide', `reveal ${second}`]);
    assert.equal(readFileSync(first, 'utf8'), 'mine');
    assert.deepEqual(
      JSON.parse(readFileSync(second, 'utf8')),
      exportQuicklinks([full, yt]),
    );
    assert.equal(statSync(second).mode & 0o777, 0o600);
    rmSync(first);
    rmSync(second);
  });

  test('with none, or nowhere to write, exporting is refused', async () => {
    const { quicklinks, done } = setup();
    await assert.rejects(quicklinks.exportFile(), /no quicklinks yet/);
    const broken = setup(yt);
    rmSync(dir, { recursive: true });
    try {
      const error = await broken.quicklinks.exportFile().catch((e) => e);
      assert.equal(error.message, 'The backup couldn’t be saved');
    } finally {
      mkdirSync(dir);
    }
    assert.deepEqual([...done, ...broken.done], []);
  });

  const fileOf = (name: string, text: string) => {
    const file = path.join(dir, name);
    writeFileSync(file, text);
    return file;
  };

  test('a round trip through a file, on a Mac with none', async () => {
    const from = setup(full, yt);
    await from.quicklinks.exportFile();
    const to = setup();
    to.chosen.file = path.join(dir, 'Quicklinks 2026-12-07.json');
    const result = await to.quicklinks.importFile();
    assert.deepEqual(result, {
      kind: 'done',
      hide: false,
      toast: 'Quicklinks: 2 added',
    });
    const strip = (one: Quicklink) => ({ ...one, id: '' });
    assert.deepEqual(to.store.quicklinks().map(strip), [full, yt].map(strip));
    // And again: nothing is doubled.
    assert.deepEqual(await to.quicklinks.importFile(), {
      kind: 'done',
      hide: false,
      toast: 'Quicklinks: 2 already there',
    });
    assert.equal(to.store.quicklinks().length, 2);
    rmSync(to.chosen.file);
  });

  test('a clash is asked about first, and nothing kept until answered', async () => {
    for (const [choice, kept, toast] of [
      ['keep-both', 2, 'Quicklinks: 1 added'],
      ['replace', 1, 'Quicklinks: 1 replaced'],
    ] as const) {
      const { quicklinks, store, chosen, submit } = setup(yt);
      chosen.file = fileOf('clash.json', JSON.stringify(incoming));
      const pushed = await quicklinks.importFile();
      assert.equal(pushed.kind, 'push');
      const { view } = pushed as unknown as { view: FormView };
      assert.equal(view.title, 'Import Quicklinks');
      assert.deepEqual(
        view.fields[0].kind === 'dropdown' &&
          view.fields[0].options.map(({ label }) => label),
        ['Keep Both', 'Replace'],
      );
      assert.deepEqual(store.quicklinks(), [yt]);
      assert.deepEqual(await submit(pushed, { clash: choice }), {
        kind: 'done',
        hide: false,
        pop: true,
        toast,
      });
      assert.equal(store.quicklinks().length, kept);
      assert.equal(
        store.quicklinks().find(({ name }) => name === 'youtube')?.id === 'yt',
        choice === 'replace',
      );
    }
  });

  test('a choice that wasn’t offered is refused', async () => {
    const { quicklinks, store, chosen, submit } = setup(yt);
    chosen.file = fileOf('clash.json', JSON.stringify(incoming));
    const pushed = await quicklinks.importFile();
    await assert.rejects(async () => submit(pushed, { clash: 'delete-all' }));
    assert.deepEqual(store.quicklinks(), [yt]);
  });

  test('those left out are listed, with the rest kept', async () => {
    const { quicklinks, store, chosen } = setup();
    chosen.file = fileOf(
      'some.json',
      JSON.stringify([
        { name: 'Fine', template: 'https://e.com' },
        { name: 'Bad', template: 'data:text/html,x' },
      ]),
    );
    const pushed = (await quicklinks.importFile()) as unknown as {
      view: { type: string; markdown: string; text: string };
    };
    assert.equal(pushed.view.type, 'detail');
    assert.match(pushed.view.markdown, /Added: 1[\s\S]*Left out: 1/);
    assert.equal(
      pushed.view.text,
      '2. Bad: Link: Links of that kind can’t be opened',
    );
    assert.equal(store.quicklinks().length, 1);
  });

  test('a bad import is refused, and nothing changes', async () => {
    const { quicklinks, store, chosen } = setup(yt);
    const refused = async (file: string, why: RegExp) => {
      chosen.file = file;
      await assert.rejects(quicklinks.importFile(), why);
    };
    await refused(
      fileOf('bad.json', '{ not json'),
      /^Error: That file isn’t JSON$/,
    );
    await refused(fileOf('bad.json', '{"a":1}'), /isn’t a list of quicklinks/);
    await refused(dir, /isn’t a file/);
    await refused(fileOf('big.json', ' '.repeat(1024 * 1024 + 1)), /too big/);
    // No file chosen: nothing happens.
    chosen.file = null;
    assert.deepEqual(await quicklinks.importFile(), {
      kind: 'done',
      hide: false,
    });
    assert.deepEqual(store.quicklinks(), [yt]);
  });

  test('one imported without an app opens as before', async () => {
    const { quicklinks, store, chosen, done } = setup();
    chosen.file = fileOf(
      'plain.json',
      JSON.stringify([{ name: 'E', template: 'https://e.com/{query}' }]),
    );
    await quicklinks.importFile();
    const [kept] = store.quicklinks();
    assert.equal('openWith' in kept, false);
    await quicklinks.open(kept.id, { query: 'a b' }, '');
    assert.deepEqual(done, ['hide', 'https://e.com/a%20b']);
  });
});

describe('the browser’s tab', () => {
  test('{browser-tab} is its url, title or domain, encoded', async () => {
    const { quicklinks, done, tab } = setup(
      link(
        'https://e.com/?u={browser-tab}&t={browser-tab part="title"}&d={browser-tab part="domain"}',
      ),
    );
    await quicklinks.open('x', {}, '');
    assert.deepEqual(done, [
      'hide',
      'https://e.com/?u=https%3A%2F%2Fwww.example.com%2Fa%3Fb%3D%7Bc%7D&t=An%20Example&d=example.com',
    ]);
    assert.equal(tab.asked, 1);
  });

  test('asked only by a quicklink that uses it', async () => {
    const { quicklinks, tab } = setup(link('https://e.com/{clipboard}'));
    await quicklinks.open('x', {}, '');
    await quicklinks.fillIn('x', {});
    assert.equal(tab.asked, 0);
  });

  test('no browser in front is said plainly, and nothing opens', async () => {
    const { quicklinks, done, tab } = setup(
      link('https://e.com/{browser-tab}'),
    );
    tab.answer = null;
    await assert.rejects(
      quicklinks.open('x', {}, ''),
      /^Error: No browser is in front$/,
    );
    assert.deepEqual(done, []);
  });

  test('a browser macOS won’t let Offlane ask is said, and nothing opens', async () => {
    const { quicklinks, done, tab } = setup(
      link('https://e.com/{browser-tab}'),
    );
    tab.answer = { kind: 'refused', browser: 'Safari' };
    assert.deepEqual(await quicklinks.open('x', {}, ''), {
      kind: 'done',
      hide: false,
      refused: 'Allow Offlane to control Safari',
    });
    assert.deepEqual(done, []);
  });

  test('a quicklink made from the tab, its braces kept from placeholders', async () => {
    const { quicklinks, store, submit } = setup();
    const pushed = await quicklinks.formFromTab();
    const { view } = pushed as { view: FormView };
    assert.equal(view.title, 'Create Quicklink');
    const values = Object.fromEntries(
      view.fields.map(({ id, value }) => [id, value]),
    );
    assert.equal(values.template, 'https://www.example.com/a?b=%7Bc%7D');
    // Its title starts its name, never an alias the person didn't type.
    assert.deepEqual([values.name, values.alias], ['An Example', '']);
    await submit(pushed, {});
    const [kept] = store.quicklinks();
    assert.equal(kept.template, 'https://www.example.com/a?b=%7Bc%7D');
    assert.equal(kept.name, 'An Example');
    assert.ok(!('alias' in kept));
  });

  test('a quicklink from the tab is refused where there is none to keep', async () => {
    const { quicklinks, store, tab } = setup();
    tab.answer = null;
    await assert.rejects(quicklinks.formFromTab(), /No browser is in front/);
    tab.answer = { kind: 'refused', browser: 'Google Chrome' };
    assert.deepEqual(await quicklinks.formFromTab(), {
      kind: 'done',
      hide: false,
      refused: 'Allow Offlane to control Google Chrome',
    });
    for (const url of ['chrome://settings/', 'about:blank']) {
      tab.answer = { kind: 'tab', tab: { url, title: 'x', domain: '' } };
      await assert.rejects(quicklinks.formFromTab(), /can’t be kept/);
    }
    assert.deepEqual(store.quicklinks(), []);
  });
});

describe('a quicklink from the Offlane folder, as it opens', () => {
  // A home with an Offlane folder in it, and a file there and beside it.
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'guard-')));
  after(() => rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, 'Offlane');
  mkdirSync(path.join(root, 'data'), { recursive: true });
  writeFileSync(path.join(root, 'data', 'x.pdf'), 'pdf');
  mkdirSync(path.join(root, 'Bad.app'));
  mkdirSync(path.join(home, 'Docs'));
  writeFileSync(path.join(home, 'Docs', 'x.pdf'), 'pdf');
  // A second name for the home, so for the folder's parent.
  symlinkSync(home, path.join(home, 'Again'));
  symlinkSync(root, path.join(home, 'Desk'));
  const VOL = '/.vol/7/9';

  /** A guard over this folder; with a disk whose paths aren't followed
   *  by `realpath`, as a firmlink's aren't, and that knows `/.vol`. */
  const guardFor = (marked: Set<string>, firm = false): FolderGuard => {
    const disk: DiskLook = firm
      ? {
          realpath: async (at) => at,
          stat: async (at) => {
            if (at === VOL) return stat(root, { bigint: true });
            if (at.startsWith('/.vol')) throw new Error('none');
            return stat(at, { bigint: true });
          },
        }
      : DISK;
    return {
      fromFolder: (id) => marked.has(id),
      leadsIntoFolder: (at) => reachesFolder(at, root, disk),
    };
  };

  const tryOpen = async (
    template: string,
    args: Record<string, string> = {},
    more: Partial<Quicklink> = {},
    { firm = false, fromFolder = true } = {},
  ) => {
    const made = setup(link(template, more));
    made.folder.guard = guardFor(new Set(fromFolder ? ['x'] : []), firm);
    try {
      await made.quicklinks.open('x', args, '', 'panel');
      return made.done.slice(1);
    } catch (error) {
      assert.deepEqual(made.done, [], template);
      return (error as Error).message;
    }
  };
  const REFUSED =
    'That quicklink leads into the Offlane folder, so it isn’t opened';

  test('every way a template can lead into the folder is refused', async () => {
    const cases: [string, Record<string, string>, Partial<Quicklink>?][] = [
      [`${root}/data/x.pdf`, {}],
      [`file://${root}/data/x.pdf`, {}],
      [`file://localhost${encodeURI(root)}/data/x.pdf`, {}],
      // A lone `{`, which is no placeholder and stays as it is.
      [`${home}/{/../Offlane/data/x.pdf`, {}],
      [`${home}/Docs/{query}/../../Offlane/data/x.pdf`, { query: 'a' }],
      // Filled in to make the folder's name.
      [`${home}/Off{query}/data/x.pdf`, { query: 'lane' }],
      [`${home}/{query}/data/x.pdf`, { query: 'Offlane' }],
      [`${home}/{query}`, { query: 'Offlane/data/x.pdf' }],
      [`${home}/Docs/{query}`, { query: '../Offlane/data/x.pdf' }],
      // Defaults side by side.
      [
        `${home}/{argument name="a" default="Off"}{argument name="b" default="lane"}/data/x.pdf`,
        {},
      ],
      // A cut name through a second name for its parent.
      [`${home}/Again/Off{query}`, { query: 'lane/data/x.pdf' }],
      [`${home}/Desk/data/x.pdf`, {}],
      // Whatever the case: the disk is asked, not the text.
      [`${home}/Desk/DATA/../data/x.pdf`, {}],
      // An app inside the folder, for a link outside it.
      [`${home}/Docs/x.pdf`, {}, { openWith: path.join(root, 'Bad.app') }],
      ['https://e.test', {}, { openWith: path.join(root, 'Bad.app') }],
    ];
    for (const [template, args, more] of cases) {
      assert.equal(await tryOpen(template, args, more), REFUSED, template);
    }
  });

  test('a firmlink and a `/.vol` path are refused by what the disk says', async () => {
    for (const template of [
      `${home}/Desk/data/x.pdf`,
      `${home}/Again/Offlane/data/x.pdf`,
      `${VOL}/data/x.pdf`,
      `file://${VOL}/data/x.pdf`,
      `${home}/{query}`,
    ]) {
      const args = { query: 'Desk/data/x.pdf' };
      assert.equal(
        await tryOpen(template, args, {}, { firm: true }),
        REFUSED,
        template,
      );
    }
  });

  test('one outside the folder opens, as does one made on this Mac', async () => {
    assert.deepEqual(await tryOpen(`${home}/Docs/x.pdf`), [
      `${home}/Docs/x.pdf`,
    ]);
    assert.deepEqual(
      await tryOpen(`${home}/{query}`, { query: 'Docs/x.pdf' }),
      [`${home}/Docs/x.pdf`],
    );
    // Made here: what it opens is the person's own choice.
    assert.deepEqual(
      await tryOpen(`${root}/data/x.pdf`, {}, {}, { fromFolder: false }),
      [`${root}/data/x.pdf`],
    );
  });

  test('refused even once approved, and before it is asked about', async () => {
    const made = setup(link(`${home}/Desk/data/x.pdf`));
    made.folder.guard = guardFor(new Set(['x']));
    made.store.holdQuicklink('x', 'd'.repeat(64));
    // Not asked about: refused before the approval is.
    await assert.rejects(
      made.quicklinks.open('x', {}, '', 'panel'),
      /leads into the Offlane folder/,
    );
    made.store.approveQuicklink('x');
    await assert.rejects(
      made.quicklinks.open('x', {}, '', 'panel'),
      /leads into the Offlane folder/,
    );
    assert.deepEqual(made.done, []);
  });
});
