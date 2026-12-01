// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { FileKind } from '../../shared/fileKinds';
import { toolsForKinds } from '../../shared/launcher/fileTools';
import { checkRunRequest } from '../../shared/launcher/commands';
import {
  heldChoiceOf,
  heldRowId,
  heldSections,
  type HeldState,
  heldToolOf,
  parseHeldRowId,
} from '../../shared/launcher/held';
import { heldRows, MAX_ROWS } from '../../shared/launcher/heldRows';
import { loadTools } from './toolLaunches';

const tools = loadTools();
const launches = new Map(
  tools.flatMap(({ id, launch }) => (launch ? [[id, launch] as const] : [])),
);
/** The tools with a back end: the ready ones. */
const ready = tools
  .filter(({ hasHandler }) => hasHandler)
  .map(({ id, name, accepts, oneFile }) => ({
    id,
    name,
    accepts: accepts as FileKind[],
    ...(oneFile && { oneFile }),
  }));

/** The rows for these files, as main makes them. */
function rowsFor(
  kinds: FileKind[],
  {
    used = {},
    tools: offered,
  }: { used?: Record<string, number>; tools?: typeof ready } = {},
) {
  return heldRows({
    holdId: 'h1',
    kind: kinds.every((kind) => kind === kinds[0]) ? kinds[0] : 'file',
    count: kinds.length,
    tools: offered ?? toolsForKinds(kinds, ready, [], {}, 0),
    launchOf: (id) => launches.get(id),
    used,
  });
}

/** Each row as a line: its section, title, what ↵ does, and whether it
 *  waits for typing. */
const lines = (rows: ReturnType<typeof rowsFor>) =>
  rows.map(
    ({ section, title, does, typed }) =>
      `${section} · ${title} · ${does}${typed ? ' · typed' : ''}`,
  );

const shown = (rows: ReturnType<typeof rowsFor>) =>
  lines(rows.filter(({ typed }) => !typed));

describe('the rows offered', () => {
  test('one video: at most twelve before typing, each tool once at least', () => {
    const rows = rowsFor(['video']);
    assert.deepEqual(shown(rows), [
      'now · Compress Video · open',
      'now · Convert to MP4 · open',
      'now · Convert to MOV · open',
      'now · Extract Original Audio · open',
      'now · Mute Video · open',
      'now · Resize to 1920 × 1080 · open',
      'now · Change to 9:16 with Bars · open',
      'now · Speed Up to 1.5× · open',
      'now · Rotate 90° Right · open',
      'adjust · Trim Video · open',
      'adjust · Video to GIF · open',
      'adjust · Crop Video · open',
    ]);
    assert.ok(shown(rows).length <= MAX_ROWS);
    // Each tool that takes one video has a row before typing.
    const offered = new Set(
      rows.filter(({ typed }) => !typed).map(({ toolId }) => toolId),
    );
    for (const { id } of toolsForKinds(['video'], ready, [], {}, 0)) {
      if (id !== 'merge-videos') assert.ok(offered.has(id), id);
    }
  });

  test('one WAV: Convert to MP3 first, and every row fits', () => {
    assert.deepEqual(lines(rowsFor(['audio'])), [
      'now · Convert to MP3 · open',
      'now · Convert to M4A · open',
      'now · Convert to WAV · open · typed',
      'now · Convert to FLAC · open · typed',
      'now · Convert to OGG · open · typed',
      'now · Convert to Opus · open · typed',
      'now · Convert to AIFF · open · typed',
      'now · Convert to ALAC · open · typed',
      'now · Clean Up Audio · open',
      'adjust · Convert Audio… · open',
      'adjust · Trim Audio · open',
    ]);
  });

  test('five videos: Merge first, then those that take them all', () => {
    assert.deepEqual(shown(rowsFor(Array(5).fill('video'))), [
      'now · Compress Video · open',
      'now · Convert to MP4 · open',
      'now · Convert to MOV · open',
      'now · Mute Video · open',
      'adjust · Merge Videos · open',
      'adjust · Convert Video… · open',
    ]);
  });

  test('an image with no image tool ready: none', () => {
    assert.deepEqual(rowsFor(['image'], { tools: [] }), []);
  });

  test('what was used most for the kind comes first', () => {
    const rows = rowsFor(['video'], {
      used: { 'rotate-video': 3, 'crop-video': 1 },
    });
    assert.deepEqual(shown(rows).slice(0, 2), [
      'now · Rotate 90° Right · open',
      'now · Rotate 90° Left · open',
    ]);
    assert.deepEqual(
      rows
        .filter(({ section, typed }) => section === 'adjust' && !typed)
        .map(({ title }) => title),
      ['Crop Video', 'Trim Video', 'Video to GIF'],
    );
  });

  test('each id names the hold, the tool and its choice', () => {
    const rows = rowsFor(['audio']);
    assert.equal(rows[0].id, 'held:h1:convert-audio:mp3');
    assert.equal(heldToolOf(rows[0].id), 'convert-audio');
    assert.equal(heldChoiceOf(rows[0].id), 'mp3');
    assert.equal(heldChoiceOf(heldRowId('h1', 'convert-audio')), null);
    for (const row of rows) {
      assert.deepEqual(parseHeldRowId(row.id)?.holdId, 'h1');
      assert.equal(row.choice, heldChoiceOf(row.id) ?? undefined);
    }
    for (const forged of [
      'held:h1:convert-audio:mp3:x',
      'held:h1:convert-audio:MP3',
      'held:h1:../x',
      'held:h1:file-open:x',
      'held:h1:convert-audio:',
    ]) {
      assert.equal(parseHeldRowId(forged), null, forged);
    }
  });
});

describe('the page', () => {
  const state = (rows: ReturnType<typeof rowsFor>): HeldState => ({
    id: 'h1',
    what: 'files',
    origin: 'drop',
    label: 'a.wav',
    kind: 'audio',
    count: 1,
    rows,
  });

  test('shows the rows that fit; typing finds the rest, by choice', () => {
    const held = state(rowsFor(['audio']));
    const titles = (query: string) =>
      heldSections(held, query).flatMap(({ items }) =>
        items.map(({ title }) => title),
      );
    assert.ok(!titles('').includes('Convert to FLAC'));
    assert.deepEqual(titles('flac'), ['Convert to FLAC']);
    assert.equal(titles('wav')[0], 'Convert to WAV');
  });

  test('names a row by its id alone: values it sends are never used', () => {
    const row = heldRowId('h1', 'convert-audio:mp3');
    const known = new Set([row]);
    const checked = checkRunRequest(
      {
        itemId: row,
        action: 'do',
        query: '',
        values: { format: 'WAV' },
        choice: 'wav',
      },
      new Set(['convert-audio']),
      known,
    );
    assert.deepEqual(checked, {
      kind: 'held',
      itemId: row,
      action: 'do',
      query: '',
    });
    // A row of another hold, or one never handed out, is refused.
    for (const itemId of [
      heldRowId('h0', 'convert-audio:mp3'),
      heldRowId('h1', 'convert-audio:wav'),
    ]) {
      assert.equal(
        checkRunRequest(
          { itemId, action: 'do', query: '' },
          new Set(['convert-audio']),
          known,
        ),
        null,
      );
    }
  });
});
