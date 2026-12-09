// SPDX-License-Identifier: GPL-3.0-or-later
// Speak to Type's history and statistics: words are counted and days found
// as the person lives them; what was said is kept sealed, comes back in
// pages and by search, and goes whole when the history is turned off, while
// how much was spoken stays until it is cleared.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { DAY } from '../../shared/launcher/clock';
import {
  countWords,
  keptText,
  SPEAK_DAYS_SHOWN,
  speakDayOf,
  speakStats,
  SPOKEN_PAGE,
  SPOKEN_TEXT_MAX,
} from '../../shared/launcher/speakHistory';
import { LauncherDatabase } from '../../src/launcher/database';
import { DB_FILE, type KeySealer } from '../../src/launcher/db';
import { SpeakHistory } from '../../src/launcher/features/speakHistory';
import type { SpeakTyped } from '../../src/launcher/features/speakTyping';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'speak-history-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;

const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(text).reverse(),
  decrypt: async (data) => Buffer.from(data).reverse().toString(),
};

/** 9 December 2026, at noon in London. */
const NOON = Date.UTC(2026, 11, 9, 12);
const TODAY = Date.UTC(2026, 11, 9);

function setUp(
  options: { keep?: boolean; most?: number; sealer?: KeySealer } = {},
) {
  const dir = path.join(root, String((dirs += 1)));
  const database = new LauncherDatabase({
    dir,
    sealer: options.sealer ?? sealer,
  });
  const settings = { keep: options.keep ?? true };
  let now = NOON;
  const logged: string[] = [];
  const history = new SpeakHistory({
    database,
    keep: () => settings.keep,
    now: () => now,
    timeZone: () => 'Europe/London',
    log: (message) => logged.push(message),
    ...(options.most !== undefined && { most: options.most }),
  });
  return {
    dir,
    database,
    history,
    settings,
    logged,
    setNow: (at: number) => {
      now = at;
    },
  };
}

const said = (text: string, at = NOON, ms = 2000): SpeakTyped => ({
  text,
  app: { bundleId: 'com.apple.TextEdit', name: 'TextEdit' },
  at,
  ms,
  engine: 'Whisper Base',
});

describe('Speak to Type’s rules for its history', () => {
  test('words are counted as words, not spaces or marks', () => {
    assert.equal(countWords('Hello, world!'), 2);
    assert.equal(countWords('don’t stop — now'), 3);
    assert.equal(countWords('  …  '), 0);
    assert.equal(countWords(''), 0);
    // Written without spaces, words are still words, not characters.
    const japanese = '今日は良い天気です';
    const words = countWords(japanese);
    assert.ok(words > 1 && words < japanese.length, String(words));
  });

  test('what is kept is cut at its most, never inside a character', () => {
    assert.equal(keptText('short'), 'short');
    const long = 'a'.repeat(SPOKEN_TEXT_MAX + 50);
    assert.equal(keptText(long), `${'a'.repeat(SPOKEN_TEXT_MAX)}…`);
    // A character of two halves that the cut would split is left out whole.
    const split = `${'a'.repeat(SPOKEN_TEXT_MAX - 1)}😀b`;
    assert.equal(keptText(split), `${'a'.repeat(SPOKEN_TEXT_MAX - 1)}…`);
  });

  test('a day is the person’s own, not UTC’s', () => {
    // 20:00 UTC on the 8th is the 9th in India.
    const at = Date.UTC(2026, 11, 8, 20);
    assert.equal(speakDayOf(at, 'Asia/Kolkata'), Date.UTC(2026, 11, 9));
    assert.equal(speakDayOf(at, 'Europe/London'), Date.UTC(2026, 11, 8));
  });

  test('statistics count today, the week and all, with each day shown', () => {
    const stats = speakStats(
      [
        { day: TODAY, words: 120, goes: 4, ms: 60_000 },
        { day: TODAY - 6 * DAY, words: 30, goes: 1, ms: 30_000 },
        { day: TODAY - 7 * DAY, words: 50, goes: 2, ms: 30_000 },
        { day: TODAY - 100 * DAY, words: 100, goes: 3, ms: 60_000 },
      ],
      TODAY,
    );
    assert.deepEqual(stats.today, { words: 120, goes: 4, ms: 60_000 });
    assert.deepEqual(stats.week, { words: 150, goes: 5, ms: 90_000 });
    assert.deepEqual(stats.all, { words: 300, goes: 10, ms: 180_000 });
    assert.equal(stats.days.length, SPEAK_DAYS_SHOWN);
    assert.deepEqual(stats.days.at(-1), { day: TODAY, words: 120 });
    assert.deepEqual(stats.days.at(-7), { day: TODAY - 6 * DAY, words: 30 });
    assert.deepEqual(stats.days.at(-2), { day: TODAY - DAY, words: 0 });
    assert.equal(stats.days[0].day, TODAY - (SPEAK_DAYS_SHOWN - 1) * DAY);
    assert.equal(stats.perMinute, 100);
  });

  test('nothing spoken has no pace, and a day ahead counts only in all', () => {
    assert.equal(speakStats([], TODAY).perMinute, null);
    const ahead = speakStats(
      [{ day: TODAY + DAY, words: 10, goes: 1, ms: 6000 }],
      TODAY,
    );
    assert.equal(ahead.today.words, 0);
    assert.equal(ahead.week.words, 0);
    assert.equal(ahead.all.words, 10);
  });
});

describe('Speak to Type’s history', () => {
  test('nothing is made on disk to read an empty history', async () => {
    const { history, database } = setUp();
    assert.deepEqual(await history.page({}), { entries: [], more: false });
    assert.equal((await history.stats()).all.words, 0);
    assert.equal(await database.exists(), false);
  });

  test('what was said comes back the newest first, with where it went', async () => {
    const { history } = setUp();
    await history.add(said('First thing said', NOON - 60_000));
    await history.add(said('Second thing said'));
    const page = await history.page({});
    assert.equal(page.more, false);
    assert.deepEqual(
      page.entries.map(({ text }) => text),
      ['Second thing said', 'First thing said'],
    );
    const [entry] = page.entries;
    assert.deepEqual(entry.app, {
      bundleId: 'com.apple.TextEdit',
      name: 'TextEdit',
    });
    assert.equal(entry.at, NOON);
    assert.equal(entry.ms, 2000);
    assert.equal(entry.words, 3);
    assert.equal(entry.engine, 'Whisper Base');
  });

  test('it comes in pages, each after the last', async () => {
    const { history } = setUp();
    for (let i = 1; i <= 45; i++) await history.add(said(`entry ${i}`));
    const first = await history.page({});
    assert.equal(first.entries.length, SPOKEN_PAGE);
    assert.equal(first.more, true);
    assert.equal(first.entries[0].text, 'entry 45');
    const second = await history.page({ before: first.entries.at(-1)!.id });
    assert.equal(second.entries[0].text, 'entry 25');
    assert.equal(second.more, true);
    const third = await history.page({ before: second.entries.at(-1)!.id });
    assert.deepEqual(
      third.entries.map(({ text }) => text),
      ['entry 5', 'entry 4', 'entry 3', 'entry 2', 'entry 1'],
    );
    assert.equal(third.more, false);
    // A page asked smaller, or larger than it may be.
    assert.equal((await history.page({ limit: 3 })).entries.length, 3);
    assert.equal((await history.page({ limit: 1000 })).entries.length, 25);
  });

  test('a search finds every word typed, at the start of words, accents or not', async () => {
    const { history } = setUp();
    await history.add(said('Send the invoice to Zoë today'));
    await history.add(said('Lunch at the café'));
    // Asked before the next is added: what is added later is found too.
    assert.equal((await history.page({ query: 'invoice' })).entries.length, 1);
    await history.add(said('The invoice is paid'));
    const found = await history.page({ query: 'invo' });
    assert.deepEqual(
      found.entries.map(({ text }) => text),
      ['The invoice is paid', 'Send the invoice to Zoë today'],
    );
    assert.deepEqual(
      (await history.page({ query: 'zoe send' })).entries.map((e) => e.text),
      ['Send the invoice to Zoë today'],
    );
    assert.equal((await history.page({ query: 'cafe' })).entries.length, 1);
    assert.equal((await history.page({ query: 'dinner' })).entries.length, 0);
    // In pages, too.
    const one = await history.page({ query: 'invoice', limit: 1 });
    assert.equal(one.more, true);
    const next = await history.page({
      query: 'invoice',
      before: one.entries[0].id,
    });
    assert.deepEqual(
      next.entries.map(({ text }) => text),
      ['Send the invoice to Zoë today'],
    );
    assert.equal(next.more, false);
  });

  test('what was said is never plain on disk', async () => {
    const { history, dir } = setUp();
    await history.add(said('pineapple marmalade recipe'));
    history.stop();
    for (const name of [DB_FILE, `${DB_FILE}-wal`]) {
      let bytes: Buffer;
      try {
        bytes = readFileSync(path.join(dir, name));
      } catch {
        continue;
      }
      assert.equal(bytes.includes('pineapple'), false, name);
      assert.equal(bytes.includes('TextEdit'), false, name);
    }
  });

  test('one entry is deleted; another id, or none, deletes nothing', async () => {
    const { history } = setUp();
    await history.add(said('keep this'));
    await history.add(said('delete this'));
    const [newest] = (await history.page({})).entries;
    assert.equal(await history.remove(newest.id), true);
    assert.equal(await history.remove(newest.id), false);
    assert.equal(await history.remove(-1), false);
    assert.equal(await history.remove('1'), false);
    assert.deepEqual(
      (await history.page({})).entries.map(({ text }) => text),
      ['keep this'],
    );
    // Nor is it found by search.
    assert.equal((await history.page({ query: 'delete' })).entries.length, 0);
    // What was spoken is still counted.
    assert.equal((await history.stats()).today.goes, 2);
  });

  test('turning the history off deletes it, and keeps nothing more', async () => {
    const { history, settings, dir } = setUp();
    await history.add(said('private plans for Friday'));
    assert.equal((await history.page({ query: 'friday' })).entries.length, 1);
    settings.keep = false;
    await history.clear();
    assert.deepEqual(await history.page({}), { entries: [], more: false });
    assert.equal((await history.page({ query: 'friday' })).entries.length, 0);
    await history.add(said('said while off'));
    assert.deepEqual(await history.page({}), { entries: [], more: false });
    // Nothing of it is left in the file, not even sealed.
    history.stop();
    const { DatabaseSync } = await import('node:sqlite');
    const sql = new DatabaseSync(path.join(dir, DB_FILE));
    const left = sql.prepare('SELECT count(*) AS n FROM speech').get() as {
      n: number;
    };
    sql.close();
    assert.equal(left.n, 0);
    // How much was spoken is counted all the same: it says nothing of what.
    const stats = await history.stats();
    assert.deepEqual(stats.today, { words: 7, goes: 2, ms: 4000 });
  });

  test('turned off while it was being kept, it isn’t kept', async () => {
    const { history, settings } = setUp();
    const adding = history.add(said('almost kept'));
    settings.keep = false;
    await adding;
    assert.deepEqual(await history.page({}), { entries: [], more: false });
  });

  test('words a day are counted on the day the person spoke', async () => {
    const { history, setNow } = setUp();
    await history.add(said('one two three'));
    await history.add(said('four five', NOON + 60_000, 1000));
    await history.add(said('yesterday it was', NOON - DAY, 3000));
    // Nothing but marks is no words, and nothing is counted.
    await history.add(said('…'));
    const stats = await history.stats();
    assert.deepEqual(stats.today, { words: 5, goes: 2, ms: 3000 });
    assert.deepEqual(stats.week, { words: 8, goes: 3, ms: 6000 });
    assert.deepEqual(stats.days.at(-2), { day: TODAY - DAY, words: 3 });
    // A day later, today is a new day.
    setNow(NOON + DAY);
    const later = await history.stats();
    assert.equal(later.today.words, 0);
    assert.equal(later.week.words, 8);
  });

  test('statistics are cleared on their own: what was said stays', async () => {
    const { history } = setUp();
    await history.add(said('still here'));
    const cleared = await history.clearStats();
    assert.equal(cleared.all.words, 0);
    assert.equal((await history.page({})).entries.length, 1);
  });

  test('the oldest go once there are as many as are kept', async () => {
    const { history } = setUp({ most: 3 });
    for (let i = 1; i <= 5; i++) await history.add(said(`word${i}`));
    // Asked once before the last: the search index forgets them too.
    await history.page({ query: 'word' });
    await history.add(said('word6'));
    assert.deepEqual(
      (await history.page({})).entries.map(({ text }) => text),
      ['word6', 'word5', 'word4'],
    );
    assert.deepEqual(
      (await history.page({ query: 'word' })).entries.map(({ text }) => text),
      ['word6', 'word5', 'word4'],
    );
  });

  test('erased with the launcher’s database, nothing read is kept', async () => {
    const { history, database } = setUp();
    await history.add(said('gone with the rest'));
    await history.page({ query: 'gone' });
    await database.erase();
    assert.deepEqual(await history.page({}), { entries: [], more: false });
    assert.equal((await history.page({ query: 'gone' })).entries.length, 0);
    await history.add(said('after'));
    assert.equal((await history.page({})).entries.length, 1);
  });

  test('a database that can’t be read says so plainly, and typing goes on', async () => {
    const { history, dir } = setUp();
    await history.add(said('sealed with the first key'));
    history.stop();
    const broken = new LauncherDatabase({
      dir,
      sealer: {
        encrypt: async () => Buffer.from('x'),
        decrypt: async () => {
          throw new Error('The Keychain refused');
        },
      },
    });
    const logged: string[] = [];
    const unreadable = new SpeakHistory({
      database: broken,
      keep: () => true,
      log: (message) => logged.push(message),
    });
    await assert.rejects(unreadable.page({}), (error: Error) => {
      assert.match(error.message, /Settings › Launcher can reset it/);
      assert.equal(error.message.includes(root), false);
      return true;
    });
    // Adding never throws: what was said was typed all the same.
    await unreadable.add(said('more'));
    assert.equal(logged.length, 1);
  });
});
