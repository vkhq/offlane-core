// SPDX-License-Identifier: GPL-3.0-or-later
// The capture cards as the core keeps them: on a real temporary folder,
// with a fake clock, a fake text reader and a fake launcher. What each
// action answers, what it leaves of the stack, and each refusal: the
// capture gone, the launcher off, a recipe that isn't one, too many pins,
// no text, a folder that can't be saved in. Then the named links the
// store keeps, the methods and who reaches them, Screenshot Finder, and
// the note the commands show where no face draws cards.
import assert from 'node:assert/strict';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  CARD_MS,
  CARD_WORDS,
  CARDS_TOPIC,
  type CardStack,
  captureSaveName,
  MAX_PINS,
} from '../../../shared/capture/card';
import { type Capture, captureFileName } from '../../../shared/capture/types';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { grantableScopes, type Scope } from '../../../shared/core/scopes';
import { topicRules } from '../../../shared/core/topics';
import type { Effect } from '../../../shared/launcher/effects';
import type { OverlayView } from '../../../shared/launcher/overlay';
import type { RunResult } from '../../../shared/launcher/types';
import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import {
  type CardClock,
  type CardSend,
  CaptureCards,
} from '../../../src/capture/card';
import { withCaptures } from '../../../src/capture/finder';
import { CaptureCommands } from '../../../src/capture/launcher';
import { CAPTURE_NAMED, CaptureStore } from '../../../src/capture/store';
import type { ReadOutcome } from '../../../src/launcher/screenshots/queue';
import {
  addCaptureCardMethods,
  captureCardMethods,
} from '../../../src/methods/captureCard';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'capture-cards-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const freshDir = (name: string) => path.join(root, `${name}-${++dirs}`);

const AT = new Date(2026, 11, 13, 14, 5, 32).getTime();
const RECIPE = 'a'.repeat(32);

const capture = (n: number): Capture => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  kind: 'picture',
  width: 800,
  height: 600,
  scale: 2,
  at: AT + n * 1000,
});

/** A clock whose waits run only when it is moved on. */
function fakeClock() {
  let now = AT;
  let waits: { at: number; run: () => void }[] = [];
  const clock: CardClock = {
    now: () => now,
    wait: (ms, then) => {
      const wait = { at: now + ms, run: then };
      waits.push(wait);
      return () => {
        waits = waits.filter((one) => one !== wait);
      };
    },
  };
  const advance = (ms: number) => {
    now += ms;
    for (;;) {
      const due = waits.filter((one) => one.at <= now);
      if (due.length === 0) break;
      waits = waits.filter((one) => !due.includes(one));
      for (const one of due) one.run();
    }
  };
  return { clock, advance };
}

interface SetUp {
  launcher?: boolean;
  recipe?: RunResult;
  read?: (file: string, signal: AbortSignal) => Promise<ReadOutcome>;
  saveFolder?: string;
}

/** Cards over a real store, each capture with a small picture. */
async function setUp(options: SetUp = {}) {
  const dir = freshDir('store');
  const store = new CaptureStore(dir);
  await store.folder();
  const add = async (n: number) => {
    const one = capture(n);
    writeFileSync(path.join(dir, captureFileName(one.id)), `picture ${n}`);
    await store.add({ ...one, file: captureFileName(one.id) });
    return one;
  };
  const { clock, advance } = fakeClock();
  const published: CardStack[] = [];
  const sent: [CardSend, string][] = [];
  const removed: string[] = [];
  const saveFolder = options.saveFolder ?? freshDir('Desktop');
  const cards = new CaptureCards({
    captures: {
      namedPathOf: (id) => store.namedPathOf(id),
      remove: async (id) => {
        removed.push(id);
        await store.remove(id);
      },
    },
    publish: (stack) => published.push(stack),
    launcher: () =>
      options.launcher
        ? {
            send: async (how, file) => {
              sent.push([how, file]);
              return {
                value: how.to === 'recipe' ? options.recipe : undefined,
                effects: [{ kind: 'show' }],
              };
            },
          }
        : null,
    readText:
      options.read ??
      (async () => ({ ok: true, text: 'Hello there\n', engine: 'macos' })),
    saveFolder: async () => saveFolder,
    clock,
  });
  return {
    dir,
    store,
    add,
    cards,
    advance,
    published,
    sent,
    removed,
    saveFolder,
  };
}

const named = (dir: string, one: Capture) =>
  path.join(dir, CAPTURE_NAMED, one.id, captureSaveName(one.at));

describe('the stack the core keeps', () => {
  test('a card for each capture, gone CARD_MS later, each change told', async () => {
    const { add, cards, advance, published } = await setUp();
    cards.taken(await add(1));
    assert.equal(published.length, 1);
    assert.deepEqual(
      published[0].cards.map(({ id }) => id),
      [capture(1).id],
    );
    advance(CARD_MS - 1);
    assert.equal(cards.state().cards.length, 1);
    advance(1);
    assert.equal(cards.state().cards.length, 0);
    assert.equal(published.length, 2);
  });

  test('held by the pointer it stays; let go, it goes later', async () => {
    const { add, cards, advance } = await setUp();
    cards.taken(await add(1));
    cards.hold(capture(1).id, true);
    advance(CARD_MS * 10);
    assert.equal(cards.state().cards.length, 1);
    cards.hold(capture(1).id, false);
    advance(CARD_MS);
    assert.equal(cards.state().cards.length, 0);
  });

  test('a face that draws cards says so by asking for them', async () => {
    const { cards } = await setUp();
    assert.equal(cards.drawn, false);
    cards.state();
    assert.equal(cards.drawn, true);
  });

  test('captures deleted take their cards with them', async () => {
    const { add, cards } = await setUp();
    cards.taken(await add(1));
    cards.taken(await add(2));
    cards.forget([capture(1).id]);
    assert.deepEqual(
      cards.state().cards.map(({ id }) => id),
      [capture(2).id],
    );
  });

  test('the core stopping leaves no card, wait or reading', async () => {
    let aborted = false;
    const { add, cards, advance, published } = await setUp({
      read: (_file, signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            resolve({ ok: false, blame: 'engine' });
          });
        }),
    });
    cards.taken(await add(1));
    const reading = cards.act(capture(1).id, 'text');
    // The reading starts once the named link is made.
    await new Promise((resolve) => setTimeout(resolve, 20));
    cards.stop();
    await assert.rejects(reading, { message: CARD_WORDS.textFailed });
    assert.equal(aborted, true);
    assert.deepEqual(cards.state(), {
      cards: [],
      pins: [],
      keys: null,
      tabbed: null,
    });
    const told = published.length;
    advance(CARD_MS * 2);
    assert.equal(published.length, told);
  });
});

describe('what a card does', () => {
  test('a drag and a copy name the picture by when it was taken', async () => {
    const { dir, add, cards } = await setUp();
    const one = await add(1);
    cards.taken(one);
    const file = named(dir, one);
    assert.deepEqual(await cards.act(one.id, 'drag'), {
      value: {},
      effects: [{ kind: 'dragOut', files: [file] }],
    });
    assert.deepEqual(await cards.act(one.id, 'copy'), {
      value: { note: CARD_WORDS.copied },
      effects: [{ kind: 'copy', files: [file] }],
    });
    assert.equal(readFileSync(file, 'utf8'), 'picture 1');
    // Both leave the card for another go.
    assert.equal(cards.state().cards.length, 1);
  });

  test('saving never writes over a file, and the card goes', async () => {
    const { add, cards, saveFolder } = await setUp();
    const one = await add(1);
    cards.taken(one);
    mkdirSync(saveFolder, { recursive: true });
    const name = captureSaveName(one.at);
    writeFileSync(path.join(saveFolder, name), 'someone else’s');
    const acted = await cards.act(one.id, 'save');
    assert.deepEqual(acted, {
      value: { note: CARD_WORDS.saved(path.basename(saveFolder)) },
      effects: [],
    });
    assert.equal(
      readFileSync(path.join(saveFolder, name), 'utf8'),
      'someone else’s',
    );
    const copy = path.join(saveFolder, name.replace('.png', ' 2.png'));
    assert.equal(readFileSync(copy, 'utf8'), 'picture 1');
    assert.deepEqual(cards.state().cards, []);
  });

  test('a folder that can’t be saved in says so, and keeps the card', async () => {
    const blocked = freshDir('blocked');
    writeFileSync(blocked, 'a file where the folder should be');
    const { add, cards } = await setUp({ saveFolder: blocked });
    cards.taken(await add(1));
    await assert.rejects(cards.act(capture(1).id, 'save'), {
      message: CARD_WORDS.saveFailed,
    });
    assert.equal(cards.state().cards.length, 1);
  });

  test('the text in it is copied, trimmed', async () => {
    const { add, cards } = await setUp();
    cards.taken(await add(1));
    assert.deepEqual(await cards.act(capture(1).id, 'text'), {
      value: { note: CARD_WORDS.textCopied },
      effects: [{ kind: 'copy', text: 'Hello there' }],
    });
  });

  test('a picture with no text says so and copies nothing', async () => {
    const { add, cards } = await setUp({
      read: async () => ({ ok: true, text: '  \n', engine: 'macos' }),
    });
    cards.taken(await add(1));
    assert.deepEqual(await cards.act(capture(1).id, 'text'), {
      value: { note: CARD_WORDS.noText },
      effects: [],
    });
  });

  test('text that can’t be read says so', async () => {
    const { add, cards } = await setUp({
      read: async () => ({ ok: false, blame: 'engine' }),
    });
    cards.taken(await add(1));
    await assert.rejects(cards.act(capture(1).id, 'text'), {
      message: CARD_WORDS.textFailed,
    });
  });

  test('the caller going ends the reading', async () => {
    const { add, cards } = await setUp({
      read: (_file, signal) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () =>
            resolve({ ok: false, blame: 'engine' }),
          );
        }),
    });
    cards.taken(await add(1));
    const caller = new AbortController();
    const reading = cards.act(capture(1).id, 'text', undefined, caller.signal);
    caller.abort();
    await assert.rejects(reading, { message: CARD_WORDS.textFailed });
  });

  test('Mark Up, a tool and a recipe go through the launcher', async () => {
    const { dir, add, cards, sent } = await setUp({
      launcher: true,
      recipe: { kind: 'done', hide: true, job: 'run-1' },
    });
    for (const n of [1, 2, 3]) cards.taken(await add(n));
    const markup = await cards.act(capture(1).id, 'markup');
    assert.deepEqual(markup.effects, [{ kind: 'show' }]);
    await cards.act(capture(2).id, 'tool');
    const recipe = await cards.act(capture(3).id, 'recipe', RECIPE);
    assert.deepEqual(recipe.effects, [{ kind: 'show' }, { kind: 'show' }]);
    assert.deepEqual(sent, [
      [{ to: 'markup' }, named(dir, capture(1))],
      [{ to: 'tool' }, named(dir, capture(2))],
      [{ to: 'recipe', recipe: RECIPE }, named(dir, capture(3))],
    ]);
    // Mark Up's card goes; the others stay, saying where they went.
    assert.deepEqual(
      cards.state().cards.map(({ id, until, sent }) => ({ id, until, sent })),
      [
        {
          id: capture(3).id,
          until: null,
          sent: { to: 'recipe', job: 'run-1' },
        },
        { id: capture(2).id, until: null, sent: { to: 'tool' } },
      ],
    );
  });

  test('a capture sent on can still be deleted from its card', async () => {
    const { dir, add, cards, advance, removed } = await setUp({
      launcher: true,
      recipe: { kind: 'done', hide: true, job: 'run-1' },
    });
    cards.taken(await add(1));
    cards.taken(await add(2));
    await cards.act(capture(1).id, 'tool');
    await cards.act(capture(2).id, 'recipe', RECIPE);
    // Long after a card would have gone by itself, both are there.
    advance(CARD_MS * 100);
    assert.equal(cards.state().cards.length, 2);
    for (const n of [1, 2]) await cards.act(capture(n).id, 'delete');
    assert.deepEqual(removed, [capture(1).id, capture(2).id]);
    assert.deepEqual(cards.state().cards, []);
    for (const n of [1, 2]) {
      assert.equal(
        existsSync(path.join(dir, captureFileName(capture(n).id))),
        false,
      );
    }
  });

  test('closed, a card sent on goes, and its capture is kept', async () => {
    const { dir, add, cards } = await setUp({ launcher: true });
    cards.taken(await add(1));
    await cards.act(capture(1).id, 'tool');
    await cards.act(capture(1).id, 'close');
    assert.deepEqual(cards.state().cards, []);
    assert.ok(existsSync(path.join(dir, captureFileName(capture(1).id))));
  });

  test('a recipe asking its options first is sent with no run yet', async () => {
    const view = { type: 'list', sections: [] } as never;
    const { add, cards } = await setUp({
      launcher: true,
      recipe: { kind: 'push', viewId: 'v1', view },
    });
    cards.taken(await add(1));
    await cards.act(capture(1).id, 'recipe', RECIPE);
    assert.deepEqual(cards.state().cards[0].sent, { to: 'recipe' });
  });

  test('a pinned picture sent on stays pinned, for Delete', async () => {
    const { add, cards, removed } = await setUp({
      launcher: true,
      recipe: { kind: 'done', hide: true, job: 'run-1' },
    });
    cards.taken(await add(1));
    await cards.act(capture(1).id, 'pin');
    await cards.act(capture(1).id, 'tool');
    await cards.act(capture(1).id, 'recipe', RECIPE);
    assert.deepEqual(cards.state().pins, [capture(1)]);
    await cards.act(capture(1).id, 'delete');
    assert.deepEqual(removed, [capture(1).id]);
    assert.deepEqual(cards.state().pins, []);
  });

  test('a recipe that couldn’t start says why, and keeps the card', async () => {
    const { add, cards } = await setUp({
      launcher: true,
      recipe: { kind: 'done', hide: false, toast: 'That recipe can’t run' },
    });
    cards.taken(await add(1));
    await assert.rejects(cards.act(capture(1).id, 'recipe', RECIPE), {
      message: 'That recipe can’t run',
    });
    assert.equal(cards.state().cards.length, 1);
  });

  test('a recipe asking for its options shows that form', async () => {
    const view = { type: 'list', sections: [] } as never;
    const { add, cards } = await setUp({
      launcher: true,
      recipe: { kind: 'push', viewId: 'v1', view },
    });
    cards.taken(await add(1));
    const acted = await cards.act(capture(1).id, 'recipe', RECIPE);
    assert.deepEqual(acted.effects.at(-1), {
      kind: 'pushView',
      viewId: 'v1',
      view,
    } satisfies Effect);
  });

  test('pinned, it leaves the stack; unpinned, it goes', async () => {
    const { add, cards } = await setUp();
    cards.taken(await add(1));
    await cards.act(capture(1).id, 'pin');
    assert.deepEqual(cards.state().cards, []);
    assert.deepEqual(cards.state().pins, [capture(1)]);
    // What a pinned picture can do, it still does.
    assert.equal((await cards.act(capture(1).id, 'copy')).effects.length, 1);
    await assert.rejects(cards.act(capture(1).id, 'close'), {
      message: CARD_WORDS.notOffered,
    });
    await cards.act(capture(1).id, 'unpin');
    assert.deepEqual(cards.state().pins, []);
  });

  test('closing a card keeps its capture; deleting it doesn’t', async () => {
    const { dir, add, cards, removed } = await setUp();
    cards.taken(await add(1));
    cards.taken(await add(2));
    await cards.act(capture(1).id, 'close');
    assert.ok(existsSync(path.join(dir, captureFileName(capture(1).id))));
    await cards.act(capture(2).id, 'delete');
    assert.deepEqual(removed, [capture(2).id]);
    assert.equal(
      existsSync(path.join(dir, captureFileName(capture(2).id))),
      false,
    );
    assert.equal(
      existsSync(path.join(dir, CAPTURE_NAMED, capture(2).id)),
      false,
    );
    assert.deepEqual(cards.state().cards, []);
  });
});

describe('refusals', () => {
  test('a capture with no card or pin', async () => {
    const { add, cards } = await setUp();
    await add(1);
    await assert.rejects(cards.act(capture(1).id, 'copy'), {
      message: 'That capture isn’t there any more',
    });
  });

  test('a capture gone from the disk takes its card with it', async () => {
    const { dir, add, cards } = await setUp();
    cards.taken(await add(1));
    rmSync(path.join(dir, captureFileName(capture(1).id)));
    rmSync(path.join(dir, CAPTURE_NAMED), { recursive: true, force: true });
    await assert.rejects(cards.act(capture(1).id, 'copy'), {
      message: 'That capture isn’t there any more',
    });
    assert.deepEqual(cards.state().cards, []);
  });

  test('with the launcher off, nothing is sent on', async () => {
    const { add, cards } = await setUp();
    cards.taken(await add(1));
    for (const action of ['markup', 'tool'] as const) {
      await assert.rejects(cards.act(capture(1).id, action), {
        message: CARD_WORDS.notOffered,
      });
    }
    assert.equal(cards.state().cards.length, 1);
  });

  test('a recipe is named only by its id, and only to run it', async () => {
    const { add, cards, sent } = await setUp({ launcher: true });
    cards.taken(await add(1));
    await assert.rejects(cards.act(capture(1).id, 'recipe', '../x'), {
      message: CARD_WORDS.noRecipe,
    });
    await assert.rejects(cards.act(capture(1).id, 'recipe'), {
      message: CARD_WORDS.notOffered,
    });
    await assert.rejects(cards.act(capture(1).id, 'copy', RECIPE), {
      message: CARD_WORDS.notOffered,
    });
    assert.deepEqual(sent, []);
  });

  test('a card can’t be unpinned', async () => {
    const { add, cards } = await setUp();
    cards.taken(await add(1));
    await assert.rejects(cards.act(capture(1).id, 'unpin'), {
      message: CARD_WORDS.notOffered,
    });
  });

  test('past the most pinned, one more is refused and its card kept', async () => {
    const { add, cards } = await setUp();
    for (let n = 1; n <= MAX_PINS; n++) {
      cards.taken(await add(n));
      await cards.act(capture(n).id, 'pin');
    }
    cards.taken(await add(99));
    await assert.rejects(cards.act(capture(99).id, 'pin'), {
      message: CARD_WORDS.pinsFull,
    });
    assert.equal(cards.state().cards.length, 1);
    assert.equal(cards.state().pins.length, MAX_PINS);
  });
});

describe('the named links the store keeps', () => {
  test('one per capture, made again if it was taken away', async () => {
    const { dir, store, add } = await setUp();
    const one = await add(1);
    const file = await store.namedPathOf(one.id);
    assert.equal(file, named(dir, one));
    rmSync(path.join(dir, CAPTURE_NAMED), { recursive: true });
    assert.equal(await store.namedPathOf(one.id), file);
    assert.equal(readFileSync(file as string, 'utf8'), 'picture 1');
  });

  test('a link put in its place by another program is not followed', async () => {
    const { dir, store, add } = await setUp();
    const one = await add(1);
    const elsewhere = freshDir('elsewhere');
    writeFileSync(elsewhere, 'not a capture');
    const folder = path.join(dir, CAPTURE_NAMED, one.id);
    mkdirSync(folder, { recursive: true });
    symlinkSync(elsewhere, named(dir, one));
    const file = await store.namedPathOf(one.id);
    assert.equal(readFileSync(file as string, 'utf8'), 'picture 1');
    assert.equal(readFileSync(elsewhere, 'utf8'), 'not a capture');
  });

  test('none for a capture that isn’t kept', async () => {
    const { store } = await setUp();
    assert.equal(await store.namedPathOf(capture(5).id), null);
  });

  test('a sweep keeps those of captures kept, and nothing else', async () => {
    const { dir, store, add } = await setUp();
    const one = await add(1);
    await store.namedPathOf(one.id);
    const stray = path.join(dir, CAPTURE_NAMED, capture(7).id);
    mkdirSync(stray, { recursive: true });
    writeFileSync(path.join(stray, 'x.png'), 'left over');
    linkSync(
      path.join(dir, captureFileName(one.id)),
      path.join(dir, CAPTURE_NAMED, 'loose.png'),
    );
    await store.sweep(AT + 10_000, new Set());
    assert.deepEqual(readdirSync(path.join(dir, CAPTURE_NAMED)), [one.id]);
    assert.ok(existsSync(named(dir, one)));
  });

  test('a capture swept as old takes its link with it', async () => {
    const { dir, store, add } = await setUp();
    const one = await add(1);
    await store.namedPathOf(one.id);
    await store.sweep(one.at + 8 * 86_400_000, new Set());
    assert.equal(existsSync(path.join(dir, CAPTURE_NAMED, one.id)), false);
  });
});

// ---- Methods

const context = (
  principal: Principal,
  held: ReadonlySet<Scope> = scopesFor(principal),
): CallContext => ({
  principal,
  scopes: held,
  owner: principal.kind === 'app' ? localOwner(1) : ownerKey('c1', '0'),
  signal: new AbortController().signal,
  audit: () => {},
});
const app = context({ kind: 'app' });

function fakeMethods() {
  const asked: [string, unknown[]][] = [];
  const note =
    (name: string, answer: unknown = {}) =>
    (...args: unknown[]) => {
      asked.push([name, args]);
      return answer;
    };
  const registry = new Registry({ hidden: [] });
  addCaptureCardMethods(registry, {
    cards: {
      state: note('state'),
      hold: note('hold'),
      moveKeys: note('moveKeys'),
      act: note('act'),
    } as never,
    captures: { namedPathOf: async () => '/where/it/is.png' },
  });
  return { registry, asked };
}

describe('methods', () => {
  const scopes = {
    'capture.cards': 'launcher',
    'capture.card.hold': 'launcher',
    'capture.card.moveKeys': 'launcher',
    'capture.card.act': 'launcher',
    'capture.file': 'files.tokens',
  };

  test('each needs a scope no grant holds', () => {
    const methods = captureCardMethods({ cards: {}, captures: {} } as never);
    assert.deepEqual(
      Object.fromEntries(methods.map(({ name, scope }) => [name, scope])),
      scopes,
    );
    assert.equal(grantableScopes.includes('launcher'), false);
    assert.equal(grantableScopes.includes('files.tokens'), false);
    assert.deepEqual(topicRules[CARDS_TOPIC], {
      scope: 'launcher',
      kind: 'state',
    });
  });

  test('an AI app is refused each, before its params are read', async () => {
    const { registry, asked } = fakeMethods();
    const grant = context(
      { kind: 'grant', grant: 'g1', name: 'An AI app' },
      new Set(grantableScopes),
    );
    for (const name of Object.keys(scopes)) {
      const outcome = await registry.call(name, grant, { junk: true });
      assert.ok('error' in outcome, name);
      assert.equal(outcome.error.code, errorCodes.forbidden, name);
    }
    assert.deepEqual(asked, []);
  });

  test('what is passed on, and the path only to the app', async () => {
    const { registry, asked } = fakeMethods();
    const id = capture(1).id;
    for (const [name, params] of [
      ['capture.cards', undefined],
      ['capture.card.hold', { id, on: true }],
      ['capture.card.moveKeys', { back: true }],
      ['capture.card.act', { id, action: 'recipe', recipe: RECIPE }],
    ] as const) {
      const outcome = await registry.call(name, app, params);
      assert.ok('result' in outcome, name);
    }
    assert.deepEqual(
      asked.map(([name, args]) => [name, args.slice(0, 3)]),
      [
        ['state', []],
        ['hold', [id, true]],
        ['moveKeys', [true]],
        ['act', [id, 'recipe', RECIPE]],
      ],
    );
    const file = await registry.call('capture.file', app, { id });
    assert.ok('result' in file);
    assert.deepEqual(file.result, { path: '/where/it/is.png' });
  });

  test('anything not of the right shape is refused', async () => {
    const { registry, asked } = fakeMethods();
    const id = capture(1).id;
    for (const [name, params] of [
      ['capture.cards', { extra: 1 }],
      ['capture.card.hold', { id, on: 'yes' }],
      ['capture.card.hold', { id: 'not-an-id', on: true }],
      ['capture.card.hold', { id: `../${id}`, on: true }],
      ['capture.card.moveKeys', { back: 1 }],
      ['capture.card.act', { id, action: 'open' }],
      ['capture.card.act', { id, action: 'recipe', recipe: 7 }],
      ['capture.card.act', { id, action: 'copy', path: '/etc/passwd' }],
      ['capture.file', { id: 42 }],
      ['capture.file', { id, out: '/tmp/x' }],
    ] as const) {
      const outcome = await registry.call(name, app, params);
      assert.ok('error' in outcome, `${name} ${JSON.stringify(params)}`);
    }
    assert.deepEqual(asked, []);
  });
});

// ---- Screenshot Finder, and the commands

describe('in Screenshot Finder', () => {
  test('captures are listed beside Spotlight’s, each once', async () => {
    const finders = withCaptures(
      { captures: { find: async () => ['/Desktop/a.png', '/x/Capture.png'] } },
      { namedPaths: async () => ['/x/Capture.png', '/x/Capture 2.png'] },
      '/x',
    );
    assert.deepEqual(await finders.captures?.find?.(), [
      '/Desktop/a.png',
      '/x/Capture.png',
      '/x/Capture 2.png',
    ]);
  });

  test('without Spotlight, captures alone; with none, Spotlight’s', async () => {
    const ours = withCaptures(
      { captures: { find: async () => null } },
      { namedPaths: async () => ['/x/Capture.png'] },
      '/x',
    );
    assert.deepEqual(await ours.captures?.find?.(), ['/x/Capture.png']);
    const theirs = withCaptures(
      { captures: { find: async () => ['/Desktop/a.png'] } },
      {
        namedPaths: async () => {
          throw new Error('unreadable');
        },
      },
      '/x',
    );
    assert.deepEqual(await theirs.captures?.find?.(), ['/Desktop/a.png']);
  });

  test('both folders are watched, and both watches stop', () => {
    const watching = new Set<string>();
    const finders = withCaptures(
      {
        captures: {
          watch: (folder) => {
            watching.add(folder);
            return () => watching.delete(folder);
          },
        },
      },
      { namedPaths: async () => [] },
      '/captures',
    );
    const stop = finders.captures?.watch?.('/Desktop', () => {});
    assert.deepEqual([...watching].sort(), ['/Desktop', '/captures']);
    stop?.();
    assert.equal(watching.size, 0);
  });
});

describe('the note after a capture taken from the launcher', () => {
  function run(carded: boolean | undefined) {
    const overlays: OverlayView[] = [];
    const commands = new CaptureCommands({
      captures: () => ({
        take: async () => capture(1),
        ...(carded !== undefined && { carded: () => carded }),
      }),
      hidePanel: async () => {},
      overlay: (view) => {
        overlays.push(view);
        return true;
      },
    });
    return commands.run('command:capture-area').then(() => overlays);
  }

  test('shows where no face draws cards', async () => {
    assert.equal((await run(undefined)).length, 1);
    assert.equal((await run(false)).length, 1);
  });

  test('gives way to the card where one does', async () => {
    assert.deepEqual(await run(true), []);
  });
});

describe('what a card says once its run is undone', () => {
  test('a file left as another run’s is never said to have changed', () => {
    assert.equal(CARD_WORDS.undone(2, 0), 'Undone: moved to the Trash');
    assert.equal(
      CARD_WORDS.undone(2, 1),
      'Undone: moved 2 files to the Trash. 1 file has changed since the run, so it was left.',
    );
    assert.equal(
      CARD_WORDS.undone(2, 1, 1),
      'Undone: moved 2 files to the Trash. 1 file is also another run’s, so it was left.',
    );
  });
});
