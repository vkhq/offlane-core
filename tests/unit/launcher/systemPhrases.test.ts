// SPDX-License-Identifier: GPL-3.0-or-later
// Phrases that name one of the Mac's commands, read against the real cards:
// what each phrase is read as, what must never be read as one, that no two
// cards claim the same words, and that the rows offered for a phrase run
// only for what is typed, in the show they were handed out in.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  checkItemId,
  checkRunRequest,
} from '../../../shared/launcher/commands';
import { DEEP_LINK_KINDS } from '../../../shared/launcher/deepLink';
import {
  blanksOf,
  cardsNamedBy,
  MAX_PASTED,
  type PhraseBlanks,
  phraseItemId,
  phraseRowOf,
  readable,
  readPhrase,
  warmPhraseCard,
} from '../../../shared/launcher/systemPhrases';
import { readTimer } from '../../../shared/launcher/timers';
import { CARDS } from '../../../src/launcher/system/cards';
import { commandOf } from '../../../src/launcher/system/card';
import {
  type PhraseFeature,
  PhraseRows,
} from '../../../src/launcher/system/phrases';
import { NO_CONTEXT, orderedAnswer } from '../../../src/launcher/ordered';
import { deepLinkItem } from '../../../src/launcher/actions';

const MIN = 60_000;
const HOUR = 60 * MIN;

const read = (text: string) => readPhrase(CARDS, text, 'en-GB');

/** Each phrase, the card it names, and what its blanks are read as. */
const NAMED: [string, string, PhraseBlanks?][] = [
  // Don't Sleep, every spelling of "don't".
  ["don't sleep", 'dont-sleep'],
  ['don’t sleep', 'dont-sleep'],
  ['dont sleep', 'dont-sleep'],
  ["Don't Sleep", 'dont-sleep'],
  ['  dont   sleep  ', 'dont-sleep'],
  ["don't sleep 2h", 'dont-sleep', { time: 2 * HOUR }],
  ['dont sleep 45 min', 'dont-sleep', { time: 45 * MIN }],
  ['don’t sleep for 45 min', 'dont-sleep', { time: 45 * MIN }],
  ["don't sleep for 1h 30m", 'dont-sleep', { time: 90 * MIN }],
  ["don't sleep 90", 'dont-sleep', { time: 90 * MIN }],
  ["don't sleep until 6pm", 'dont-sleep', { clock: 18 * 60 }],
  ["don't sleep until 18:30", 'dont-sleep', { clock: 18 * 60 + 30 }],
  ['dont sleep until noon', 'dont-sleep', { clock: 12 * 60 }],
  ["don't sleep forever", 'dont-sleep'],
  ["don't sleep for eternity", 'dont-sleep'],
  ["don't let my mac sleep", 'dont-sleep'],
  ['no sleep', 'dont-sleep'],
  ['no sleep 3h', 'dont-sleep', { time: 3 * HOUR }],
  ['stay awake 2 hours', 'dont-sleep', { time: 2 * HOUR }],
  ['stay awake until 5:30pm', 'dont-sleep', { clock: 17 * 60 + 30 }],
  ['keep awake 20m', 'dont-sleep', { time: 20 * MIN }],
  ['keep awake for 1 hour', 'dont-sleep', { time: HOUR }],
  ['keep my mac awake', 'dont-sleep'],
  ['awake', 'dont-sleep'],
  ['awake 2h', 'dont-sleep', { time: 2 * HOUR }],
  ['awake 3h', 'dont-sleep', { time: 3 * HOUR }],
  ['awake for 10 min', 'dont-sleep', { time: 10 * MIN }],
  ['awake until 11pm', 'dont-sleep', { clock: 23 * 60 }],
  ['caffeinate', 'dont-sleep'],
  ['caffeinate 90m', 'dont-sleep', { time: 90 * MIN }],
  ['caffeinate -di', 'dont-sleep'],
  ['caffeinate -t 5400', 'dont-sleep', { seconds: 5400 }],
  ['caffeinate -di -t 600', 'dont-sleep', { seconds: 600 }],
  ['caffeinate -dit 60', 'dont-sleep', { seconds: 60 }],
  ['caffeine', 'dont-sleep'],
  ['caffeine 1h', 'dont-sleep', { time: HOUR }],
  // What's keeping it awake.
  ["why won't my mac sleep", 'awake-why'],
  ['why wont my mac sleep', 'awake-why'],
  ['who is keeping my mac awake', 'awake-why'],
  ['who’s keeping my mac awake', 'awake-why'],
  ["what's keeping my mac awake", 'awake-why'],
  ['pmset -g assertions', 'awake-why'],
  // Top, and its other names.
  ['top', 'top'],
  ['TOP', 'top'],
  ['ltop', 'top'],
  ['htop', 'top'],
  ['btop', 'top'],
  ['top -o cpu', 'top'],
  ['cpu', 'top'],
  ['memory', 'top'],
  ["what's slowing my mac", 'top'],
  ['whats slowing my mac', 'top'],
  ['why is my mac slow', 'slow'],
  ['what is slowing my mac', 'top'],
  // Ports.
  ['ports', 'ports'],
  ['running ports', 'ports'],
  ['open ports', 'ports'],
  ['listening ports', 'ports'],
  ['localhost', 'ports'],
  ['lsof -i', 'ports'],
  ['netstat', 'ports'],
  // One port.
  ['port 3000', 'port', { port: 3000 }],
  ['Port 8080', 'port', { port: 8080 }],
  [':3000', 'port', { port: 3000 }],
  [':5173', 'port', { port: 5173 }],
  ['localhost:3000', 'port', { port: 3000 }],
  ["who's on 3000", 'port', { port: 3000 }],
  ['whos on 3000', 'port', { port: 3000 }],
  ['who is on port 5432', 'port', { port: 5432 }],
  ["what's on 8000", 'port', { port: 8000 }],
  ['who is using port 22', 'port', { port: 22 }],
  ['lsof -i :3000', 'port', { port: 3000 }],
  ['lsof -i tcp:3000', 'port', { port: 3000 }],
  ['lsof -ti :3000', 'port', { port: 3000 }],
  ['port 65535', 'port', { port: 65535 }],
  ['port 1', 'port', { port: 1 }],
  // A port to free.
  ['kill 3000', 'free-port', { port: 3000 }],
  ['kill :3000', 'free-port', { port: 3000 }],
  ['kill port 3000', 'free-port', { port: 3000 }],
  ['free port 8080', 'free-port', { port: 8080 }],
  ['npx kill-port 3000', 'free-port', { port: 3000 }],
  // Kill by name.
  ['kill node', 'kill', { name: 'node' }],
  ['kill Chrome', 'kill', { name: 'Chrome' }],
  ['kill google chrome', 'kill', { name: 'google chrome' }],
  ['kill python3', 'kill', { name: 'python3' }],
  ['kill -9 node', 'kill', { name: 'node' }],
  ['killall Dock', 'kill', { name: 'Dock' }],
  ['killall -9 node', 'kill', { name: 'node' }],
  ['pkill vite', 'kill', { name: 'vite' }],
  ['force quit zoom.us', 'kill', { name: 'zoom.us' }],
];

/** Errors pasted whole, and the port each holds. */
const PASTED: [string, number][] = [
  ['Error: listen EADDRINUSE: address already in use :::3000', 3000],
  ['Error: listen EADDRINUSE: address already in use 127.0.0.1:8080', 8080],
  [
    `node:events:497
      throw er; // Unhandled 'error' event
      ^

Error: listen EADDRINUSE: address already in use :::5173
    at Server.setupListenHandle [as _listen2] (node:net:1872:16)`,
    5173,
  ],
  ['OSError: [Errno 48] Address already in use: 0.0.0.0:8000', 8000],
  [
    'Port 4200 is already in use. Use --port to specify a different port.',
    4200,
  ],
  ['Something is already running on port 3000.', 3000],
];

/** What must never be read as a phrase. */
const NOT: string[] = [
  '',
  '   ',
  // The calculator's, the timer's and the web's.
  '2+2',
  '3000 + 1',
  '25 * 4',
  '3000',
  '5pm in tokyo',
  'timer 25m',
  '25m timer',
  'set a timer for 1h',
  'https://example.com:3000',
  'example.com',
  'localhost:3000/path',
  'http://localhost:3000',
  // Window layouts, apps and words near a phrase.
  'top half',
  'top third',
  'top-edge tray',
  'topaz',
  'stop',
  'laptop',
  'sleep',
  'sleep displays',
  // Sleep Later's needs a time it can read.
  'sleep in soon',
  'awake now please',
  'keep',
  'portrait',
  'port',
  'ports of call',
  'airport',
  'report 3000',
  'support',
  'kill',
  'killer queen',
  'skill node',
  'kill /bin/sh',
  'kill node; rm -rf /',
  'kill $(whoami)',
  'kill `id`',
  'kill ../node',
  'kill -s KILL node',
  'kill node && kill chrome',
  'caffeinate -w 123',
  'caffeinate; rm -rf ~',
  'caffeinate -t 0',
  'caffeinate -t -5',
  'caffeinate -t 99999999',
  // Out of range.
  'port 0',
  'port 65536',
  'port 99999',
  ':0',
  ':03000',
  'port 3000.5',
  "don't sleep 0",
  "don't sleep 30s",
  "don't sleep 9 days",
  "don't sleep until 25:00",
  "don't sleep until later",
  'memory card',
  'cpu temperature',
];

describe('phrases that name the Mac’s commands', () => {
  test('each is read as its card, with its blanks', () => {
    for (const [text, card, blanks] of NAMED) {
      const found = read(text);
      assert.equal(found?.card, card, text);
      assert.deepEqual(found?.blanks, blanks ?? {}, text);
      assert.equal(found?.pasted, undefined, text);
    }
  });

  test('an error pasted whole offers to free its port', () => {
    for (const [text, port] of PASTED) {
      const found = read(text);
      assert.equal(found?.card, 'free-port', text);
      assert.deepEqual(found?.blanks, { port }, text);
      assert.equal(found?.pasted, true, text);
    }
  });

  test('nothing else is read as one', () => {
    for (const text of NOT) assert.equal(read(text), null, text);
  });

  test('a hundred phrases and more are checked, in and out', () => {
    assert.ok(NAMED.length + PASTED.length + NOT.length >= 100);
  });

  test('text far too long to be a phrase isn’t looked through', () => {
    const long = `${'x'.repeat(MAX_PASTED)} EADDRINUSE :::3000`;
    assert.equal(read(long), null);
    assert.equal(read(`kill ${'a'.repeat(300)}`), null);
  });

  test('no two cards claim the same words', () => {
    const sample: Record<string, string> = {
      port: '3000',
      time: '2h',
      clock: '6pm',
      seconds: '5400',
      name: 'node',
      host: 'example.com',
      hash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      server: 'staging',
      date: '25 dec',
    };
    const ids = new Set<string>();
    for (const card of CARDS) {
      assert.ok(!ids.has(card.id), `${card.id} twice`);
      ids.add(card.id);
      for (const phrase of card.phrases) {
        assert.ok(readable(phrase), phrase);
        const text = phrase.replace(/\{(\w+)\}/g, (_, name: string) =>
          String(sample[name]),
        );
        assert.deepEqual(cardsNamedBy(CARDS, text, 'en-GB'), [card.id], text);
      }
    }
    for (const [text] of NAMED) {
      assert.equal(cardsNamedBy(CARDS, text, 'en-GB').length, 1, text);
    }
  });

  test('the timer and the calculator are left as they were', () => {
    assert.ok(readTimer('timer 25m'));
    assert.equal(read('timer 25m'), null);
  });

  test('each card names its program by its full path, and shows it by name', () => {
    for (const card of CARDS) {
      if (!card.program) continue;
      assert.match(card.program.file, /^\/(?:usr\/)?s?bin\/[a-z_]+$/, card.id);
      assert.ok(!commandOf(card)?.includes('/'), card.id);
    }
    assert.equal(commandOf(CARDS[0]), 'caffeinate -di');
    assert.deepEqual(blanksOf('port {port} for {time}'), ['port', 'time']);
  });
});

describe('a phrase row’s id', () => {
  test('names its card and its row, and nothing else', () => {
    assert.equal(
      phraseItemId('top', 'activity-board'),
      'phrase:top:activity-board',
    );
    assert.deepEqual(phraseRowOf('phrase:free-port:a1b2'), {
      card: 'free-port',
      row: 'a1b2',
    });
    for (const bad of [
      'phrase:top',
      'phrase:Top:row',
      'phrase:top:row:more',
      'phrase:top:../x',
      'phrase:top:',
      'command:system-sleep',
      42,
    ]) {
      assert.equal(phraseRowOf(bad), null, String(bad));
    }
  });

  test('is run only once handed out, and never by a link', () => {
    const id = phraseItemId('top', 'activity-board');
    assert.equal(checkItemId(id, new Set()), null);
    assert.deepEqual(checkItemId(id, new Set(), new Set([id])), {
      kind: 'phrase',
      itemId: id,
      card: 'top',
      row: 'activity-board',
    });
    assert.equal(
      checkRunRequest({ itemId: id, action: 'run', query: 'top' }, new Set()),
      null,
    );
    // Neither a hotkey nor a link may be set on one.
    for (const action of ['set-hotkey', 'copy-deep-link', 'set-alias', 'pin']) {
      assert.equal(
        checkRunRequest(
          { itemId: id, action, query: 'top' },
          new Set(),
          new Set([id]),
        ),
        null,
        action,
      );
    }
    assert.ok(!DEEP_LINK_KINDS.includes('phrase'));
    // Even one that knows every id runs no phrase row from a link.
    const everything = {
      apps: { find: () => ({}) },
      quicklinks: { get: () => ({}) },
      scripts: { titleOf: () => 'x' },
      catalog: { ids: new Set<string>() },
    } as unknown as Parameters<typeof deepLinkItem>[1];
    assert.equal(deepLinkItem(`offlane://run/${id}`, everything), null);
  });
});

/** A feature that notes what it is run for. */
function fakeFeature(ran: string[]): PhraseFeature {
  return {
    rows: (match) =>
      match.card === 'top'
        ? [
            {
              id: phraseItemId('top', 'one'),
              source: 'phrase',
              title: 'One',
              actions: ['run'],
            },
            // Another card's row, or another source, is never offered.
            {
              id: phraseItemId('ports', 'x'),
              source: 'phrase',
              title: 'Not Mine',
              actions: ['run'],
            },
            {
              id: phraseItemId('top', 'y'),
              source: 'command',
              title: 'Not a Phrase Row',
              actions: ['run'],
            },
          ]
        : [],
    run: (run, match) => {
      ran.push(`${run.itemId} ${match.phrase}`);
      return { kind: 'done', hide: false };
    },
  };
}

describe('the rows offered for a phrase', () => {
  const setup = () => {
    const ran: string[] = [];
    const rows = new PhraseRows({
      cards: CARDS,
      features: { top: fakeFeature(ran) },
      locale: () => 'en-GB',
    });
    return { rows, ran };
  };
  const one = phraseItemId('top', 'one');
  const run = (query: string, action: 'run' = 'run') => ({
    kind: 'phrase' as const,
    itemId: one,
    card: 'top',
    row: 'one',
    action,
    query,
  });

  test('a card with a feature offers its own rows', () => {
    const { rows } = setup();
    assert.deepEqual(rows.search('htop'), {
      title: 'Top',
      items: [
        {
          id: one,
          source: 'phrase',
          title: 'One',
          actions: ['run'],
        },
      ],
    });
    // A card with no feature yet offers nothing, and nor do other words.
    assert.equal(rows.search('ports'), null);
    assert.equal(rows.search('top half'), null);
  });

  test('a row runs for what is typed now, once handed out', async () => {
    const { rows, ran } = setup();
    await assert.rejects(rows.run(run('top')), /Unknown item/);
    rows.search('top');
    assert.ok(rows.has(one));
    await rows.run(run('ltop'));
    assert.deepEqual(ran, [`${one} ltop`]);
    // Typed away from it, it doesn't run.
    await assert.rejects(rows.run(run('ports')), /typed before/);
    await assert.rejects(rows.run(run('')), /typed before/);
  });

  test('once the panel has hidden, no row runs', async () => {
    const { rows, ran } = setup();
    rows.search('top');
    rows.clear();
    assert.ok(!rows.has(one));
    await assert.rejects(rows.run(run('top')), /Unknown item/);
    assert.deepEqual(ran, []);
  });

  test('its ⌘K panel lists its own actions', () => {
    const { rows } = setup();
    rows.search('top');
    assert.deepEqual(
      rows.actions({ kind: 'phrase', itemId: one, card: 'top', row: 'one' }),
      [{ id: 'run', title: 'Open', group: 'main', shortcut: '↵' }],
    );
  });

  test('the section sits above the results, which it never hides', () => {
    const { rows } = setup();
    const phrase = rows.search('top') ?? undefined;
    const answer = orderedAnswer({
      query: 'top',
      now: 0,
      state: {
        enabledExternal: [],
        ready: [],
        cantRun: {},
        frecency: {},
        affinity: {},
        aliases: {},
        quicklinks: [],
        locale: 'en-GB',
        numbers: { decimal: '.', group: ',', locale: 'en-GB' },
        clipboardHistory: true,
        pins: { pinned: [], hidden: [] },
        returnOnFile: 'open',
        hints: [],
      },
      tools: [],
      main: { items: [], phrase },
      files: { items: [], done: true },
      shown: NO_CONTEXT,
    });
    const headings = answer.sections.map(({ heading }) => heading);
    assert.equal(headings[0], 'Top');
    assert.ok(headings.includes('Results'));
    assert.ok(
      answer.sections
        .find(({ heading }) => heading === 'Results')
        ?.items.some(({ id }) => id === 'command:window-top-half'),
    );
    assert.deepEqual(answer.footers[one], [
      { label: 'Open', keys: ['↵'] },
      { label: 'Actions', keys: ['⌘', 'K'] },
    ]);
  });
});

describe('the phrases made ready before anything is typed', () => {
  /** Everything the tests above read, read now. */
  const readAll = () =>
    [
      ...NAMED.map(([text]) => text),
      ...PASTED.map(([text]) => text),
      ...NOT,
      's',
      'sa',
    ].map((text) => read(text));

  test('a card made ready reads everything as before', () => {
    const before = readAll();
    for (const card of CARDS) warmPhraseCard(card);
    assert.deepEqual(readAll(), before);
  });

  test('a card at a time, once, and nothing is offered for it', async () => {
    let turns = 0;
    const asked: string[] = [];
    const rows = new PhraseRows({
      cards: CARDS,
      features: {
        top: {
          rows: (match) => {
            asked.push(match.phrase);
            return [];
          },
          run: () => ({ kind: 'done', hide: false }),
        },
      },
      locale: () => 'en-GB',
      nextTurn: async () => {
        turns += 1;
      },
    });
    const warming = rows.warm();
    assert.equal(rows.warm(), warming);
    await warming;
    // A turn before each card, and one before the reading is tried.
    assert.equal(turns, CARDS.length + 1);
    await rows.warm();
    assert.equal(turns, CARDS.length + 1);
    // No feature was asked for rows, so nothing was handed out.
    assert.deepEqual(asked, []);
    assert.ok(!rows.has(phraseItemId('top', 'one')));
  });
});
