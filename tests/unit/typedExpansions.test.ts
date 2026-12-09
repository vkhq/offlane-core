// SPDX-License-Identifier: GPL-3.0-or-later
// Typed Expansions: the triggers the input monitor is given, how a match
// becomes an expansion, the order a screen carries one out in (the clipboard
// always put back), and the tweak that turns it on. The tap, the screen and
// the snippets are fakes: no key is pressed, nothing is pasted, and no
// permission is asked for.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  checkInputRules,
  emptyInputRules,
  type InputMatch,
  type InputRules,
} from '../../shared/input/rules';
import type { Effect, ExpansionContent } from '../../shared/launcher/effects';
import {
  carryOutExpansion,
  canTrigger,
  delimitersOf,
  eraseCount,
  type ExpansionHands,
  type ExpansionSettings,
  expansionEffect,
  expansionTriggers,
  expandsIn,
  keyFor,
  type KeywordEntry,
  lettersFor,
  MAX_OFF_IN,
  readExpansionSettings,
  readTriggerId,
  TERMINAL_APPS,
  typedForm,
} from '../../shared/launcher/expansions';
import { escapeMarks, renderMarks } from '../../shared/launcher/richText';
import { fill } from '../../shared/launcher/template';
import { TYPED_EXPANSIONS } from '../../shared/tweaks/catalog';
import { optionsOf } from '../../shared/tweaks/decide';
import { InputMonitor, type InputTap } from '../../src/input/monitor';
import {
  type ExpansionsDeps,
  TypedExpansions,
} from '../../src/launcher/features/expansions';
import { Tweaks } from '../../src/tweaks';
import {
  EXPANSIONS_OWNER,
  typedExpansionsTweak,
} from '../../src/tweaks/typedExpansions';

const SIG = 'a'.repeat(32);
const ADDR = 'b'.repeat(32);

const settings = (
  change: Partial<ExpansionSettings> = {},
): ExpansionSettings => ({
  when: 'delimiter',
  letters: 'adapt',
  offIn: [],
  inTerminals: false,
  ...change,
});

describe('settings', () => {
  test('start as the tweak’s defaults, and anything unknown falls back', () => {
    assert.deepEqual(
      readExpansionSettings(optionsOf(TYPED_EXPANSIONS, undefined)),
      settings(),
    );
    assert.deepEqual(
      readExpansionSettings({ when: 'later', letters: 'shout' }),
      settings(),
    );
  });

  test('apps it is off in are bundle ids, each once, up to the limit', () => {
    const read = readExpansionSettings({
      offIn: 'com.apple.Notes, com.apple.Notes ,not an id, ,com.example.mail',
    });
    assert.deepEqual(read.offIn, ['com.apple.Notes', 'com.example.mail']);
    const many = Array.from({ length: 100 }, (_, i) => `com.example.a${i}`);
    assert.equal(
      readExpansionSettings({ offIn: many.join(',') }).offIn.length,
      MAX_OFF_IN,
    );
  });

  test('delimiters for each choice', () => {
    assert.equal(delimitersOf('delimiter'), ' \t\r');
    assert.equal(delimitersOf('space'), ' ');
    assert.equal(delimitersOf('now'), null);
  });
});

describe('triggers', () => {
  const entries: KeywordEntry[] = [
    { id: SIG, keyword: 'sig' },
    { id: ADDR, keyword: 'Addr' },
  ];

  test('each keyword as saved, small, with a capital and in capitals, once each', () => {
    const { triggers } = expansionTriggers(entries, settings());
    assert.deepEqual(
      triggers.map(({ id, text }) => [id, text]),
      [
        [`${SIG}.k`, 'sig'],
        [`${ADDR}.k`, 'Addr'],
        [`${SIG}.c`, 'Sig'],
        [`${SIG}.u`, 'SIG'],
        [`${ADDR}.l`, 'addr'],
        [`${ADDR}.u`, 'ADDR'],
      ],
    );
  });

  test('typed exactly, only as saved', () => {
    const { triggers } = expansionTriggers(
      entries,
      settings({ letters: 'exact' }),
    );
    assert.deepEqual(
      triggers.map(({ text }) => text),
      ['sig', 'Addr'],
    );
  });

  test('off in the apps chosen, and in terminals unless turned on there', () => {
    const off = expansionTriggers(
      entries,
      settings({ offIn: ['com.apple.Notes'] }),
    ).triggers[0].apps;
    assert.deepEqual(off, { except: ['com.apple.Notes', ...TERMINAL_APPS] });
    const anywhere = expansionTriggers(entries, settings({ inTerminals: true }))
      .triggers[0];
    assert.equal(anywhere.apps, undefined);
    assert.equal(expandsIn('com.apple.Terminal', settings()), false);
    assert.equal(
      expandsIn('com.apple.Terminal', settings({ inTerminals: true })),
      true,
    );
    assert.equal(
      expandsIn('com.apple.Notes', settings({ offIn: ['com.apple.Notes'] })),
      false,
    );
    assert.equal(expandsIn('com.apple.mail', settings()), true);
  });

  test('a keyword too long to watch for is left out and counted', () => {
    assert.equal(canTrigger('x'.repeat(33)), false);
    const { triggers, leftOut } = expansionTriggers(
      [{ id: SIG, keyword: 'x'.repeat(33) }, ...entries],
      settings({ letters: 'exact' }),
    );
    assert.equal(triggers.length, 2);
    assert.equal(leftOut, 1);
  });

  test('past the monitor’s limit, other forms go before any keyword', () => {
    const many = Array.from({ length: 4096 }, (_, i) => ({
      id: i.toString(16).padStart(32, '0'),
      keyword: `k${i}`,
    }));
    const { triggers, leftOut } = expansionTriggers(many, settings());
    assert.equal(triggers.length, 4096);
    assert.ok(triggers.every(({ id }) => id.endsWith('.k')));
    assert.equal(leftOut, 0);
  });

  test('what is given the monitor passes its check', () => {
    const { triggers, delimiter } = expansionTriggers(
      entries,
      settings({ offIn: ['com.apple.Notes'] }),
    );
    const rules: InputRules = {
      ...emptyInputRules(),
      expansions: {
        triggers: triggers.map((t) => ({ ...t, id: `expansions/${t.id}` })),
        delimiter,
      },
    };
    assert.equal(checkInputRules(rules).ok, true);
  });

  test('a match’s id is read back, and anything else is no trigger', () => {
    assert.deepEqual(readTriggerId(`${SIG}.c`), {
      snippet: SIG,
      variant: 'c',
    });
    for (const bad of [SIG, `${SIG}.x`, `${SIG}.k.k`, 'abc.k', '']) {
      assert.equal(readTriggerId(bad), null, bad);
    }
  });

  test('the expansion’s capitals follow the keyword’s only when asked', () => {
    assert.equal(lettersFor('u', 'adapt'), 'upper');
    assert.equal(lettersFor('c', 'adapt'), 'capital');
    assert.equal(lettersFor('l', 'adapt'), 'as-is');
    assert.equal(lettersFor('k', 'adapt'), 'as-is');
    assert.equal(lettersFor('u', 'any'), 'as-is');
    assert.equal(typedForm('Addr', 'u'), 'ADDR');
    assert.equal(typedForm('Addr', 'l'), 'addr');
    assert.equal(typedForm('sig', 'c'), 'Sig');
  });
});

describe('taking back what was typed', () => {
  test('one ⌫ for each character as it is seen, and one for the delimiter', () => {
    assert.equal(eraseCount('sig'), 3);
    assert.equal(eraseCount('sig', ' '), 4);
    // An accented letter is one, composed or not.
    assert.equal(eraseCount('café'), 4);
    assert.equal(eraseCount('café'), 4);
    // An emoji with its skin tone, and a flag, are one each.
    assert.equal(eraseCount('ok👍🏽'), 3);
    assert.equal(eraseCount('🇬🇧x', '\t'), 3);
  });

  test('a delimiter is typed again by its key', () => {
    assert.equal(keyFor(' '), 'space');
    assert.equal(keyFor('\t'), 'tab');
    assert.equal(keyFor('\r'), 'return');
    assert.equal(keyFor(undefined), null);
    assert.equal(keyFor('.'), null);
  });
});

describe('what an expansion comes to', () => {
  test('plain text, its capitals following the keyword', () => {
    const plain = { text: 'best wishes, straße', format: 'plain' as const };
    assert.deepEqual(expansionEffect(plain, 'sig', 'as-is'), {
      kind: 'expand',
      erase: 3,
      content: { text: 'best wishes, straße' },
    });
    assert.equal(
      expansionEffect(plain, 'Sig', 'capital')?.content.text,
      'Best wishes, straße',
    );
    assert.equal(
      expansionEffect(plain, 'SIG', 'upper')?.content.text,
      'BEST WISHES, STRASSE',
    );
  });

  test('the delimiter is taken back and typed again; the cursor goes past it', () => {
    const filled = {
      text: 'Dear ,',
      format: 'plain' as const,
      cursorOffset: 5,
    };
    assert.deepEqual(expansionEffect(filled, 'dear', 'as-is', '\t'), {
      kind: 'expand',
      erase: 5,
      content: { text: 'Dear ,' },
      retype: 'tab',
      cursorBack: 2,
    });
    // A capital that grows still leaves the cursor where it was.
    const grown = expansionEffect(
      { text: 'ßx', format: 'plain', cursorOffset: 1 },
      'S',
      'upper',
    );
    assert.deepEqual([grown?.content.text, grown?.cursorBack], ['SSX', 1]);
  });

  test('a delimiter it can’t type again is no expansion', () => {
    const plain = { text: 'x', format: 'plain' as const };
    assert.equal(expansionEffect(plain, 'sig', 'as-is', '.'), null);
    assert.equal(expansionEffect(plain, 'sig', 'as-is', 'a'), null);
  });

  test('a formatted one carries HTML and RTF, and plain text for the rest', () => {
    const effect = expansionEffect(
      {
        text: '**Kind** regards, [me](https://example.com)',
        format: 'markdown',
      },
      'sig',
      'as-is',
    );
    assert.equal(effect?.content.text, 'Kind regards, me');
    assert.equal(
      effect?.content.html,
      '<meta charset="utf-8"><p><strong>Kind</strong> regards, <a href="https://example.com">me</a></p>',
    );
    assert.match(effect?.content.rtf ?? '', /^\{\\rtf1.*\{\\b Kind\} regards/);
    assert.match(
      effect?.content.rtf ?? '',
      /HYPERLINK "https:\/\/example\.com"/,
    );
  });
});

describe('formatted text', () => {
  test('bold, italic, code, links and lists', () => {
    const out = renderMarks(
      'Hi *there* and _you_, `x_y` snake_case\n\n- one\n- **two**',
    );
    assert.equal(out.text, 'Hi there and you, x_y snake_case\n\n• one\n• two');
    assert.equal(
      out.html,
      '<meta charset="utf-8"><p>Hi <em>there</em> and <em>you</em>, <code>x_y</code> snake_case</p><ul><li>one</li><li><strong>two</strong></li></ul>',
    );
  });

  test('a link that isn’t to the web or mail stays text, and markup is escaped', () => {
    const out = renderMarks('[x](javascript:alert(1)) <b>&</b>');
    assert.equal(out.text, '[x](javascript:alert(1)) <b>&</b>');
    assert.ok(!out.html.includes('href'));
    assert.ok(out.html.includes('&lt;b&gt;&amp;&lt;/b&gt;'));
  });

  test('RTF escapes its own marks, and anything past ASCII', () => {
    const { rtf } = renderMarks('{a}\\ é 😀');
    assert.ok(rtf.includes('\\{a\\}\\\\ \\u233? \\u-10179?\\u-8704?'), rtf);
  });

  test('what was filled in is never read as formatting', () => {
    const filled = fill(
      'Copied: {clipboard}',
      {
        now: 0,
        timeZone: 'UTC',
        uuid: () => '',
        clipboard: '**not bold** [x](https://e.com)',
      },
      { encode: 'marks' },
    );
    const out = renderMarks(filled.text);
    assert.equal(out.text, 'Copied: **not bold** [x](https://e.com)');
    assert.ok(!out.html.includes('<strong>'));
    assert.ok(!out.html.includes('href'));
    assert.equal(escapeMarks('a*b'), 'a\\*b');
  });

  test('the cursor’s place is found in the plain text', () => {
    const source = '**Dear** ,';
    const out = renderMarks(source, 'as-is', source.indexOf(','));
    assert.equal(out.text, 'Dear ,');
    assert.equal(out.cursorOffset, 5);
    assert.equal(renderMarks('xy').text, 'xy');
  });

  test('capitals change the text, never a link’s target', () => {
    const out = renderMarks('see [here](https://example.com/Path)', 'upper');
    assert.equal(out.text, 'SEE HERE');
    assert.ok(out.html.includes('href="https://example.com/Path"'));
    assert.equal(renderMarks('**hi** you', 'capital').text, 'Hi you');
  });
});

/** A screen's hands, recording what they do in order. */
function hands(change: Partial<ExpansionHands<string>> = {}) {
  const done: string[] = [];
  const logs: string[] = [];
  let clipboard = 'what was copied';
  const value: ExpansionHands<string> = {
    ready: () => true,
    press: (key) => {
      done.push(key);
      return true;
    },
    save: async () => {
      done.push('save');
      return clipboard;
    },
    write: async (content: ExpansionContent) => {
      done.push(`write ${content.text}`);
      clipboard = content.text;
    },
    restore: async (saved) => {
      done.push('restore');
      clipboard = saved;
    },
    wait: async () => void done.push('wait'),
    log: (m) => logs.push(m),
    ...change,
  };
  return { value, done, logs, clipboard: () => clipboard };
}

const effect: Extract<Effect, { kind: 'expand' }> = {
  kind: 'expand',
  erase: 2,
  content: { text: 'Hello' },
  retype: 'space',
  cursorBack: 1,
};

describe('carrying an expansion out', () => {
  test('in order: take back, paste, put the clipboard back, then retype', async () => {
    const h = hands();
    assert.equal(await carryOutExpansion(effect, h.value), true);
    assert.deepEqual(h.done, [
      'save',
      'delete',
      'delete',
      'write Hello',
      'cmd+v',
      'wait',
      'restore',
      'space',
      'left',
    ]);
    assert.equal(h.clipboard(), 'what was copied');
  });

  test('the clipboard is put back even when pasting fails', async () => {
    const refused = hands({
      press: (key) => key !== 'cmd+v',
    });
    assert.equal(await carryOutExpansion(effect, refused.value), false);
    assert.equal(refused.clipboard(), 'what was copied');
    const thrown = hands({
      write: async () => {
        throw new Error('no clipboard');
      },
    });
    assert.equal(await carryOutExpansion(effect, thrown.value), false);
    assert.equal(thrown.done.at(-1), 'restore');
    assert.equal(thrown.clipboard(), 'what was copied');
  });

  test('a clipboard that can’t be put back is logged, and nothing more pressed', async () => {
    const h = hands({
      press: (key) => key !== 'cmd+v',
      restore: async () => {
        throw new Error('gone');
      },
    });
    assert.equal(await carryOutExpansion(effect, h.value), false);
    assert.equal(h.logs.length, 1);
  });

  test('nothing is pressed when keys can’t be, as in a password field', async () => {
    const h = hands({ ready: () => false });
    assert.equal(await carryOutExpansion(effect, h.value), false);
    assert.deepEqual(h.done, []);
  });

  test('what was typed not taken back: nothing is pasted, and the clipboard untouched', async () => {
    const h = hands({ press: (key) => key !== 'delete' });
    assert.equal(await carryOutExpansion(effect, h.value), false);
    assert.deepEqual(h.done, ['save']);
  });
});

// ---- The launcher's part

function launcherSetUp(change: Partial<ExpansionsDeps> = {}) {
  const told: string[] = [];
  const effects: Extract<Effect, { kind: 'expand' }>[] = [];
  const watchers = new Set<() => void>();
  const state = {
    entries: [
      { id: SIG, keyword: 'sig' },
      { id: ADDR, keyword: 'addr' },
    ] as KeywordEntry[],
    secure: false,
    ready: true,
    pastes: true,
    refused: null as string | null,
    used: [] as string[],
  };
  const expansions = new TypedExpansions({
    snippets: {
      keywordEntries: () => state.entries,
      onKeywords: (fn) => {
        watchers.add(fn);
        return () => watchers.delete(fn);
      },
      expansion: async (id) => {
        if (state.refused) return { refused: state.refused };
        state.used.push(id);
        return {
          filled: {
            text: id === SIG ? 'best wishes' : 'Home',
            format: 'plain',
          },
        };
      },
    },
    pasteReady: () => state.ready,
    secureInput: () => state.secure,
    carryOut: async (e) => {
      effects.push(e);
      return state.pastes;
    },
    tell: (title, body) => void told.push(`${title}: ${body}`),
    log: () => {},
    ...change,
  });
  const keywordsChanged = () => {
    for (const fn of watchers) fn();
  };
  return { expansions, told, effects, state, watchers, keywordsChanged };
}

const matched = (id: string, change: Partial<InputMatch> = {}): InputMatch => ({
  kind: 'expand',
  id,
  app: 'com.apple.mail',
  at: 1,
  ...change,
});

describe('expanding a match', () => {
  test('a keyword typed is replaced by its snippet, its capitals followed', async () => {
    const { expansions, effects, state } = launcherSetUp();
    assert.equal(
      await expansions.expand(matched(`${SIG}.c`, { ended: ' ' }), settings()),
      'expanded',
    );
    assert.deepEqual(effects, [
      {
        kind: 'expand',
        erase: 4,
        content: { text: 'Best wishes' },
        retype: 'space',
      },
    ]);
    assert.deepEqual(state.used, [SIG]);
  });

  test('nothing in an app it is off in, or a terminal', async () => {
    const { expansions, effects, state } = launcherSetUp();
    assert.equal(
      await expansions.expand(
        matched(`${SIG}.k`, { app: 'com.apple.Notes' }),
        settings({ offIn: ['com.apple.Notes'] }),
      ),
      'off-here',
    );
    assert.equal(
      await expansions.expand(
        matched(`${SIG}.k`, { app: 'com.apple.Terminal' }),
        settings(),
      ),
      'off-here',
    );
    assert.deepEqual(effects, []);
    assert.deepEqual(state.used, []);
  });

  test('nothing while a password field has the keyboard, or keys can’t be pressed', async () => {
    const { expansions, effects, state } = launcherSetUp();
    state.secure = true;
    assert.equal(
      await expansions.expand(matched(`${SIG}.k`), settings()),
      'not-now',
    );
    state.secure = false;
    state.ready = false;
    assert.equal(
      await expansions.expand(matched(`${SIG}.k`), settings()),
      'not-now',
    );
    assert.deepEqual(effects, []);
    assert.deepEqual(state.used, []);
  });

  test('a snippet that can’t be filled in here says why, and nothing is typed', async () => {
    const { expansions, effects, state, told } = launcherSetUp();
    state.refused = 'It uses the selected text';
    assert.equal(
      await expansions.expand(matched(`${SIG}.k`), settings()),
      'refused',
    );
    assert.deepEqual(effects, []);
    assert.deepEqual(told, ['Typed Expansions: It uses the selected text']);
  });

  test('one the screen couldn’t paste is said', async () => {
    const { expansions, state, told } = launcherSetUp();
    state.pastes = false;
    assert.equal(
      await expansions.expand(matched(`${SIG}.k`), settings()),
      'failed',
    );
    assert.equal(told.length, 1);
  });

  test('a trigger for a snippet gone, or a form no longer watched for, is nothing', async () => {
    const { expansions, effects, state } = launcherSetUp();
    state.entries = [];
    assert.equal(
      await expansions.expand(matched(`${SIG}.k`), settings()),
      'unknown',
    );
    state.entries = [{ id: SIG, keyword: 'sig' }];
    assert.equal(
      await expansions.expand(
        matched(`${SIG}.u`),
        settings({ letters: 'exact' }),
      ),
      'unknown',
    );
    assert.equal(
      await expansions.expand(matched('not-a-trigger'), settings()),
      'unknown',
    );
    assert.equal(
      await expansions.expand(
        matched(`${SIG}.k`, { kind: 'down' }),
        settings(),
      ),
      'unknown',
    );
    assert.deepEqual(effects, []);
  });

  test('one at a time, in the order typed; none once turned off', async () => {
    let release: () => void = () => {};
    const order: string[] = [];
    const { expansions } = launcherSetUp({
      carryOut: async (e) => {
        order.push(`start ${e.content.text}`);
        if (e.content.text === 'best wishes') {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        order.push(`end ${e.content.text}`);
        return true;
      },
    });
    const first = expansions.expand(matched(`${SIG}.k`), settings());
    const second = expansions.expand(matched(`${ADDR}.k`), settings());
    await new Promise((resolve) => setImmediate(resolve));
    release();
    assert.deepEqual(await Promise.all([first, second]), [
      'expanded',
      'expanded',
    ]);
    assert.deepEqual(order, [
      'start best wishes',
      'end best wishes',
      'start Home',
      'end Home',
    ]);
    const later = expansions.expand(matched(`${SIG}.k`), settings());
    expansions.cancel();
    assert.equal(await later, 'stopped');
  });
});

// ---- The tweak, with the real input monitor and Tweaks

class FakeTap implements InputTap {
  access = { listen: true, post: true };
  rules: InputRules | null = null;
  report: ((report: unknown) => void) | null = null;
  inputAccess() {
    return { ...this.access };
  }
  askInputAccess() {
    return false;
  }
  startInputTap(rules: string, report: (report: unknown) => void) {
    this.rules = JSON.parse(rules) as InputRules;
    this.report = report;
    return true;
  }
  setInputRules(rules: string) {
    if (!this.report) return false;
    this.rules = JSON.parse(rules) as InputRules;
    return true;
  }
  stopInputTap() {
    this.rules = null;
    this.report = null;
  }
}

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'expansions-')));
after(() => rmSync(root, { recursive: true, force: true }));
let files = 0;

function tweakSetUp(granted = true) {
  const tap = new FakeTap();
  const input = new InputMonitor({ tap: () => tap, log: () => {} });
  const launcher = launcherSetUp();
  const asked: string[] = [];
  const tweaks = new Tweaks({
    file: path.join(root, `tweaks-${(files += 1)}.json`),
    need: () => (granted ? 'granted' : 'missing'),
    ask: (need) => void asked.push(need),
    macos: () => '15.0',
    input,
    log: () => {},
  });
  tweaks.add(typedExpansionsTweak(launcher.expansions, () => {}));
  return { tap, input, tweaks, asked, ...launcher };
}

/** Lets matches reported reach the launcher, and its work settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('the tweak', () => {
  test('off, nothing is watched for and nothing asked', async () => {
    const { tap, tweaks, asked } = tweakSetUp();
    await tweaks.start();
    assert.equal(tap.rules, null);
    assert.deepEqual(asked, []);
  });

  test('turned on, the keywords are watched for and a match is expanded', async () => {
    const { tap, tweaks, effects } = tweakSetUp();
    await tweaks.start();
    await tweaks.set({
      id: 'typed-expansions',
      on: true,
      options: { offIn: 'com.apple.Notes' },
    });
    const triggers = tap.rules?.expansions.triggers ?? [];
    assert.equal(tap.rules?.expansions.delimiter, ' \t\r');
    assert.ok(triggers.some(({ text }) => text === 'sig'));
    assert.ok(
      triggers.every(
        ({ id, apps }) =>
          id.startsWith(`${EXPANSIONS_OWNER}/`) &&
          apps !== undefined &&
          'except' in apps &&
          apps.except.includes('com.apple.Notes') &&
          apps.except.includes('com.apple.Terminal'),
      ),
    );
    tap.report?.({
      kind: 'expand',
      id: `${EXPANSIONS_OWNER}/${SIG}.k`,
      app: 'com.apple.mail',
      at: 1,
      ended: '\r',
    });
    await settle();
    assert.deepEqual(
      effects.map((e) => [e.erase, e.retype]),
      [[4, 'return']],
    );
  });

  test('a keyword changed is watched for at once', async () => {
    const { tap, tweaks, state, keywordsChanged } = tweakSetUp();
    await tweaks.start();
    await tweaks.set({ id: 'typed-expansions', on: true });
    state.entries = [{ id: SIG, keyword: 'regards' }];
    keywordsChanged();
    assert.deepEqual(
      tap.rules?.expansions.triggers.map(({ text }) => text),
      ['regards', 'Regards', 'REGARDS'],
    );
    // None left: the tap stops, as nothing is watched for.
    state.entries = [];
    keywordsChanged();
    assert.equal(tap.rules, null);
  });

  test('turned off, nothing is left watching, and a late match does nothing', async () => {
    const { tap, tweaks, watchers, effects } = tweakSetUp();
    await tweaks.start();
    await tweaks.set({ id: 'typed-expansions', on: true });
    const report = tap.report;
    await tweaks.set({ id: 'typed-expansions', on: false });
    assert.equal(tap.rules, null);
    assert.equal(watchers.size, 0);
    report?.({
      kind: 'expand',
      id: `${EXPANSIONS_OWNER}/${SIG}.k`,
      app: 'com.apple.mail',
      at: 1,
    });
    await settle();
    assert.deepEqual(effects, []);
  });

  test('missing Input Monitoring or Accessibility, it doesn’t start, and asks as it is turned on', async () => {
    const { tap, tweaks, asked } = tweakSetUp(false);
    await tweaks.start();
    const row = await tweaks.set({ id: 'typed-expansions', on: true });
    assert.deepEqual([row.on, row.running], [true, false]);
    assert.deepEqual(row.missing, ['input-monitoring', 'accessibility']);
    assert.deepEqual(asked, ['input-monitoring', 'accessibility']);
    assert.equal(tap.rules, null);
  });

  test('a setting changed takes effect at once', async () => {
    const { tap, tweaks } = tweakSetUp();
    await tweaks.start();
    await tweaks.set({ id: 'typed-expansions', on: true });
    await tweaks.set({
      id: 'typed-expansions',
      on: true,
      options: { when: 'now', inTerminals: true },
    });
    assert.equal(tap.rules?.expansions.delimiter, null);
    assert.equal(tap.rules?.expansions.triggers[0].apps, undefined);
  });
});
