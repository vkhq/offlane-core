import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { Quicklinks } from '../../src/launcher/features/quicklinks';
import { LauncherStore } from '../../src/launcher/store';
import { Views } from '../../src/launcher/views';
import {
  automaticIcon,
  matchAlias,
  type Quicklink,
  quicklinkErrors,
  quicklinkItem,
  readQuicklink,
  summaryOf,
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
  const patches: ViewPatch[] = [];
  const views = new Views((patch) => patches.push(patch));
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
      return url.startsWith('http')
        ? { name: 'Browser.app', path: dir, icon: () => 'data:image/png;x' }
        : { name: 'Other', path: '/Other.app', icon: () => 'data:image/png;y' };
    },
    chooseFile: async () => chosen.file,
  });
  const submit = (pushed: unknown, values: object) => {
    const { viewId, view } = pushed as { viewId: string; view: FormView };
    const start = Object.fromEntries(
      view.fields.map(({ id, value }) => [id, value]),
    );
    return views.submit(viewId, { ...start, ...values });
  };
  return { store, done, patches, quicklinks, submit, views, asked, chosen };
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
      // One name for both.
      name: 'my yt',
      template: 'https://youtube.com/results?search_query={query}',
      alias: 'my yt',
      openWith: dir,
    });
    assert.ok(quicklinks.summaries()[0].iconKey);
  });

  test('what is wrong comes back, and nothing is kept', async () => {
    const { quicklinks, store, submit } = setup(yt);
    const result = await submit(quicklinks.form(), {
      template: 'javascript:x',
      alias: 'YT',
    });
    assert.ok(result.kind === 'errors');
    assert.deepEqual(Object.keys(result.errors), ['template', 'alias']);
    const empty = await submit(quicklinks.form(), {
      template: 'https://e.com',
    });
    assert.ok(empty.kind === 'errors');
    assert.deepEqual(empty.errors, { alias: 'Required' });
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

  test('a name that is only its alias changes with it', async () => {
    const { quicklinks, store, submit } = setup({ ...yt, name: 'yt' });
    await submit(quicklinks.form('yt'), { alias: 'tube' });
    assert.deepEqual(
      store.quicklinks().map(({ name, alias }) => [name, alias]),
      [['tube', 'tube']],
    );
    // One with no alias has its name for one.
    const { alias: _none, ...named } = yt;
    const other = setup({ ...named, name: 'My Site' });
    await other.submit(other.quicklinks.form('yt'), {});
    assert.deepEqual(
      other.store.quicklinks().map(({ name, alias }) => [name, alias]),
      [['My Site', 'My Site']],
    );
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
    assert.deepEqual(await first('~/Movies'), {
      value: '',
      label: 'Other',
      iconUrl: 'data:image/png;y',
    });
    assert.match(asked[1], /^file:\/\/\/.*\/Movies$/);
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
