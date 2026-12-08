import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { HelperError } from '../../src/helper/run';
import {
  Translate,
  type TranslationEngine,
} from '../../src/launcher/features/translate';
import { footerOf } from '../../src/launcher/ordered';
import { LauncherStore } from '../../src/launcher/store';
import { Views } from '../../src/launcher/views';
import {
  APP_COMMANDS,
  checkItemId,
  checkRunRequest,
  type CheckedRun,
} from '../../shared/launcher/commands';
import { DEEP_LINK_KINDS } from '../../shared/launcher/deepLink';
import { keysKindOf } from '../../shared/launcher/keysPage';
import {
  afterAnswer,
  assumedSource,
  Debounce,
  firstTarget,
  MAX_TRANSLATE_PAIRS,
  MAX_TRANSLATE_TEXT,
  pairItemId,
  pairOf,
  pairTitle,
  readTranslateKept,
  SELECTION_TOO_LONG,
  sourceRowId,
  sourceRowOf,
  sourceToAsk,
  swapLanguages,
  TRANSLATE_NOT_READY,
  TRANSLATE_WAIT_MS,
  translateFailure,
  type TranslateKept,
  type TranslateState,
  TRANSLATION_ID,
  type WaitTimers,
} from '../../shared/launcher/translate';
import type {
  ActionId,
  LauncherItem,
  RunResult,
} from '../../shared/launcher/types';
import {
  type ListView,
  type OpenView,
  stackReducer,
  type ViewPatch,
} from '../../shared/launcher/views';

/** A clock the test moves: timers fire as it passes them. */
function fakeClock() {
  let now = 0;
  let next = 1;
  const waiting = new Map<number, { at: number; fn: () => void }>();
  const timers: WaitTimers = {
    set: (fn, ms) => {
      waiting.set(next, { at: now + ms, fn });
      return next++;
    },
    clear: (timer) => void waiting.delete(timer as number),
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [id, { at, fn }] of waiting) {
      if (at > now) continue;
      waiting.delete(id);
      fn();
    }
  };
  return { timers, advance, now: () => now, waiting: () => waiting.size };
}

/** Lets what was promised meanwhile go on. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

const state = (over: Partial<TranslateState> = {}): TranslateState => ({
  text: 'bonjour',
  picked: null,
  detected: null,
  to: 'en',
  ...over,
});

describe('the wait after typing', () => {
  test('only the last of a run of keys is acted on, 250 ms after it', () => {
    const clock = fakeClock();
    let calls = 0;
    const wait = new Debounce(() => (calls += 1), undefined, clock.timers);
    assert.equal(TRANSLATE_WAIT_MS, 250);
    wait.call();
    clock.advance(200);
    wait.call();
    clock.advance(200);
    wait.call();
    clock.advance(249);
    assert.equal(calls, 0);
    assert.equal(wait.pending(), true);
    clock.advance(1);
    assert.equal(calls, 1);
    assert.equal(wait.pending(), false);
    clock.advance(1000);
    assert.equal(calls, 1);
  });

  test('it can be acted on at once, or dropped', () => {
    const clock = fakeClock();
    let calls = 0;
    const wait = new Debounce(() => (calls += 1), 250, clock.timers);
    wait.flush();
    assert.equal(calls, 0);
    wait.call();
    wait.flush();
    assert.equal(calls, 1);
    wait.call();
    wait.cancel();
    clock.advance(1000);
    assert.equal(calls, 1);
    assert.equal(clock.waiting(), 0);
  });
});

describe('the languages of a view', () => {
  test('a source the person chose is asked for, and never replaced', () => {
    assert.equal(sourceToAsk(state()), null);
    const picked = state({ picked: 'de' });
    assert.equal(sourceToAsk(picked), 'de');
    assert.equal(afterAnswer(picked, 'fr'), picked);
    assert.equal(afterAnswer(state(), 'fr').detected, 'fr');
  });

  test('swapping makes the translation the text, both languages chosen', () => {
    assert.deepEqual(swapLanguages(state({ detected: 'fr' }), 'hello'), {
      text: 'hello',
      picked: 'en',
      detected: null,
      to: 'fr',
    });
    // Nothing to swap while the source isn't known, or is the same.
    assert.equal(swapLanguages(state(), 'hello'), null);
    assert.equal(swapLanguages(state({ picked: 'en-GB' }), 'hello'), null);
  });

  test('a source is assumed only among what is translated, never the target', () => {
    const languages = ['en', 'de', 'fr', 'zh-Hans'];
    assert.equal(
      assumedSource('en', [null, 'en-GB', 'de-DE'], languages),
      'de',
    );
    assert.equal(assumedSource('en', ['fr', 'de'], languages), 'fr');
    assert.equal(assumedSource('en', ['ja', 'en'], languages), null);
    assert.equal(assumedSource('en', [], languages), null);
  });

  test('it opens on the language used last, else the person’s own', () => {
    const languages = ['de', 'en', 'fr'];
    assert.equal(firstTarget(languages, ['fr-FR', 'en'], 'de'), 'de');
    assert.equal(firstTarget(languages, ['fr-FR', 'en'], 'ja'), 'fr');
    assert.equal(firstTarget(languages, ['fr-FR', 'en']), 'fr');
    assert.equal(firstTarget([], ['en']), null);
  });
});

describe('saved pairs', () => {
  test('an id names its two languages, and only those', () => {
    const pair = { from: 'en', to: 'zh-Hant' };
    assert.equal(pairItemId(pair), 'translate-pair:en:zh-Hant');
    assert.deepEqual(pairOf(pairItemId(pair)), pair);
    assert.equal(pairTitle({ from: 'en', to: 'de' }), 'English to German');
    for (const forged of [
      'translate-pair:en',
      'translate-pair:en:de:fr',
      'translate-pair:en:en',
      'translate-pair:en:../../etc',
      'translate-pair:EN:de',
      'translate-pair::de',
      'command:translate',
    ]) {
      assert.equal(pairOf(forged), null, forged);
    }
  });

  test('what a file holds is read as untrusted', () => {
    assert.deepEqual(readTranslateKept(null), { pairs: [] });
    assert.deepEqual(readTranslateKept({ to: 7, pairs: 'x' }), { pairs: [] });
    assert.deepEqual(
      readTranslateKept({
        to: 'de',
        text: 'never kept',
        pairs: [
          { from: 'en', to: 'de', text: 'nor this' },
          { from: 'en', to: 'de' },
          { from: 'en', to: 'en-GB' },
          { from: '/bin/sh', to: 'de' },
          null,
          { from: 'fr', to: 'en' },
        ],
      }),
      {
        to: 'de',
        pairs: [
          { from: 'en', to: 'de' },
          { from: 'fr', to: 'en' },
        ],
      },
    );
    const many = Array.from({ length: 80 }, (_, at) => ({
      from: 'en',
      to: `x${String.fromCharCode(97 + (at % 26))}${String.fromCharCode(97 + Math.floor(at / 26))}`,
    }));
    assert.equal(
      readTranslateKept({ pairs: many }).pairs.length,
      MAX_TRANSLATE_PAIRS,
    );
  });

  test('the launcher’s file keeps them, and nothing else of Translate', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'launcher-translate-'));
    after(() => rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'launcher.json');
    const first = new LauncherStore(file, () => 0);
    assert.deepEqual(first.translate(), { pairs: [] });
    first.saveTranslate({ to: 'de', pairs: [{ from: 'en', to: 'de' }] });
    const second = new LauncherStore(file, () => 0);
    assert.deepEqual(second.translate(), {
      to: 'de',
      pairs: [{ from: 'en', to: 'de' }],
    });
    second.reset();
    assert.deepEqual(new LauncherStore(file, () => 0).translate(), {
      pairs: [],
    });
    writeFileSync(
      file,
      JSON.stringify({ v: 1, translate: { pairs: [{ from: 'x', to: 1 }] } }),
    );
    assert.deepEqual(new LauncherStore(file, () => 0).translate(), {
      pairs: [],
    });
  });

  test('one is a kind of its own for a hotkey, a short name and a link', () => {
    assert.equal(keysKindOf('translate-pair:en:de'), 'translate-pair');
    assert.ok(DEEP_LINK_KINDS.includes('translate-pair'));
  });
});

describe('what the page may name', () => {
  const tools = new Set<string>();
  const known = (...ids: string[]) => ({
    has: (id: string) => ids.includes(id),
  });

  test('the command is one of the launcher’s', () => {
    assert.ok(APP_COMMANDS.some(({ id }) => id === 'command:translate'));
    assert.equal(checkItemId('command:translate', tools)?.kind, 'command');
  });

  test('a row only while main has it out, a pair only while it is saved', () => {
    assert.equal(checkItemId(TRANSLATION_ID, tools), null);
    assert.equal(
      checkItemId(TRANSLATION_ID, tools, known(TRANSLATION_ID))?.kind,
      'translation',
    );
    assert.equal(checkItemId(sourceRowId('de'), tools), null);
    assert.equal(checkItemId('translate-pair:en:de', tools), null);
    assert.deepEqual(
      checkItemId('translate-pair:en:de', tools, known('translate-pair:en:de')),
      {
        kind: 'translate-pair',
        itemId: 'translate-pair:en:de',
        pair: { from: 'en', to: 'de' },
      },
    );
  });

  test('an action of another kind of row is refused', () => {
    const all = known(TRANSLATION_ID, 'translate-pair:en:de');
    const ask = (itemId: string, action: string) =>
      checkRunRequest({ itemId, action, query: '' }, tools, all);
    assert.ok(ask(TRANSLATION_ID, 'copy-translation'));
    assert.ok(ask('translate-pair:en:de', 'run'));
    assert.ok(ask('translate-pair:en:de', 'set-hotkey'));
    assert.equal(ask(TRANSLATION_ID, 'run'), null);
    assert.equal(ask(TRANSLATION_ID, 'set-hotkey'), null);
    assert.equal(ask(TRANSLATION_ID, 'delete-pair'), null);
    assert.equal(ask('translate-pair:en:de', 'paste-translation'), null);
    assert.equal(ask('translate-pair:en:de', 'trash'), null);
  });

  test('a source row’s id is a language, or detecting it', () => {
    assert.equal(sourceRowOf(sourceRowId(null)), null);
    assert.equal(sourceRowOf(sourceRowId('pt-BR')), 'pt-BR');
    assert.equal(sourceRowOf('translation:from:../x'), undefined);
    assert.equal(sourceRowOf(TRANSLATION_ID), undefined);
  });
});

describe('what is said when it can’t be done', () => {
  test('each reason in plain words, with no path, key or stack', () => {
    const codes = [
      'language-missing',
      'language-unsupported',
      'too-long',
      'model-not-ready',
      'unreadable',
      'failed',
      null,
    ] as const;
    for (const code of codes) {
      for (const from of ['fr', null]) {
        for (const downloaded of [true, false]) {
          const said = translateFailure(code, from, 'en', downloaded);
          assert.ok(said && said.length > 10, String(code));
          assert.doesNotMatch(said, /[/\\]|Error|undefined|null/, said);
        }
      }
    }
    assert.equal(translateFailure('cancelled', 'fr', 'en', false), null);
    assert.match(
      translateFailure('language-missing', 'fr', 'en', false) ?? '',
      /System Settings/,
    );
    assert.match(
      translateFailure('language-missing', 'fr', 'en', true) ?? '',
      /Translate tool/,
    );
  });
});

describe('a face’s stack of views', () => {
  const view: ListView = {
    type: 'list',
    title: 'Translate',
    search: 'main',
    query: 'bonjour',
    sections: [],
  };

  test('a view opens with the text main found for it', () => {
    const stack = stackReducer([], { type: 'push', viewId: 'a', view });
    assert.equal(stack[0].query, 'bonjour');
    const plain = stackReducer([], {
      type: 'push',
      viewId: 'b',
      view: { type: 'list', title: 'Other', sections: [] },
    });
    assert.equal(plain[0].query, '');
  });

  test('main can change what is typed and chosen, in that view only', () => {
    let stack: readonly OpenView[] = stackReducer([], {
      type: 'push',
      viewId: 'a',
      view,
    });
    stack = stackReducer(stack, { type: 'select', itemId: TRANSLATION_ID });
    stack = stackReducer(stack, {
      type: 'patch',
      patch: {
        viewId: 'a',
        op: 'set-search',
        payload: { query: 'hello', filter: 'fr' },
      },
    });
    assert.equal(stack[0].query, 'hello');
    assert.equal(stack[0].filter, 'fr');
    assert.equal(stack[0].selectedId, null);
    assert.equal(stack[0].view, view);
    const other = stackReducer(stack, {
      type: 'patch',
      patch: { viewId: 'zz', op: 'set-search', payload: { query: 'x' } },
    });
    assert.equal(other[0].query, 'hello');
  });
});

// ---- The view itself

interface Asked {
  from: string | null;
  to: string;
  texts: string[];
}

function setUp(
  options: {
    languages?: string[];
    selection?: string | null;
    pasteReady?: boolean;
    canPaste?: boolean;
    pastes?: boolean;
    kept?: TranslateKept;
    /** Answers a request; by default "<to>:<text>", from French. */
    answer?: (asked: Asked) => { from: string; texts: string[] };
    /** Requests are answered only when the test lets them go. */
    held?: boolean;
  } = {},
) {
  const clock = fakeClock();
  const patches: ViewPatch[] = [];
  const views = new Views((patch) => patches.push(patch));
  const asked: Asked[] = [];
  const calls: string[] = [];
  const forgotten: string[] = [];
  const used: string[] = [];
  const mac = {
    languages: options.languages ?? ['en', 'de', 'fr'],
    selection: options.selection ?? null,
    pasteReady: options.pasteReady ?? true,
    canPaste: options.canPaste ?? true,
    pastes: options.pastes ?? true,
  };
  let kept: TranslateKept = options.kept ?? { pairs: [] };
  const letGo: (() => void)[] = [];
  const answer =
    options.answer ??
    (({ from, to, texts }: Asked) => ({
      from: from ?? 'fr',
      texts: texts.map((text) => `${to}:${text}`),
    }));
  const engine: TranslationEngine = {
    languages: () => mac.languages,
    downloaded: () => false,
    translate: async (request) => {
      asked.push(request);
      if (options.held) {
        await new Promise<void>((resolve) => letGo.push(resolve));
      }
      return answer(request);
    },
  };
  const translate = new Translate({
    engine,
    views,
    use: {
      canPaste: () => mac.canPaste,
      pasteReady: () => mac.pasteReady,
      paste: async (content) => {
        calls.push(`paste ${'text' in content ? content.text : 'png'}`);
        return mac.pastes;
      },
      selectedText: async () => {
        calls.push('selection');
        return mac.selection;
      },
      writeText: async (text) => void calls.push(`write ${text}`),
      hidePanel: async () => void calls.push('hide'),
      tell: (title, body) => void calls.push(`tell ${title}: ${body}`),
    },
    kept: () => kept,
    keep: (next) => {
      kept = next;
    },
    forget: (itemId) => void forgotten.push(itemId),
    preferred: () => ['en-GB', 'de-DE'],
    learnt: () => ({ frecency: {}, affinity: {} }),
    recordUse: (itemId) => void used.push(itemId),
    timers: clock.timers,
    now: clock.now,
  });
  const list = (result: RunResult): { viewId: string; view: ListView } => {
    assert.equal(result.kind, 'push');
    const pushed = result as Extract<RunResult, { kind: 'push' }>;
    assert.equal(pushed.view.type, 'list');
    return { viewId: pushed.viewId, view: pushed.view as ListView };
  };
  /** The view's row as the last patch, or the view itself, has it. */
  const rowOf = (view: ListView, viewId: string): LauncherItem => {
    const last = patches.findLast(
      (patch) => patch.viewId === viewId && patch.op === 'set-items',
    );
    const sections = last?.op === 'set-items' ? last.payload : view.sections;
    return sections[0].items[0];
  };
  const run = (action: ActionId, itemId = TRANSLATION_ID) =>
    translate.run({
      kind: 'translation',
      itemId,
      action,
      query: '',
    } as Extract<CheckedRun, { kind: 'translation' }>);
  const runPair = (itemId: string, action: ActionId) =>
    translate.runPair({
      kind: 'translate-pair',
      itemId,
      pair: pairOf(itemId)!,
      action,
      query: '',
    } as Extract<CheckedRun, { kind: 'translate-pair' }>);
  return {
    translate,
    views,
    clock,
    patches,
    asked,
    calls,
    forgotten,
    used,
    mac,
    kept: () => kept,
    letGo,
    list,
    rowOf,
    run,
    runPair,
  };
}

describe('Translate in the launcher', () => {
  test('it translates once typing has stopped for 250 ms, the last text only', async () => {
    const t = setUp();
    const { viewId, view } = t.list(await t.translate.open());
    assert.equal(view.search, 'main');
    assert.equal(view.maxLength, MAX_TRANSLATE_TEXT);
    assert.deepEqual(view.filter, {
      label: 'To',
      // The person's own languages first.
      options: [
        { value: 'en', label: 'English' },
        { value: 'de', label: 'German' },
        { value: 'fr', label: 'French' },
      ],
      value: 'en',
    });
    assert.equal(
      view.sections[0].items[0].title,
      'Type Something to Translate',
    );
    for (const typed of ['b', 'bon', 'bonjour']) {
      const sections = await t.views.search(viewId, typed, 'en');
      assert.equal(sections[0].items[0].title, 'Translating…');
      t.clock.advance(200);
    }
    await settle();
    assert.deepEqual(t.asked, []);
    t.clock.advance(49);
    await settle();
    assert.deepEqual(t.asked, []);
    t.clock.advance(1);
    await settle();
    assert.deepEqual(t.asked, [{ from: null, to: 'en', texts: ['bonjour'] }]);
    const row = t.rowOf(view, viewId);
    assert.equal(row.id, TRANSLATION_ID);
    assert.equal(row.title, 'en:bonjour');
    assert.equal(row.subtitle, 'French (Detected) → English');
    assert.equal(row.detail?.text, 'en:bonjour');
    assert.deepEqual(row.detail?.metadata, [
      { label: 'From', value: 'French (Detected)' },
      { label: 'To', value: 'English' },
    ]);
    // Asked again for the same, nothing more is translated.
    const again = await t.views.search(viewId, 'bonjour', 'en');
    assert.equal(again[0].items[0].title, 'en:bonjour');
    t.clock.advance(1000);
    await settle();
    assert.equal(t.asked.length, 1);
  });

  test('one request at a time: a change meanwhile waits for the one under way', async () => {
    const t = setUp({ held: true });
    const { viewId, view } = t.list(await t.translate.open());
    await t.views.search(viewId, 'un', 'en');
    t.clock.advance(250);
    await settle();
    assert.equal(t.asked.length, 1);
    await t.views.search(viewId, 'deux', 'en');
    t.clock.advance(250);
    await settle();
    assert.equal(t.asked.length, 1);
    t.letGo.shift()!();
    await settle();
    // The first answer isn't shown for other text.
    assert.doesNotMatch(JSON.stringify(t.patches), /en:un/);
    assert.deepEqual(
      t.asked.map(({ texts }) => texts[0]),
      ['un', 'deux'],
    );
    t.letGo.shift()!();
    await settle();
    assert.equal(t.rowOf(view, viewId).title, 'en:deux');
  });

  test('the source isn’t detected again once the person has chosen one', async () => {
    const t = setUp();
    const { viewId, view } = t.list(await t.translate.open());
    await t.views.search(viewId, 'hallo', 'en');
    t.clock.advance(250);
    await settle();
    assert.equal(t.asked[0].from, null);

    const chooser = t.list(await t.run('choose-source'));
    assert.equal(chooser.view.title, 'Translate From');
    assert.deepEqual(
      chooser.view.sections[0].items.map(({ title }) => title),
      ['Detect Language', 'English', 'German', 'French'],
    );
    assert.equal(chooser.view.sections[0].items[0].subtitle, 'Chosen Now');
    assert.equal(t.translate.has(sourceRowId('de')), true);
    assert.deepEqual(await t.run('use-language', sourceRowId('de')), {
      kind: 'done',
      hide: false,
      pop: true,
    });
    await settle();
    assert.deepEqual(t.asked[1], { from: 'de', to: 'en', texts: ['hallo'] });
    assert.equal(t.rowOf(view, viewId).subtitle, 'German → English');

    // Whatever is typed from here on, and into whichever language.
    for (const [typed, to] of [
      ['bonjour tout le monde', 'en'],
      ['ciao', 'fr'],
    ]) {
      await t.views.search(viewId, typed, to);
      t.clock.advance(250);
      await settle();
    }
    assert.deepEqual(
      t.asked.slice(2).map(({ from }) => from),
      ['de', 'de'],
    );
    assert.equal(t.rowOf(view, viewId).subtitle, 'German → French');

    // Until Detect Language is chosen again.
    t.list(await t.run('choose-source'));
    await t.run('use-language', sourceRowId(null));
    await settle();
    assert.equal(t.asked.at(-1)?.from, null);
  });

  test('a saved pair runs with its languages', async () => {
    const t = setUp();
    const first = t.list(await t.translate.open());
    await t.views.search(first.viewId, 'hallo', 'en');
    t.list(await t.run('choose-source'));
    await t.run('use-language', sourceRowId('de'));
    const saved = await t.run('save-pair');
    assert.equal(saved.kind, 'done');
    assert.match(
      (saved as { toast?: string }).toast ?? '',
      /German to English/,
    );
    assert.deepEqual(t.kept().pairs, [{ from: 'de', to: 'en' }]);
    // Saved once only.
    await t.run('save-pair');
    assert.equal(t.kept().pairs.length, 1);

    const id = 'translate-pair:de:en';
    assert.equal(t.translate.has(id), true);
    assert.equal(t.translate.titleOf(id), 'German to English');
    const found = t.translate.search('german');
    assert.deepEqual(
      found.map(({ item }) => [item.id, item.title, item.source]),
      [[id, 'German to English', 'translate-pair']],
    );
    assert.equal(found[0].item.actions[0], 'run');
    assert.equal(t.translate.search('translate').length, 1);
    assert.deepEqual(t.translate.search(''), []);

    t.translate.clear();
    t.asked.length = 0;
    // Another language was used last; the pair's own are what it opens on.
    const kept = t.kept();
    t.translate.search('x');
    assert.equal(kept.to, undefined);
    const { viewId, view } = t.list(await t.runPair(id, 'run'));
    assert.equal(view.title, 'German to English');
    assert.equal(view.filter?.value, 'en');
    assert.deepEqual(t.used, [id]);
    await t.views.search(viewId, 'guten Tag', 'en');
    t.clock.advance(250);
    await settle();
    assert.deepEqual(t.asked, [{ from: 'de', to: 'en', texts: ['guten Tag'] }]);
    assert.equal(t.rowOf(view, viewId).subtitle, 'German → English');
  });

  test('a pair is deleted on the second ask, with its hotkey and ranking', async () => {
    const t = setUp({
      kept: {
        pairs: [
          { from: 'de', to: 'en' },
          { from: 'en', to: 'fr' },
        ],
      },
    });
    const id = 'translate-pair:de:en';
    const asked = await t.runPair(id, 'delete-pair');
    assert.equal((asked as { confirm?: boolean }).confirm, true);
    assert.equal(t.kept().pairs.length, 2);
    assert.deepEqual(t.forgotten, []);
    await t.runPair(id, 'delete-pair');
    assert.deepEqual(t.kept().pairs, [{ from: 'en', to: 'fr' }]);
    assert.deepEqual(t.forgotten, [id]);
    assert.equal(t.translate.has(id), false);
    assert.equal(t.translate.titleOf(id), null);
    await assert.rejects(t.runPair(id, 'run'), /isn’t there any more/);
  });

  test('it starts with the selected text, translated at once, and replaces it', async () => {
    const t = setUp({ selection: '  Guten Morgen \n' });
    const { viewId, view } = t.list(await t.translate.open());
    assert.equal(view.query, 'Guten Morgen');
    await settle();
    // No wait: nothing was typed.
    assert.deepEqual(t.asked, [
      { from: null, to: 'en', texts: ['Guten Morgen'] },
    ]);
    const row = t.rowOf(view, viewId);
    assert.deepEqual(row.actions, [
      'replace-selection',
      'paste-translation',
      'copy-translation',
      'swap-languages',
      'choose-source',
      'save-pair',
    ]);
    t.calls.length = 0;
    assert.deepEqual(await t.run('replace-selection'), {
      kind: 'done',
      hide: true,
    });
    // The panel is out of the way before anything is pasted.
    assert.deepEqual(t.calls, ['hide', 'paste en:Guten Morgen']);
  });

  test('↵ straight after typing waits for the translation, then pastes it', async () => {
    const t = setUp();
    const { viewId } = t.list(await t.translate.open());
    const sections = await t.views.search(viewId, 'salut', 'de');
    assert.deepEqual(sections[0].items[0].actions, [
      'paste-translation',
      'copy-translation',
      'swap-languages',
      'choose-source',
      'save-pair',
    ]);
    // Within the wait: it is asked for at once.
    await t.run('paste-translation');
    assert.deepEqual(t.asked, [{ from: null, to: 'de', texts: ['salut'] }]);
    assert.deepEqual(t.calls.slice(-2), ['hide', 'paste de:salut']);
    assert.equal(t.clock.waiting(), 0);
    // The language chosen is the one it opens on next time.
    assert.equal(t.kept().to, 'de');
  });

  test('copying keeps the panel, and a paste that fails is copied and said', async () => {
    const t = setUp({ pastes: false });
    const { viewId } = t.list(await t.translate.open());
    await t.views.search(viewId, 'salut', 'en');
    assert.deepEqual(await t.run('copy-translation'), {
      kind: 'done',
      hide: false,
      toast: 'Copied',
      thenHide: true,
    });
    assert.deepEqual(t.calls.slice(-1), ['write en:salut']);
    await t.run('paste-translation');
    assert.deepEqual(t.calls.slice(-4), [
      'hide',
      'paste en:salut',
      'write en:salut',
      'tell Copied: It couldn’t be pasted there. Press ⌘V.',
    ]);
  });

  test('swapping tells the face its new text and language, and translates back', async () => {
    const t = setUp();
    const { viewId, view } = t.list(await t.translate.open());
    await t.views.search(viewId, 'bonjour', 'en');
    t.clock.advance(250);
    await settle();
    t.patches.length = 0;
    assert.deepEqual(await t.run('swap-languages'), {
      kind: 'done',
      hide: false,
    });
    assert.deepEqual(t.patches[0], {
      viewId,
      op: 'set-search',
      payload: { query: 'en:bonjour', filter: 'fr' },
    });
    await settle();
    assert.deepEqual(t.asked.at(-1), {
      from: 'en',
      to: 'fr',
      texts: ['en:bonjour'],
    });
    assert.equal(t.rowOf(view, viewId).title, 'fr:en:bonjour');
    assert.equal(t.rowOf(view, viewId).subtitle, 'English → French');
    // The face searching for what it was told changes nothing.
    const before = t.asked.length;
    await t.views.search(viewId, 'en:bonjour', 'fr');
    t.clock.advance(1000);
    await settle();
    assert.equal(t.asked.length, before);
  });

  test('a word too short to tell is translated from an assumed language, and said so', async () => {
    const t = setUp({
      answer: ({ from, to, texts }) => {
        if (from === null) {
          throw new HelperError('language-unsupported', '/private/secret');
        }
        return { from, texts: texts.map((text) => `${to}:${text}`) };
      },
    });
    const { viewId, view } = t.list(await t.translate.open());
    await t.views.search(viewId, 'ja', 'en');
    t.clock.advance(250);
    await settle();
    // English is where it goes, so the next of the person's languages.
    assert.deepEqual(
      t.asked.map(({ from }) => from),
      [null, 'de'],
    );
    const row = t.rowOf(view, viewId);
    assert.equal(row.title, 'en:ja');
    assert.equal(row.subtitle, 'German (Assumed) → English');
  });

  describe('refusals', () => {
    test('nothing opens while no engine can translate', async () => {
      const t = setUp({ languages: [] });
      await assert.rejects(t.translate.open(), {
        message: TRANSLATE_NOT_READY,
      });
      assert.equal(t.translate.has(TRANSLATION_ID), false);
      assert.deepEqual(t.calls, []);
    });

    test('without Accessibility nothing selected is read, pasting copies, and replacing says what it needs', async () => {
      const t = setUp({ selection: 'Guten Morgen', pasteReady: false });
      const { viewId, view } = t.list(await t.translate.open());
      assert.deepEqual(t.calls, []);
      assert.equal(view.query, undefined);
      await t.views.search(viewId, 'salut', 'en');
      assert.ok(!t.rowOf(view, viewId).actions.includes('replace-selection'));
      const pasted = await t.run('paste-translation');
      assert.equal(pasted.kind, 'done');
      assert.equal((pasted as { hide: boolean }).hide, false);
      assert.match((pasted as { toast?: string }).toast ?? '', /Accessibility/);
      assert.deepEqual(t.calls, ['write en:salut']);
      await assert.rejects(t.run('replace-selection'), /Nothing was selected/);
    });

    test('Accessibility taken away after it opened: replacing is refused', async () => {
      const t = setUp({ selection: 'Guten Morgen' });
      t.list(await t.translate.open());
      await settle();
      t.mac.pasteReady = false;
      t.calls.length = 0;
      await assert.rejects(t.run('replace-selection'), /needs Accessibility/);
      assert.deepEqual(t.calls, []);
    });

    test('where pasting can’t be done at all, only copying is offered', async () => {
      const t = setUp({ canPaste: false, pasteReady: false });
      const { viewId } = t.list(await t.translate.open());
      const sections = await t.views.search(viewId, 'salut', 'en');
      assert.deepEqual(sections[0].items[0].actions, [
        'copy-translation',
        'swap-languages',
        'choose-source',
        'save-pair',
      ]);
    });

    test('a selection too long isn’t taken, and that is said', async () => {
      const t = setUp({ selection: 'a'.repeat(MAX_TRANSLATE_TEXT + 1) });
      const { view } = t.list(await t.translate.open());
      assert.equal(view.query, undefined);
      const row = view.sections[0].items[0];
      assert.equal(row.title, 'No Translation');
      assert.equal(row.subtitle, SELECTION_TOO_LONG);
      assert.ok(!row.actions.includes('replace-selection'));
      await settle();
      assert.deepEqual(t.asked, []);
    });

    test('text longer than the view takes is refused before any work', async () => {
      const t = setUp();
      const { viewId } = t.list(await t.translate.open());
      await t.views.search(viewId, 'a'.repeat(MAX_TRANSLATE_TEXT), 'en');
      await assert.rejects(
        t.views.search(viewId, 'a'.repeat(MAX_TRANSLATE_TEXT + 1), 'en'),
        /Not a search/,
      );
      await assert.rejects(
        t.views.search(viewId, 'salut', 'ja'),
        /Not one of its filters/,
      );
    });

    test('a pair this Mac no longer translates doesn’t open', async () => {
      const t = setUp({
        languages: ['en', 'fr'],
        kept: { pairs: [{ from: 'de', to: 'en' }] },
      });
      await assert.rejects(
        t.runPair('translate-pair:de:en', 'run'),
        /German to English can’t be translated on this Mac now/,
      );
      assert.deepEqual(t.used, []);
      assert.equal(t.translate.has(TRANSLATION_ID), false);
    });

    test('a language that was never listed, or is gone, isn’t used', async () => {
      const t = setUp();
      t.list(await t.translate.open());
      assert.equal(t.translate.has(sourceRowId('de')), false);
      t.list(await t.run('choose-source'));
      assert.equal(t.translate.has(sourceRowId('ja')), false);
      t.mac.languages = ['en', 'fr'];
      await assert.rejects(
        t.run('use-language', sourceRowId('de')),
        /isn’t offered any more/,
      );
      await assert.rejects(
        t.run('paste-translation', sourceRowId('fr')),
        /Not an action for a language/,
      );
    });

    test('the engine’s failure is said in plain words, never its own', async () => {
      const t = setUp({
        answer: () => {
          throw new HelperError('language-missing', '/Users/me/models missing');
        },
      });
      const { viewId, view } = t.list(await t.translate.open());
      await t.views.search(viewId, 'bonjour tout le monde', 'en');
      t.clock.advance(250);
      await settle();
      const row = t.rowOf(view, viewId);
      assert.equal(row.title, 'No Translation');
      assert.match(row.subtitle ?? '', /couldn’t be told/);
      assert.doesNotMatch(JSON.stringify(row), /Users|models missing/);
      // What most often puts it right comes first; nothing is pasted.
      assert.deepEqual(row.actions, [
        'choose-source',
        'swap-languages',
        'save-pair',
      ]);
      await assert.rejects(t.run('copy-translation'), /couldn’t be told/);
      // Only what was selected was asked for, as it opened.
      assert.deepEqual(t.calls, ['selection']);
    });

    test('From and To the same is said, with nothing asked of the engine', async () => {
      const t = setUp();
      const { viewId, view } = t.list(await t.translate.open());
      t.list(await t.run('choose-source'));
      await t.run('use-language', sourceRowId('en'));
      await t.views.search(viewId, 'hello', 'en');
      t.clock.advance(250);
      await settle();
      assert.deepEqual(t.asked, []);
      assert.match(
        t.rowOf(view, viewId).subtitle ?? '',
        /From and To are both English/,
      );
      await assert.rejects(t.run('save-pair'), /both English/);
      assert.deepEqual(t.kept().pairs, []);
    });

    test('nothing to swap, or to save, while the source isn’t known', async () => {
      const t = setUp();
      t.list(await t.translate.open());
      await assert.rejects(t.run('swap-languages'), /Translate From/);
      await assert.rejects(t.run('save-pair'), /Translate From/);
      await assert.rejects(t.run('copy-translation'), /Type something/);
    });

    test('no more pairs than there may be', async () => {
      const pairs = readTranslateKept({
        pairs: Array.from({ length: MAX_TRANSLATE_PAIRS }, (_, at) => ({
          from: 'en',
          to: `x${String.fromCharCode(97 + (at % 26))}${String.fromCharCode(97 + Math.floor(at / 26))}`,
        })),
      }).pairs;
      const t = setUp({ kept: { pairs } });
      const { viewId } = t.list(await t.translate.open());
      await t.views.search(viewId, 'bonjour', 'en');
      await assert.rejects(t.run('save-pair'), /at most/);
      assert.equal(t.kept().pairs.length, MAX_TRANSLATE_PAIRS);
    });
  });

  test('once the panel hides nothing of the view is left, and a late answer is dropped', async () => {
    const t = setUp({ held: true });
    const { viewId } = t.list(await t.translate.open());
    await t.views.search(viewId, 'bonjour', 'en');
    t.clock.advance(250);
    await settle();
    assert.equal(t.asked.length, 1);
    await t.views.search(viewId, 'bonsoir', 'en');
    assert.equal(t.clock.waiting(), 1);
    t.views.clear();
    t.translate.clear();
    assert.equal(t.clock.waiting(), 0);
    assert.equal(t.translate.has(TRANSLATION_ID), false);
    t.patches.length = 0;
    t.letGo.shift()!();
    await settle();
    t.clock.advance(1000);
    await settle();
    assert.deepEqual(t.patches, []);
    assert.equal(t.asked.length, 1);
    await assert.rejects(t.run('copy-translation'), /Open Translate first/);
  });

  test('turned off, what was asked of the engine is let go of', async () => {
    const signals: AbortSignal[] = [];
    const t = setUp();
    const engine = (
      t.translate as unknown as { deps: { engine: TranslationEngine } }
    ).deps.engine;
    const real = engine.translate;
    engine.translate = (request, signal) => {
      signals.push(signal);
      return real(request, signal);
    };
    const { viewId } = t.list(await t.translate.open());
    await t.views.search(viewId, 'bonjour', 'en');
    t.clock.advance(250);
    await settle();
    assert.equal(signals[0].aborted, false);
    t.translate.stop();
    assert.equal(signals[0].aborted, true);
  });

  test('the ⌘K panel lists a row’s own actions, ↵ on the first', async () => {
    const t = setUp({ selection: 'Guten Morgen' });
    t.list(await t.translate.open());
    await settle();
    const actions = t.translate.actions({
      kind: 'translation',
      itemId: TRANSLATION_ID,
    });
    assert.deepEqual(
      actions.map(({ id, title, shortcut }) => [id, title, shortcut]),
      [
        ['replace-selection', 'Replace Selection', '↵'],
        ['paste-translation', 'Paste', undefined],
        ['copy-translation', 'Copy to Clipboard', '⌘↵'],
        ['swap-languages', 'Swap Languages', undefined],
        ['choose-source', 'Translate From…', undefined],
        ['save-pair', 'Save as Command', undefined],
      ],
    );
    // And its footer says the same, for a face that decides nothing.
    const { viewId, view } = t.list(await t.translate.open());
    await settle();
    assert.deepEqual(
      footerOf(t.rowOf(view, viewId), {
        frontApp: 'Notes',
        returnOnFile: 'open',
      }),
      [
        { label: 'Replace Selection', keys: ['↵'] },
        { label: 'Copy to Clipboard', keys: ['⌘', '↵'] },
        { label: 'Actions', keys: ['⌘', 'K'] },
      ],
    );
    t.mac.selection = null;
    const typed = t.list(await t.translate.open());
    const [section] = await t.views.search(typed.viewId, 'salut', 'en');
    assert.deepEqual(
      footerOf(section.items[0], {
        frontApp: 'Notes',
        returnOnFile: 'open',
      })[0],
      { label: 'Paste into Notes', keys: ['↵'] },
    );
    const pair = t.translate.actions({
      kind: 'translate-pair',
      itemId: 'translate-pair:de:en',
      pair: { from: 'de', to: 'en' },
    });
    assert.deepEqual(
      pair.map(({ id, title }) => [id, title]),
      [
        ['run', 'Translate'],
        ['set-alias', 'Set Alias…'],
        ['set-hotkey', 'Set Hotkey…'],
        ['copy-deep-link', 'Copy Deep Link'],
        ['reset-ranking', 'Reset Ranking'],
        ['delete-pair', 'Delete Command'],
      ],
    );
    assert.equal(pair.at(-1)?.destructive, true);
  });
});
