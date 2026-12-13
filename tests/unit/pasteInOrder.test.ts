import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { LauncherDatabase } from '../../src/launcher/database';
import type { KeySealer } from '../../src/launcher/db';
import { ClipHistory } from '../../src/launcher/features/clipboard/history';
import {
  IN_ORDER_OWNER,
  PasteInOrder,
  type PasteInOrderDeps,
} from '../../src/launcher/features/clipboard/inOrder';
import { ClipboardView } from '../../src/launcher/features/clipboard/view';
import type { InputFeature } from '../../src/input/monitor';
import { Views } from '../../src/launcher/views';
import {
  collected,
  COLLECT_ID,
  IN_ORDER_COMMANDS,
  IN_ORDER_MS,
  IN_ORDER_OVERLAY_ID,
  inOrderOverlay,
  isJoinWith,
  joinTexts,
  MAX_IN_ORDER,
  PASTE_NEXT_ID,
  startCollecting,
  startPasting,
  STOP_IN_ORDER_ID,
  takeNext,
  togglePick,
} from '../../shared/launcher/clipboard/inOrder';
import {
  APP_COMMANDS,
  checkRunRequest,
  ITEM_ACTIONS,
  mayDeepLink,
  mayHaveHotkey,
} from '../../shared/launcher/commands';
import type { PasteContent } from '../../shared/launcher/effects';
import type { OverlayView } from '../../shared/launcher/overlay';
import { overlayOf } from '../../shared/launcher/overlay';

describe('Paste in Order: what it pastes, and when', () => {
  const all = () => true;

  test('pastes in the order picked, each once, and says how far it is', () => {
    let state = startPasting([3, 1, 2, 1], 0);
    assert.ok(state);
    assert.deepEqual(state.ids, [3, 1, 2]);
    const pasted: string[] = [];
    for (;;) {
      const step = takeNext(state, all, 1);
      if (step.kind !== 'paste') {
        assert.equal(step.kind, 'empty');
        break;
      }
      pasted.push(`${step.id}: ${step.place} of ${step.total}`);
      state = step.state;
    }
    assert.deepEqual(pasted, ['3: 1 of 3', '1: 2 of 3', '2: 3 of 3']);
  });

  test('nothing picked starts nothing, and no more than the most are taken', () => {
    assert.equal(startPasting([], 0), null);
    const many = Array.from({ length: MAX_IN_ORDER + 5 }, (_, i) => i + 1);
    assert.equal(startPasting(many, 0)?.ids.length, MAX_IN_ORDER);
    assert.equal(
      togglePick(many.slice(0, MAX_IN_ORDER), 999).length,
      MAX_IN_ORDER,
    );
  });

  test('a copy deleted half-way is skipped, and the count says so', () => {
    const gone = new Set<number>();
    let state = startPasting([1, 2, 3, 4], 0)!;
    let step = takeNext(state, (id) => !gone.has(id), 1);
    assert.ok(step.kind === 'paste');
    assert.deepEqual([step.id, step.place, step.total], [1, 1, 4]);
    state = step.state;
    gone.add(2);
    step = takeNext(state, (id) => !gone.has(id), 2);
    assert.ok(step.kind === 'paste');
    assert.deepEqual([step.id, step.place, step.total], [3, 2, 3]);
    state = step.state;
    gone.add(4);
    assert.equal(takeNext(state, (id) => !gone.has(id), 3).kind, 'empty');
  });

  test('collecting takes copies in the order copied, until the first paste', () => {
    let state = startCollecting(0);
    assert.equal(takeNext(state, all, 1).kind, 'nothing-yet');
    state = collected(state, 7, 1)!;
    state = collected(state, 5, 2)!;
    // The same thing copied again is wanted again.
    state = collected(state, 7, 3)!;
    assert.deepEqual(state.ids, [7, 5, 7]);
    const step = takeNext(state, all, 4);
    assert.ok(step.kind === 'paste');
    assert.equal(step.state.mode, 'paste');
    // A new copy while pasting isn't added.
    assert.equal(collected(step.state, 9, 5), null);
  });

  test('ends 10 minutes after it was last used, not before', () => {
    let state = startPasting([1, 2], 0)!;
    const step = takeNext(state, all, IN_ORDER_MS - 1);
    assert.ok(step.kind === 'paste');
    state = step.state;
    assert.equal(takeNext(state, all, 2 * IN_ORDER_MS - 2).kind, 'paste');
    assert.equal(takeNext(state, all, 2 * IN_ORDER_MS).kind, 'expired');
    assert.equal(collected(startCollecting(0), 1, IN_ORDER_MS), null);
  });

  test('a pick is undone by picking it again, keeping the rest in order', () => {
    assert.deepEqual(togglePick([1, 2, 3], 2), [1, 3]);
    assert.deepEqual(togglePick([1, 3], 2), [1, 3, 2]);
  });

  test('pasted all together with a line break, a comma or a space', () => {
    assert.equal(joinTexts(['a', 'b c', 'd'], 'line'), 'a\nb c\nd');
    assert.equal(joinTexts(['a', 'b'], 'comma'), 'a, b');
    assert.equal(joinTexts(['a', 'b'], 'space'), 'a b');
    assert.ok(isJoinWith('comma'));
    assert.ok(!isJoinWith('toString'));
    assert.ok(!isJoinWith(undefined));
  });

  test('its notes are overlays a screen takes, and only an ending one goes by itself', () => {
    const notes = [
      inOrderOverlay({ kind: 'collecting', count: 0, hotkey: null }),
      inOrderOverlay({ kind: 'collecting', count: 2, hotkey: '⌃⌥V' }),
      inOrderOverlay({ kind: 'ready', total: 5, hotkey: '⌃⌥V' }),
      inOrderOverlay({ kind: 'pasted', place: 2, total: 5 }),
      inOrderOverlay({ kind: 'pasted', place: 5, total: 5 }),
      inOrderOverlay({ kind: 'ended', why: 'secure' }),
    ];
    for (const note of notes) {
      assert.deepEqual(overlayOf(note), note);
      assert.equal(note.clickThrough, true);
    }
    const [, two, ready, pasted, last, secure] = notes;
    // Each goes by itself, so none is left should the core stop.
    assert.ok(notes.every(({ ms }) => ms !== undefined));
    assert.ok(two.content.kind === 'hud');
    assert.match(two.content.detail ?? '', /Press ⌃⌥V/);
    assert.ok(ready.content.kind === 'hud');
    assert.equal(ready.content.title, 'Paste in Order: 5');
    assert.ok(pasted.content.kind === 'hud');
    assert.equal(pasted.content.title, '2 of 5');
    assert.ok((last.ms ?? 0) < (pasted.ms ?? 0));
    assert.ok(secure.content.kind === 'hud');
    assert.equal(secure.content.tone, 'warning');
  });

  test('its commands can have hotkeys, and a copy offers the picking', () => {
    const ids = APP_COMMANDS.map(({ id }) => id as string);
    for (const id of [PASTE_NEXT_ID, COLLECT_ID, STOP_IN_ORDER_ID]) {
      assert.ok(ids.includes(id), id);
    }
    assert.equal(IN_ORDER_COMMANDS.length, 3);
    assert.ok(ITEM_ACTIONS.clip.includes('pick-clip'));
    assert.ok(ITEM_ACTIONS.clip.includes('paste-in-order'));
  });

  test('no link runs what pastes or collects copies, though a hotkey may', () => {
    for (const id of [PASTE_NEXT_ID, COLLECT_ID]) {
      assert.ok(mayHaveHotkey(id), id);
      assert.ok(!mayDeepLink(id), id);
    }
    assert.ok(mayDeepLink(STOP_IN_ORDER_ID));
  });

  test('Paste All Together is taken only with a way of joining them', () => {
    const known = { has: () => true };
    const ask = (choice: unknown) =>
      checkRunRequest(
        { itemId: 'clip:4', action: 'paste-together', query: '', choice },
        new Set(),
        known,
      );
    assert.equal(ask('line')?.inChoice, 'line');
    assert.equal(ask('semicolon'), null);
    assert.equal(ask(undefined), null);
    assert.equal(ask({ toString: () => 'line' }), null);
  });
});

/** Clipboard history as Paste in Order reads it, and the rest of the Mac. */
function make(over: Partial<PasteInOrderDeps> = {}) {
  const rows = new Map<number, { kind: 'text' | 'image'; body: string }>([
    [1, { kind: 'text', body: 'one' }],
    [2, { kind: 'text', body: 'two' }],
    [3, { kind: 'text', body: 'three' }],
    [4, { kind: 'image', body: 'png' }],
  ]);
  const state = {
    enabled: true,
    open: true,
    ready: true,
    secure: false,
    pastes: true,
    time: 0,
    hotkey: '⌃⌥V' as string | null,
  };
  const did: string[] = [];
  const notes: OverlayView[] = [];
  const timers: { run: () => void; ms: number; off: boolean }[] = [];
  const monitor = { features: new Map<string, InputFeature>() };
  const history: PasteInOrderDeps['history'] = {
    state: () => (state.open ? { state: 'open' } : { state: 'closed' }),
    get: (id) => {
      const row = rows.get(id);
      return row ? ({ id, kind: row.kind } as never) : null;
    },
    body: (id) => {
      const row = rows.get(id);
      return row && row.kind !== 'image' ? Buffer.from(row.body) : null;
    },
    image: async (id) => {
      const row = rows.get(id);
      return row?.kind === 'image' ? Buffer.from(row.body) : null;
    },
    hashOf: (id) => (rows.has(id) ? `h${id}` : null),
    touch: (hash) => {
      did.push(`touch ${hash}`);
      return null;
    },
    mac: (_kind, content) => `mac ${content}`,
  };
  const deps: PasteInOrderDeps = {
    history,
    enabled: () => state.enabled,
    ownCopy: (hash, kind) => void did.push(`own ${kind} ${hash}`),
    pasteReady: () => state.ready,
    secureInput: () => state.secure,
    paste: async (content: PasteContent) => {
      did.push(
        `paste ${'text' in content ? content.text : Buffer.from(content.png).toString()}`,
      );
      return state.pastes;
    },
    writeText: async (text) => void did.push(`write ${text}`),
    writeImage: async (png) =>
      void did.push(`write image ${Buffer.from(png).toString()}`),
    hidePanel: async () => void did.push('hide'),
    tell: (title, body) => void did.push(`tell ${title}: ${body}`),
    overlay: (view) => {
      notes.push(view);
      return true;
    },
    hideOverlay: (id) => void did.push(`hide overlay ${id}`),
    monitor: {
      set: (owner, feature) => {
        monitor.features.set(owner, feature);
        return { ok: true, value: undefined };
      },
      remove: (owner) => void monitor.features.delete(owner),
    },
    hotkey: () => state.hotkey,
    now: () => state.time,
    later: (run, ms) => {
      const timer = { run, ms, off: false };
      timers.push(timer);
      return () => void (timer.off = true);
    },
    log: () => {},
    ...over,
  };
  const feature = new PasteInOrder(deps);
  const titles = () =>
    notes.map((note) =>
      note.content.kind === 'hud' ? note.content.title : note.content.kind,
    );
  const pastes = () => did.filter((one) => one.startsWith('paste '));
  /** Esc, as the input monitor hears it. */
  const esc = () =>
    monitor.features
      .get(IN_ORDER_OWNER)
      ?.match({ kind: 'down', id: 'esc', app: '', at: 0 });
  return {
    feature,
    rows,
    state,
    did,
    notes,
    timers,
    monitor,
    titles,
    pastes,
    esc,
  };
}

describe('Paste in Order, as the launcher runs it', () => {
  test('pastes what was picked, in order, one per press, with the count', async () => {
    const { feature, did, titles, pastes, monitor } = make();
    feature.pick(2);
    feature.pick(3);
    feature.pick(1);
    assert.deepEqual(feature.placeOf(3), { place: 2, total: 3 });
    assert.deepEqual(await feature.pasteInOrder(), {
      kind: 'done',
      hide: true,
    });
    assert.deepEqual(feature.picked(), []);
    assert.ok(monitor.features.has(IN_ORDER_OWNER));
    for (let i = 0; i < 3; i += 1) await feature.next();
    assert.deepEqual(pastes(), ['paste two', 'paste three', 'paste one']);
    // Each is told to clipboard history first, so it isn't a new copy.
    assert.deepEqual(did.slice(1, 4), ['own text h2', 'paste two', 'touch h2']);
    assert.deepEqual(titles(), [
      'Paste in Order: 3',
      '1 of 3',
      '2 of 3',
      '3 of 3',
    ]);
    // It ended with the last: Esc is no longer listened for.
    assert.equal(feature.active(), null);
    assert.ok(!monitor.features.has(IN_ORDER_OWNER));
    await assert.rejects(feature.next(), /Nothing is waiting/);
  });

  test('a picture is pasted as a picture', async () => {
    const { feature, did } = make();
    feature.pick(4);
    await feature.pasteInOrder();
    await feature.next();
    assert.ok(did.includes('own image h4'));
    assert.ok(did.includes('paste png'));
  });

  test('an item deleted half-way is skipped', async () => {
    const { feature, rows, pastes, titles } = make();
    for (const id of [1, 2, 3]) feature.pick(id);
    await feature.pasteInOrder();
    await feature.next();
    rows.delete(2);
    await feature.next();
    assert.deepEqual(pastes(), ['paste one', 'paste three']);
    assert.deepEqual(titles().slice(1), ['1 of 3', '2 of 2']);
    assert.equal(feature.active(), null);
  });

  test('every one picked deleted meanwhile: nothing is pasted, and it ends', async () => {
    const { feature, rows, pastes } = make();
    feature.pick(1);
    await feature.pasteInOrder();
    rows.delete(1);
    await feature.next();
    assert.deepEqual(pastes(), []);
    assert.equal(feature.active(), null);
  });

  test('a password field stops it, and nothing is pasted there', async () => {
    const { feature, state, pastes, titles, monitor } = make();
    feature.pick(1);
    feature.pick(2);
    await feature.pasteInOrder();
    state.secure = true;
    await feature.next();
    assert.deepEqual(pastes(), []);
    assert.equal(titles().at(-1), 'Paste in Order Stopped');
    assert.equal(feature.active(), null);
    assert.ok(!monitor.features.has(IN_ORDER_OWNER));
    state.secure = false;
    await assert.rejects(feature.next(), /Nothing is waiting/);
  });

  test('collecting: copies join in order, and one made while pasting doesn’t', async () => {
    const { feature, pastes, titles } = make();
    await feature.collect();
    await assert.rejects(feature.next(), /Nothing has been collected/);
    feature.copied(3);
    feature.copied(null);
    feature.copied(1);
    assert.deepEqual(titles(), [
      'Collecting Copies',
      'Collected 1 Copy',
      'Collected 2 Copies',
    ]);
    await feature.next();
    feature.copied(2);
    await feature.next();
    assert.deepEqual(pastes(), ['paste three', 'paste one']);
    assert.equal(feature.active(), null);
  });

  test('Esc ends it, and so does Stop Paste in Order', async () => {
    const { feature, esc, titles, pastes } = make();
    feature.pick(1);
    feature.pick(2);
    await feature.pasteInOrder();
    esc();
    assert.equal(feature.active(), null);
    assert.equal(titles().at(-1), 'Paste in Order Stopped');
    await assert.rejects(feature.next(), /Nothing is waiting/);
    assert.deepEqual(pastes(), []);
    await feature.collect();
    feature.stop();
    assert.equal(feature.active(), null);
  });

  test('ten minutes unused ends it, and each use starts the ten minutes again', async () => {
    const { feature, state, timers, titles } = make();
    feature.pick(1);
    feature.pick(2);
    await feature.pasteInOrder();
    assert.equal(timers.at(-1)?.ms, IN_ORDER_MS);
    state.time = 60_000;
    await feature.next();
    assert.ok(timers[0].off);
    assert.equal(timers.at(-1)?.ms, IN_ORDER_MS);
    state.time += IN_ORDER_MS;
    timers.at(-1)?.run();
    assert.equal(feature.active(), null);
    assert.equal(titles().at(-1), 'Paste in Order Ended');
  });

  test('a press after the time is up pastes nothing', async () => {
    const { feature, state, pastes } = make();
    feature.pick(1);
    await feature.pasteInOrder();
    state.time = IN_ORDER_MS;
    await feature.next();
    assert.deepEqual(pastes(), []);
    assert.equal(feature.active(), null);
  });

  test('without Accessibility, each is copied for ⌘V instead', async () => {
    const { feature, state, did } = make();
    state.ready = false;
    feature.pick(1);
    await feature.pasteInOrder();
    await feature.next();
    assert.ok(did.includes('write one'));
    assert.ok(!did.some((one) => one.startsWith('paste ')));
    assert.ok(did.some((one) => one.startsWith('tell Copied: Press ⌘V')));
  });

  test('a paste that couldn’t be made leaves it copied', async () => {
    const { feature, state, did } = make();
    state.pastes = false;
    feature.pick(1);
    await feature.pasteInOrder();
    await feature.next();
    assert.ok(did.includes('write one'));
  });

  test('turning clipboard history off ends it, with nothing left', async () => {
    const { feature, state, did, monitor } = make();
    feature.pick(1);
    feature.pick(2);
    await feature.pasteInOrder();
    feature.pick(3);
    feature.turnedOff();
    assert.equal(feature.active(), null);
    assert.deepEqual(feature.picked(), []);
    assert.ok(did.includes(`hide overlay ${IN_ORDER_OVERLAY_ID}`));
    assert.ok(!monitor.features.has(IN_ORDER_OWNER));
    // And one left running as it went off is stopped at the next press.
    feature.pick(1);
    await feature.pasteInOrder();
    state.enabled = false;
    await assert.rejects(feature.next(), /Clipboard history is off/);
    assert.equal(feature.active(), null);
  });

  test('refused while clipboard history is off, or nothing is picked', async () => {
    const { feature, state } = make();
    await assert.rejects(feature.pasteInOrder(), /Add to Paste in Order/);
    state.open = false;
    feature.pick(1);
    await assert.rejects(feature.pasteInOrder(), /Clipboard history is off/);
    await assert.rejects(feature.collect(), /Clipboard history is off/);
    await assert.rejects(feature.together('line'), /Clipboard history is off/);
  });

  test('Esc that can’t be heard leaves the rest working', async () => {
    const { feature, pastes } = make({
      monitor: {
        set: () => ({ ok: false, error: 'taken' }),
        remove: () => {},
      },
    });
    feature.pick(1);
    await feature.pasteInOrder();
    await feature.next();
    assert.deepEqual(pastes(), ['paste one']);
  });

  test('Paste All Together joins the texts picked, and isn’t a new copy', async () => {
    const { feature, did, pastes } = make();
    feature.pick(3);
    feature.pick(1);
    await feature.together('comma');
    assert.deepEqual(pastes(), ['paste three, one']);
    assert.ok(did.includes('own text mac three, one'));
    assert.deepEqual(feature.picked(), []);
    feature.pick(1);
    feature.pick(4);
    await assert.rejects(feature.together('line'), /Only text/);
    await assert.rejects(feature.together('tab'), /isn’t a way/);
  });
});

describe('Paste in Order in Clipboard History', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'launcher-inorder-'));
  after(() => rmSync(root, { recursive: true, force: true }));
  const sealer: KeySealer = {
    encrypt: async (text) => Buffer.from(text).reverse(),
    decrypt: async (data) => Buffer.from(data).reverse().toString(),
  };

  test('copies are picked by ⌘K, numbered, and pasted together or in order', async () => {
    const history = new ClipHistory({
      database: new LauncherDatabase({ dir: root, sealer }),
    });
    await history.open();
    const add = (text: string) =>
      history.addText(text, 'text', history.mac('text', text) ?? '') ?? 0;
    const a = add('alpha');
    const b = add('beta');
    const { feature, did } = make({ history });
    const view = new ClipboardView({
      history,
      views: new Views(() => {}),
      enabled: () => true,
      locale: () => 'en-GB',
      inOrder: feature,
      use: {
        writeText: async () => {},
        writeImage: async () => {},
        ownCopy: () => {},
        canPaste: () => true,
        pasteReady: () => true,
        paste: async () => true,
        tell: () => {},
        hidePanel: async () => {},
        openLink: async () => {},
        canDownload: () => false,
        downloadVideo: async () => ({ kind: 'done', hide: true }),
        imageTools: () => [],
        openImageIn: async () => ({ kind: 'done', hide: true }),
      },
    });
    view.open();
    const known = { has: (id: string) => view.has(id) };
    const run = (itemId: string, action: string, choice?: string) => {
      const checked = checkRunRequest(
        { itemId, action, query: '', choice },
        new Set(),
        known,
      );
      assert.ok(checked && checked.kind === 'clip', action);
      return view.run(checked);
    };
    const actionsOf = (id: number) =>
      view.actions({ kind: 'clip', itemId: `clip:${id}`, id });
    // Nothing to paste in order until something is picked.
    assert.ok(!actionsOf(a).some(({ id }) => id === 'paste-in-order'));
    await run(`clip:${b}`, 'pick-clip');
    await run(`clip:${a}`, 'pick-clip');
    const titles = actionsOf(b).map(({ title }) => title);
    assert.ok(titles.includes('Remove from Paste in Order'));
    assert.ok(titles.includes('Paste in Order'));
    assert.ok(titles.includes('Paste All Together, with Commas'));
    const together = actionsOf(b).filter(({ id }) => id === 'paste-together');
    assert.deepEqual(
      together.map(({ choice }) => choice),
      ['line', 'comma', 'space'],
    );
    await run(`clip:${a}`, 'paste-together', 'line');
    assert.ok(did.includes('paste beta\nalpha'));
    // Picks go as the panel hides.
    await run(`clip:${a}`, 'pick-clip');
    view.clear();
    assert.deepEqual(feature.picked(), []);
    history.close();
  });
});
