// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's search answered in order, as the methods serve it with the
// real screen slot behind them: later parts come as files are found, in
// order, each the whole answer again, until one is done; a newer search
// stops an older one's; they reach only the screen that asked; what the
// panel was told as it showed is in the answer until it hides; and a caller
// without the launcher scope is refused it and its topic.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { errorCodes } from '../../../shared/core/errors';
import type {
  LauncherTopic,
  NativeSearchAnswer,
} from '../../../shared/core/launcherApi';
import {
  connectionOf,
  localOwner,
  type OwnerKey,
  ownerKey,
} from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { type Scope, scopes } from '../../../shared/core/scopes';
import { topicRules } from '../../../shared/core/topics';
import type {
  LauncherItem,
  LauncherSettingsState,
} from '../../../shared/launcher/types';
import type { LauncherView } from '../../../shared/launcher/views';
import { LauncherScreens } from '../../../src/launcher/screen';
import { addLauncherMethods } from '../../../src/methods/launcher';
import { EventRouter } from '../../../src/transport/events';
import { fakeLauncherService } from '../methods/launcherFake';

type Told = { topic: LauncherTopic; data: unknown; owner: OwnerKey };

const file = (name: string): LauncherItem => ({
  id: `file:/Users/someone/${name}`,
  source: 'file',
  title: name,
  kind: 'pdf',
  actions: ['open', 'reveal'],
});

const on = (connection: string, principal: Principal = { kind: 'app' }) =>
  ({
    principal,
    scopes: scopesFor(principal),
    owner: ownerKey(connection, 1),
    signal: new AbortController().signal,
    audit: () => {},
  }) satisfies CallContext;

function made() {
  const told: Told[] = [];
  const screens = new LauncherScreens({
    emit: (topic, data, owner) => void told.push({ topic, data, owner }),
    joined: () => {},
    hidden: () => {},
    dropViews: () => {},
    menu: (hotkey) => ({
      hotkey,
      outputs: [],
      downloads: [],
      timers: [],
      clipboard: 'off',
      nextTimer: null,
    }),
    settings: () => ({ enabled: true }) as LauncherSettingsState,
    log: () => {},
  });
  const fake = fakeLauncherService();
  const registry = new Registry({ hidden: ['/Users/someone'] });
  addLauncherMethods(registry, {
    service: fake.service,
    screens,
    ordered: {
      tools: () => [],
      toolAction: () => undefined,
      now: () => Date.UTC(2026, 11, 4),
    },
  });
  /** Files found, as the service tells its screen. */
  const found = (requestId: number, items: LauncherItem[], done: boolean) =>
    screens.face.publish('launcher:results', {
      requestId,
      source: 'file',
      items: items.map((item) => ({ item, score: 1 })),
      done,
    });
  const search = async (ctx: CallContext, text: string, seq: number) => {
    const outcome = await registry.call('launcher.native.search', ctx, {
      text,
      seq,
    });
    assert.ok('result' in outcome, JSON.stringify(outcome));
    return outcome.result as NativeSearchAnswer;
  };
  /** The later parts told to `connection`, in order. */
  const parts = (connection: string) =>
    told
      .filter(
        (one) =>
          one.topic === 'launcher:native-results' &&
          connectionOf(one.owner) === connection,
      )
      .map((one) => one.data as NativeSearchAnswer);
  const allParts = () =>
    told.filter((one) => one.topic === 'launcher:native-results');
  return { ...fake, told, screens, registry, found, search, parts, allParts };
}

const filesOf = (answer: NativeSearchAnswer) =>
  answer.sections.find(({ heading }) => heading === 'Files')?.items ?? [];

describe('a search answered in order', () => {
  test('later parts come in order as files are found, each whole, until one is done', async () => {
    const { screens, found, search, parts } = made();
    screens.attachConnection('c1');
    const first = await search(on('c1'), 'f report', 7);
    assert.equal(first.seq, 7);
    assert.equal(first.part, 0);
    assert.equal(first.done, false);
    assert.deepEqual(filesOf(first), []);
    found(7, [file('a.pdf')], false);
    found(7, [file('a.pdf'), file('b.pdf')], true);
    // Nothing more once one was done.
    found(7, [file('c.pdf')], true);
    const later = parts('c1');
    assert.deepEqual(
      later.map(({ seq, part, done }) => ({ seq, part, done })),
      [
        { seq: 7, part: 1, done: false },
        { seq: 7, part: 2, done: true },
      ],
    );
    assert.deepEqual(
      filesOf(later[1]).map(({ title }) => title),
      ['a.pdf', 'b.pdf'],
    );
    // Each is the whole answer, with the footers and ⌘↵ of the files.
    assert.deepEqual(later[1].secondary['file:/Users/someone/a.pdf'], 'reveal');
    assert.ok(later[1].footers['file:/Users/someone/b.pdf']);
  });

  test('a newer search stops the older one’s parts', async () => {
    const { screens, found, search, parts } = made();
    screens.attachConnection('c1');
    await search(on('c1'), 'f rep', 1);
    await search(on('c1'), 'f report', 2);
    found(1, [file('old.pdf')], true);
    assert.deepEqual(parts('c1'), []);
    found(2, [file('new.pdf')], true);
    assert.deepEqual(
      parts('c1').map(({ seq, part }) => [seq, part]),
      [[2, 1]],
    );
  });

  test('main search is answered at once, and whole: files come later only in the files view', async () => {
    const { screens, found, search, allParts } = made();
    screens.attachConnection('c1');
    const first = await search(on('c1'), 'report', 9);
    assert.equal(first.done, true);
    assert.deepEqual(filesOf(first), []);
    assert.equal(first.sections.at(-1)?.items[0].id, 'fallback:files');
    found(9, [file('report.pdf')], true);
    assert.deepEqual(allParts(), []);
  });

  test('is answered at once, and whole, when nothing comes later', async () => {
    const { screens, found, search, allParts, calls } = made();
    screens.attachConnection('c1');
    const empty = await search(on('c1'), '', 3);
    assert.equal(empty.done, true);
    // The empty launcher: Offlane's commands at least.
    assert.ok(empty.sections.some(({ heading }) => heading === 'Commands'));
    const apps = await search(on('c1'), 'a saf', 4);
    assert.equal(apps.done, true);
    found(3, [file('x.pdf')], true);
    found(4, [file('x.pdf')], true);
    assert.deepEqual(allParts(), []);
    // The service was asked as the page asks it, by this search's number.
    assert.deepEqual(
      calls.filter(({ name }) => name === 'search').map(({ args }) => args[0]),
      [
        { requestId: 3, query: '' },
        { requestId: 4, query: 'a saf' },
      ],
    );
  });

  test('later parts reach only the screen that asked, while it is the screen', async () => {
    const { screens, found, search, parts, allParts } = made();
    screens.attachConnection('c1');
    // A connection that isn't the screen is answered, and told nothing
    // later: not it, nor the screen, which didn't ask.
    await search(on('c2'), 'f report', 1);
    found(1, [file('a.pdf')], true);
    assert.deepEqual(allParts(), []);
    // The screen asks; another screen takes over before files come.
    await search(on('c1'), 'f report', 2);
    screens.attachConnection('c3');
    found(2, [file('a.pdf')], true);
    assert.deepEqual(parts('c1'), []);
    assert.deepEqual(parts('c3'), []);
    // Its connection closing ends what it asked.
    await search(on('c3'), 'f report', 3);
    screens.forgetConnection('c3');
    screens.attachConnection('c3');
    found(3, [file('a.pdf')], true);
    assert.deepEqual(allParts(), []);
  });

  test('the screen in the app’s own process gets its parts through its own face', async () => {
    const { screens, found, search } = made();
    const heard: { channel: string; data: unknown }[] = [];
    screens.attach(
      {
        ...screens.face,
        publish: (channel, data) => void heard.push({ channel, data }),
        visible: () => true,
      },
      async () => true,
    );
    await search({ ...on('x'), owner: localOwner(1) }, 'f report', 5);
    found(5, [file('a.pdf')], true);
    const later = heard.filter(
      ({ channel }) => channel === 'launcher:native-results',
    );
    assert.equal(later.length, 1);
    assert.equal((later[0].data as NativeSearchAnswer).part, 1);
  });

  test('what the panel was told as it showed is in the answer, until it hides', async () => {
    const { screens, registry, search, found } = made();
    screens.attachConnection('c1');
    const ctx = on('c1');
    await registry.call('launcher.shown', ctx, {});
    screens.face.publish('launcher:context', {
      clipboardHost: 'youtube.com',
      frontApp: 'Notes',
    });
    screens.face.publish('launcher:finished', [
      {
        id: 'run:r1',
        source: 'run',
        title: 'Compressed a.mov',
        actions: ['open', 'reveal'],
      },
    ]);
    const shown = await search(ctx, '', 1);
    assert.deepEqual(
      shown.sections.slice(0, 2).map(({ heading }) => heading),
      ['Just Finished', 'Clipboard'],
    );
    // A run said what macOS wouldn't allow: listed first, as the page does.
    screens.refused('Offlane isn’t allowed to control System Events.');
    const refused = await search(ctx, '', 2);
    assert.equal(refused.sections[1].heading, 'Permission Needed');
    // Hidden, it is all forgotten, and a search's parts aren't sent.
    await search(ctx, 'f report', 3);
    await registry.call('launcher.hidden', ctx, {});
    found(3, [file('a.pdf')], true);
    const after = await search(ctx, '', 4);
    assert.ok(
      after.sections.every(
        ({ heading }) =>
          heading !== 'Just Finished' &&
          heading !== 'Clipboard' &&
          heading !== 'Permission Needed',
      ),
    );
    assert.equal(screens.told().shown.frontApp, null);
  });

  test('what is held is answered without a search of files', async () => {
    const { screens, search, calls } = made();
    screens.attachConnection('c1');
    screens.face.publish('launcher:held', {
      id: 'h1',
      what: 'files',
      origin: 'finder',
      label: 'a.mov',
      kind: 'video',
      count: 1,
      rows: [
        {
          id: 'held:h1:file-reveal',
          file: 'reveal',
          title: 'Reveal in Finder',
          section: 'file',
          does: 'run',
        },
      ],
    });
    const answer = await search(on('c1'), 'rev', 9);
    assert.equal(answer.done, true);
    assert.deepEqual(
      answer.sections.map(({ heading }) => heading),
      ['File'],
    );
    const searched = calls.filter(({ name }) => name === 'search');
    assert.deepEqual(searched.at(-1)?.args[0], { requestId: 9, query: '' });
    // What is typed is read as settings for what is held.
    assert.ok(calls.some(({ name }) => name === 'typed'));
  });
});

describe('a view’s rows', () => {
  const clip: LauncherItem = {
    id: 'clip:c1',
    source: 'clip',
    title: 'hello there',
    clip: 'text',
    actions: ['paste-clip', 'copy-clip', 'pin', 'delete-clip'],
  };
  const pasteInto = [
    { label: 'Paste into Notes', keys: ['↵'] },
    { label: 'Copy to Clipboard', keys: ['⌘', '↵'] },
    { label: 'Actions', keys: ['⌘', 'K'] },
  ];
  const list: LauncherView = {
    type: 'list',
    title: 'Clipboard History',
    sections: [{ items: [clip] }],
  };
  /** The footers of a list view's first section. */
  const footersOf = (view: LauncherView) =>
    view.type === 'list' ? view.sections[0].footers : undefined;

  test('carry footers wherever a list is given: a run, its search, and a view the service pushes', async () => {
    const { screens, registry, service, told } = made();
    Object.assign(service, {
      run: async () => ({
        value: { kind: 'push', viewId: 'v1', view: list },
        effects: [],
      }),
      viewSearch: async () => [{ items: [clip] }],
    });
    screens.attachConnection('c1');
    const ctx = on('c1');
    await registry.call('launcher.shown', ctx, {});
    screens.face.publish('launcher:context', { frontApp: 'Notes' });

    const ran = await registry.call('launcher.run', ctx, {
      itemId: 'command:clipboard-history',
      action: 'run',
      query: '',
    });
    assert.ok('result' in ran, JSON.stringify(ran));
    const pushed = (ran.result as { value: { view: LauncherView } }).value.view;
    assert.deepEqual(footersOf(pushed)?.['clip:c1'], pasteInto);

    const searched = await registry.call('launcher.viewSearch', ctx, {
      viewId: 'v1',
      query: 'hello',
    });
    assert.ok('result' in searched, JSON.stringify(searched));
    const [section] = searched.result as {
      footers?: Record<string, unknown>;
    }[];
    assert.deepEqual(section.footers?.['clip:c1'], pasteInto);

    screens.face.publish('launcher:push-view', { viewId: 'v2', view: list });
    screens.face.publish('launcher:view-patch', {
      viewId: 'v2',
      op: 'set-items',
      payload: [{ items: [clip] }],
    });
    const shownTo = (topic: LauncherTopic) =>
      told.filter(
        (one) => one.topic === topic && connectionOf(one.owner) === 'c1',
      );
    const [pushedView] = shownTo('launcher:push-view');
    assert.deepEqual(
      footersOf((pushedView.data as { view: LauncherView }).view)?.['clip:c1'],
      pasteInto,
    );
    const [patch] = shownTo('launcher:view-patch');
    assert.deepEqual(
      (patch.data as { payload: { footers?: Record<string, unknown> }[] })
        .payload[0].footers?.['clip:c1'],
      pasteInto,
    );
  });
});

describe('what a view’s footers are worked out with', () => {
  const screensWith = (returnOnFile?: () => 'open' | 'actions') =>
    new LauncherScreens({
      emit: () => {},
      joined: () => {},
      hidden: () => {},
      dropViews: () => {},
      menu: () => {
        throw new Error('Not part of this test.');
      },
      settings: () => ({ enabled: true }) as LauncherSettingsState,
      ...(returnOnFile && { returnOnFile }),
      log: () => {},
    });

  test('what ↵ does on a file follows Settings › Launcher, opening while it can’t be read', () => {
    assert.equal(
      screensWith(() => 'actions').rowContext().returnOnFile,
      'actions',
    );
    assert.equal(screensWith().rowContext().returnOnFile, 'open');
    const unready = screensWith(() => {
      throw new Error('The launcher isn’t ready');
    });
    assert.deepEqual(unready.rowContext(), {
      frontApp: null,
      returnOnFile: 'open',
    });
  });
});

describe('refused without the launcher scope', () => {
  const grant: Principal = { kind: 'grant', grant: 'g1', name: 'An AI App' };
  const callers: [string, CallContext][] = [
    [
      'a grant handed every scope',
      { ...on('c9', grant), scopes: new Set(scopes) },
    ],
    [
      'the app without it',
      {
        ...on('c9'),
        scopes: new Set<Scope>(scopes.filter((scope) => scope !== 'launcher')),
      },
    ],
  ];
  for (const [who, ctx] of callers) {
    test(`the search, for ${who}`, async () => {
      const { registry, calls } = made();
      const outcome = await registry.call('launcher.native.search', ctx, {
        text: 'a',
        seq: 1,
      });
      assert.ok('error' in outcome);
      assert.equal(outcome.error.code, errorCodes.forbidden);
      assert.deepEqual(calls, []);
    });

    test(`its later parts, for ${who}`, () => {
      assert.equal(topicRules['launcher:native-results'].scope, 'launcher');
      const router = new EventRouter();
      const events = router.attach(
        {
          connection: 'c9',
          principal: ctx.principal,
          scopes: ctx.scopes,
        },
        { closed: false, unsent: 0, send: () => true },
      );
      const outcome = events.call('subscribe', {
        topics: ['launcher:native-results'],
      });
      assert.ok(outcome && 'error' in outcome);
      assert.equal(outcome.error.code, -32003);
    });
  }
});
