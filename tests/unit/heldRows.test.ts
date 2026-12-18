// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { FileKind } from '../../shared/fileKinds';
import { toolsForKinds } from '../../shared/launcher/fileTools';
import { checkRunRequest } from '../../shared/launcher/commands';
import {
  heldChoiceOf,
  heldItem,
  heldFilesOf,
  heldKindOf,
  selectionLabel,
  type HeldFacts,
  heldRowId,
  heldSections,
  type HeldRow,
  type HeldState,
  heldToolOf,
  parseHeldRowId,
} from '../../shared/launcher/held';
import {
  dimRows,
  heldRows,
  heldStep,
  kindTitle,
  leadRows,
  MAX_ROWS,
  namedFacts,
} from '../../shared/launcher/heldRows';
import type { Launch } from '../../shared/launcher/launch';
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
      'now · Compress Video · run',
      'now · Convert to MP4 · run',
      'now · Extract Original Audio · open',
      'now · Mute Video · run',
      'now · Resize to 1920 × 1080 · run',
      'now · Change to 9:16 with Bars · run',
      'now · Speed Up to 1.5× · run',
      'now · Rotate 90° Right · run',
      'adjust · Trim Video · open',
      'adjust · Video to GIF · open',
      'adjust · Crop Video · open',
      'adjust · Burn In Subtitles · open',
    ]);
    assert.ok(shown(rows).length <= MAX_ROWS);
    // Each tool that takes one video has a row before typing.
    const offered = new Set(
      rows.filter(({ typed }) => !typed).map(({ toolId }) => toolId),
    );
    // Merge takes several; Replace Audio and Burn In Subtitles need a
    // second file chosen in the tool, Transcribe a language, Batch Rename
    // is for any file, and Make Easier to Follow only works on a recording
    // made in Offlane, so they may be left to typing when the rows are
    // full.
    // second file chosen in the tool, Transcribe a language, Cut Silences
    // its cuts looked at, Cut by Words its words struck out, and Batch
    // Rename is for any file, so they may be left to typing when the rows
    // are full.
    const mayWait = [
      'easier-to-follow',
      'merge-videos',
      'replace-audio',
      'burn-in-subtitles',
      'transcribe',
      'batch-rename',
      'cut-silences',
      'cut-by-words',
    ];
    for (const { id } of toolsForKinds(['video'], ready, [], {}, 0)) {
      if (!mayWait.includes(id)) assert.ok(offered.has(id), id);
    }
  });

  test('one WAV: Convert to MP3 first, and every row fits', () => {
    assert.deepEqual(lines(rowsFor(['audio'])), [
      'now · Convert to MP3 · run',
      'now · Convert to M4A · run',
      'now · Convert to WAV · run · typed',
      'now · Convert to FLAC · run · typed',
      'now · Convert to OGG · run · typed',
      'now · Convert to Opus · run · typed',
      'now · Convert to AIFF · run · typed',
      'now · Convert to ALAC · run · typed',
      'now · Clean Up Audio · run',
      'now · Transcribe as Plain Text · run',
      'now · Transcribe as SRT · run',
      'now · Transcribe as VTT · run · typed',
      'adjust · Convert Audio… · open',
      'adjust · Trim Audio · open',
      'adjust · Cut by Words · open',
      'adjust · Cut Silences · open',
      'adjust · Transcribe… · open',
      'adjust · Batch Rename · open',
    ]);
  });

  test('five videos: Merge first, then those that take them all', () => {
    assert.deepEqual(shown(rowsFor(Array(5).fill('video'))), [
      'now · Compress Video · run',
      'now · Convert to MP4 · run',
      'now · Convert to MOV · run',
      'now · Mute Video · run',
      'now · Transcribe as Plain Text · run',
      'now · Transcribe as SRT · run',
      'adjust · Merge Videos · open',
      'adjust · Convert Video… · open',
      'adjust · Burn In Subtitles · open',
      'adjust · Replace Audio · open',
      'adjust · Transcribe… · open',
      'adjust · Batch Rename · open',
    ]);
  });

  test('an image with no image tool ready: none', () => {
    assert.deepEqual(rowsFor(['image'], { tools: [] }), []);
  });

  test('what was used most for the kind comes first', () => {
    const rows = rowsFor(['video'], {
      used: { 'rotate-video': 3, 'crop-video': 1 },
    });
    // Its second choice has no room: every tool has a row first.
    assert.deepEqual(shown(rows).slice(0, 2), [
      'now · Rotate 90° Right · run',
      'now · Compress Video · run',
    ]);
    assert.deepEqual(
      rows
        .filter(({ section, typed }) => section === 'adjust' && !typed)
        .map(({ title }) => title),
      ['Crop Video', 'Trim Video', 'Video to GIF', 'Burn In Subtitles'],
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

describe('what would change nothing', () => {
  const named = (name: string, kind: FileKind) => [namedFacts(name, kind)];

  test('an MP3 isn’t offered Convert to MP3', () => {
    const rows = heldRows({
      holdId: 'h1',
      kind: 'audio',
      count: 1,
      tools: toolsForKinds(['audio'], ready, [], {}, 0),
      launchOf: (id) => launches.get(id),
      facts: named('song.MP3', 'audio'),
    });
    assert.deepEqual(
      rows.filter(({ typed }) => !typed).map(({ title }) => title),
      [
        'Convert to M4A',
        'Convert to WAV',
        'Clean Up Audio',
        'Transcribe as Plain Text',
        'Transcribe as SRT',
        'Convert Audio…',
        'Trim Audio',
        'Cut by Words',
        'Cut Silences',
        'Transcribe…',
        'Batch Rename',
      ],
    );
    assert.ok(!rows.some(({ title }) => title === 'Convert to MP3'));
  });

  test('of several, only what changes none of them is left out', () => {
    const tools = toolsForKinds(['audio', 'audio'], ready, [], {}, 0);
    const titles = (...names: string[]) =>
      heldRows({
        holdId: 'h1',
        kind: 'audio',
        count: names.length,
        tools,
        launchOf: (id) => launches.get(id),
        facts: names.map((name) => namedFacts(name, 'audio')),
      }).map(({ title }) => title);
    assert.ok(!titles('a.mp3', 'b.mp3').includes('Convert to MP3'));
    assert.ok(titles('a.mp3', 'b.wav').includes('Convert to MP3'));
  });

  const video = (more: Partial<HeldFacts>): HeldFacts[] => [
    { ...namedFacts('clip.mov', 'video'), ...more },
  ];

  test('learnt later, it is dimmed in place, and why', () => {
    const rows = rowsFor(['video']);
    const later = dimRows(rows, video({ width: 1280, height: 720 }), (id) =>
      launches.get(id),
    );
    assert.deepEqual(
      later.map(({ id }) => id),
      rows.map(({ id }) => id),
    );
    assert.deepEqual(
      later.flatMap(({ title, blocked }) =>
        blocked ? [`${title}: ${blocked.reason}`] : [],
      ),
      [
        // Its name says so, but it was offered before that was known.
        'Convert to MOV: Already MOV',
        'Resize to 1920 × 1080: Already 1920 × 1080 or smaller',
        'Resize to 1280 × 720: Already 1280 × 720 or smaller',
        'Resize to 3840 × 2160: Already 3840 × 2160 or smaller',
        'Resize to 2560 × 1440: Already 2560 × 1440 or smaller',
        'Change to 16:9 with Bars: Already 16:9',
      ],
    );
  });

  test('a portrait video is measured on its long side', () => {
    const later = dimRows(
      rowsFor(['video']),
      video({ width: 1080, height: 1920 }),
      (id) => launches.get(id),
    );
    const resize = later.filter(({ toolId }) => toolId === 'resize-video');
    assert.deepEqual(
      resize.filter(({ blocked }) => !blocked).map(({ title }) => title),
      [
        'Resize to 1280 × 720',
        'Resize to 854 × 480',
        'Resize to 640 × 360',
        'Resize Video…',
      ],
    );
  });

  test('a silent video has no sound to extract, nor to mute', () => {
    const later = dimRows(rowsFor(['video']), video({ audioTracks: 0 }), (id) =>
      launches.get(id),
    );
    const sound = [
      'extract-audio',
      'mute-video',
      'transcribe',
      'cut-silences',
      'cut-by-words',
    ];
    const refused = later.filter(({ toolId }) => sound.includes(toolId ?? ''));
    assert.ok(refused.some(({ toolId }) => toolId === 'mute-video'));
    assert.ok(refused.length > 2);
    for (const row of refused) {
      assert.equal(row.blocked?.reason, 'This video has no sound', row.title);
    }
    assert.ok(
      later
        .filter(({ toolId }) => !sound.includes(toolId ?? ''))
        .every(({ blocked }) => blocked?.reason !== 'This video has no sound'),
    );
  });
});

describe('what was done before', () => {
  const audio = (learnt: { used?: Record<string, number>; last?: string }) =>
    heldRows({
      holdId: 'h1',
      kind: 'audio',
      count: 1,
      tools: toolsForKinds(['audio'], ready, [], {}, 0),
      launchOf: (id) => launches.get(id),
      facts: [namedFacts('song.flac', 'audio')],
      ...learnt,
    });

  test('WAV picked once is first next time, and selected', () => {
    const rows = audio({
      used: { 'convert-audio': 1, 'convert-audio:wav': 1 },
      last: 'convert-audio:wav',
    });
    assert.equal(rows[0].title, 'Convert to WAV');
    assert.equal(rows[0].last, true);
    // It takes one of the tool's two places: MP3 keeps the other.
    assert.deepEqual(
      rows
        .filter(({ typed, choice }) => choice && !typed)
        .map(({ title }) => title),
      [
        'Convert to WAV',
        'Convert to MP3',
        'Transcribe as Plain Text',
        'Transcribe as SRT',
      ],
    );
    assert.equal(rows.filter(({ last }) => last).length, 1);
  });

  test('PDF to Word is offered beside the format used last, before typing', () => {
    const pdf = (learnt: { used?: Record<string, number>; last?: string }) =>
      heldRows({
        holdId: 'h1',
        kind: 'pdf',
        count: 1,
        tools: toolsForKinds(['pdf'], ready, [], {}, 0),
        launchOf: (id) => launches.get(id),
        facts: [namedFacts('Lease.pdf', 'pdf')],
        ...learnt,
      });
    const converts = (rows: HeldRow[]) =>
      rows
        .filter(({ toolId, typed }) => toolId === 'convert-pdf' && !typed)
        .map(({ title }) => title);
    const after = pdf({
      used: { 'convert-pdf': 1, 'convert-pdf:powerpoint': 1 },
      last: 'convert-pdf:powerpoint',
    });
    assert.deepEqual(converts(after), [
      'Convert PDF to PowerPoint',
      'Convert PDF to Word',
    ]);
    // What was done last stays first, and selected.
    assert.equal(after[0].title, 'Convert PDF to PowerPoint');
    assert.equal(after[0].last, true);
    assert.ok(after.filter(({ typed }) => !typed).length <= MAX_ROWS);
    // Word used last is offered once.
    assert.deepEqual(
      converts(
        pdf({
          used: { 'convert-pdf': 1, 'convert-pdf:word': 1 },
          last: 'convert-pdf:word',
        }),
      ),
      ['Convert PDF to Word'],
    );
    // As before anything was done.
    assert.deepEqual(converts(pdf({})), ['Convert PDF to Word']);
  });

  test('what the run that made a PDF offers next comes before what was done last', () => {
    const rows = heldRows({
      holdId: 'h1',
      kind: 'pdf',
      count: 1,
      tools: toolsForKinds(['pdf'], ready, [], {}, 0),
      launchOf: (id) => launches.get(id),
      facts: [namedFacts('Scan-searchable.pdf', 'pdf')],
      used: {
        'convert-pdf': 2,
        'convert-pdf:powerpoint': 2,
        'compress-pdf': 1,
      },
      last: 'compress-pdf',
      first: [{ toolId: 'convert-pdf', choice: 'word' }],
    });
    const before = rows.filter(({ typed }) => !typed);
    assert.equal(before[0].title, 'Convert PDF to Word');
    // It takes the tool's first place from the format used most.
    assert.ok(
      rows.findIndex(({ choice }) => choice === 'powerpoint') >
        rows.findIndex(({ choice }) => choice === 'word'),
    );
    // What was done last is still selected where it is.
    assert.equal(before.find(({ last }) => last)?.title, 'Compress PDF');
    assert.ok(before.length <= MAX_ROWS);
  });

  test('a tool used last comes first, its own row selected', () => {
    const rows = audio({ used: { 'trim-audio': 1 }, last: 'trim-audio' });
    const adjust = rows.filter(({ section }) => section === 'adjust');
    assert.equal(adjust[0].title, 'Trim Audio');
    assert.equal(adjust[0].last, true);
  });

  test('a choice that no longer exists is ignored', () => {
    const rows = audio({
      used: { 'convert-audio:wma': 5 },
      last: 'convert-audio:wma',
    });
    assert.equal(rows[0].title, 'Convert to MP3');
    assert.ok(!rows.some(({ last }) => last));
    assert.ok(!rows.some(({ choice }) => choice === 'wma'));
  });

  test('nor is what isn’t offered for the file: FLAC for a FLAC', () => {
    const rows = audio({ last: 'convert-audio:flac' });
    assert.ok(!rows.some(({ choice }) => choice === 'flac'));
    assert.ok(!rows.some(({ last }) => last));
  });
});

describe('what can’t be done here', () => {
  test('with no toolkit, every media row says so, last, and opens', () => {
    const rows = heldRows({
      holdId: 'h1',
      kind: 'video',
      count: 1,
      tools: toolsForKinds(['video'], ready, [], {}, 0),
      launchOf: (id) => launches.get(id),
      missingToolkit: () => 'Media',
    });
    assert.ok(rows.length > 0);
    for (const row of rows) {
      assert.deepEqual(row.blocked, {
        reason: 'Needs the Media toolkit',
        fix: 'install-toolkit',
      });
      assert.equal(row.does, 'open');
    }
  });

  test('those that can are first, in their section', () => {
    const rows = heldRows({
      holdId: 'h1',
      kind: 'video',
      count: 1,
      tools: toolsForKinds(['video'], ready, [], {}, 0),
      launchOf: (id) => launches.get(id),
      missingToolkit: (id) => (id === 'compress-video' ? 'Media' : null),
    });
    const now = rows.filter(({ section }) => section === 'now');
    assert.equal(now.at(-1)?.title, 'Compress Video');
    assert.ok(now.slice(0, -1).every(({ blocked }) => !blocked));
  });

  test('HEVC: what re-encodes is dimmed; what copies stays', () => {
    const later = dimRows(
      rowsFor(['video']),
      [
        {
          ...namedFacts('phone.mov', 'video'),
          videoCodec: 'hevc',
          audioTracks: 1,
        },
      ],
      (id) => launches.get(id),
    );
    const said = (title: string) =>
      later.find((row) => row.title === title)?.blocked?.reason ?? null;
    const hevc = 'HEVC video can’t be converted yet';
    for (const title of [
      'Compress Video',
      'Speed Up to 1.5×',
      'Resize to 1920 × 1080',
      'Rotate 90° Right',
      'Change to 9:16 with Bars',
      'Trim Video',
      'Crop Video',
      'Video to GIF',
      'Convert to WebM',
      'Convert to AVI',
    ]) {
      assert.equal(said(title), hevc, title);
    }
    for (const title of [
      'Mute Video',
      'Extract Original Audio',
      'Extract Audio as MP3',
      'Convert to MP4',
      'Convert to MKV',
      'Convert Video…',
    ]) {
      assert.equal(said(title), null, title);
    }
    // MOV is dimmed for its name, not its codec.
    assert.equal(said('Convert to MOV'), 'Already MOV');
  });
});

describe('what ↵ does on a held row', () => {
  const row = {
    id: 'held:h1:convert-audio:mp3',
    toolId: 'convert-audio',
    choice: 'mp3',
    title: 'Convert to MP3',
    section: 'now' as const,
    does: 'open' as const,
  };

  test('a dimmed one says why, on ⌘↵ too: it has nothing to adjust', () => {
    const dimmed = { ...row, blocked: { reason: 'Already MP3' } };
    assert.deepEqual(heldStep(dimmed, 'do'), {
      step: 'say',
      note: 'Already MP3',
    });
    assert.deepEqual(heldStep(dimmed, 'quick-run'), {
      step: 'say',
      note: 'Already MP3',
    });
    assert.deepEqual(heldStep(dimmed, 'adjust'), {
      step: 'say',
      note: 'Already MP3',
    });
  });

  test('one needing a toolkit opens, where it is installed', () => {
    const needs = {
      ...row,
      does: 'run' as const,
      blocked: {
        reason: 'Needs the Media toolkit',
        fix: 'install-toolkit' as const,
      },
    };
    for (const action of ['do', 'adjust', 'quick-run'] as const) {
      assert.deepEqual(heldStep(needs, action), { step: 'open' }, action);
    }
  });

  test('otherwise ↵ does what the row says, and ⌘↵ opens', () => {
    assert.deepEqual(heldStep(row, 'do'), { step: 'open' });
    assert.deepEqual(heldStep({ ...row, does: 'run' }, 'do'), { step: 'run' });
    assert.deepEqual(heldStep({ ...row, does: 'run' }, 'adjust'), {
      step: 'open',
    });
    assert.deepEqual(
      heldStep({ ...row, file: 'reveal', toolId: undefined }, 'do'),
      { step: 'file' },
    );
  });
});

describe('several kinds at once', () => {
  const kinds: FileKind[] = ['video', 'image', 'video', 'image', 'video'];
  const mixed = () =>
    heldRows({
      holdId: 'h1',
      kind: 'file',
      count: kinds.length,
      tools: toolsForKinds(kinds, ready, [], {}, 0),
      launchOf: (id) => launches.get(id),
      facts: kinds.map((kind, at) =>
        namedFacts(`f${at}.${kind === 'video' ? 'mov' : 'png'}`, kind),
      ),
      byKind: (['video', 'image'] as const).map((kind) => {
        const count = kinds.filter((one) => one === kind).length;
        return {
          kind,
          count,
          tools: toolsForKinds(Array(count).fill(kind), ready, [], {}, 0),
        };
      }),
    });

  test('are said as such', () => {
    assert.equal(
      selectionLabel(
        kinds.map((_, at) => `f${at}`),
        kinds,
      ),
      '3 videos, 2 images',
    );
    assert.equal(
      selectionLabel(['a', 'b'], ['video', 'file']),
      '1 video, 1 file',
    );
    assert.equal(selectionLabel(['a', 'b'], ['file', 'file']), '2 files');
  });

  test('offer what can be done to the files of each kind', () => {
    assert.deepEqual(shown(mixed()), [
      'now · Compress the 3 videos · run',
      'now · Convert the 3 videos to MP4 · run',
      'now · Mute the 3 videos · run',
      'now · Transcribe the 3 videos as Plain Text · run',
      'now · Compress the 2 images · run',
      'now · Convert the 2 images to JPEG · run',
      'now · Resize the 2 images to 1920 px · run',
      'now · Remove Background from the 2 images · run',
      'now · Extract Text from the 2 images · run',
      // The one tool that takes them all comes before those for each kind.
      'adjust · Batch Rename · open',
      'adjust · Merge the 3 videos · open',
      'adjust · Make PDF from the 2 images · open',
    ]);
    for (const row of mixed()) {
      // Only a tool that takes every kind has a row for all the files.
      if (row.toolId === 'batch-rename') {
        assert.equal(heldKindOf(row.id), null, row.id);
        assert.deepEqual(heldFilesOf(row.id, kinds), [0, 1, 2, 3, 4]);
      } else assert.ok(heldKindOf(row.id), row.id);
      assert.equal(heldToolOf(row.id), row.toolId);
    }
  });

  test('a row for one kind is for those files alone', () => {
    const videos = mixed().find(({ title }) => title === 'Mute the 3 videos');
    assert.ok(videos);
    assert.equal(videos.id, 'held:h1:mute-video@video');
    assert.deepEqual(heldFilesOf(videos.id, kinds), [0, 2, 4]);
    assert.deepEqual(
      heldFilesOf('held:h1:convert-images:png@image', kinds),
      [1, 3],
    );
    assert.deepEqual(
      heldFilesOf('held:h1:compress-video', kinds),
      [0, 1, 2, 3, 4],
    );
    assert.equal(parseHeldRowId('held:h1:mute-video@files'), null);
    assert.equal(parseHeldRowId('held:h1:mute-video@video@image'), null);
  });

  test('titles put the files after the verb', () => {
    const files = 'the 3 videos';
    assert.equal(kindTitle('Compress', files), 'Compress the 3 videos');
    assert.equal(kindTitle('Mute Video', files), 'Mute the 3 videos');
    assert.equal(kindTitle('Clean Up', files), 'Clean Up the 3 videos');
    assert.equal(
      kindTitle('Remove Metadata', files),
      'Remove Metadata from the 3 videos',
    );
    // A kind of file it makes, not the one it is for, stays.
    assert.equal(
      kindTitle('Make PDF', 'the 2 images'),
      'Make PDF from the 2 images',
    );
    assert.equal(
      kindTitle('Compress PDF', 'the 2 PDFs'),
      'Compress the 2 PDFs',
    );
    assert.equal(
      kindTitle('Convert to MP4', files, { choice: true }),
      'Convert the 3 videos to MP4',
    );
    assert.equal(
      kindTitle('Speed Up to 2×', files, { choice: true }),
      'Speed Up the 3 videos to 2×',
    );
  });
});

describe('what ↵ does as the file is learnt', () => {
  test('Extract Audio opens until one sound track is known, then runs', () => {
    const rows = rowsFor(['video']);
    const extract = (list: typeof rows) =>
      list
        .filter(
          ({ toolId, section }) =>
            toolId === 'extract-audio' && section === 'now',
        )
        .map(({ does }) => does);
    assert.deepEqual(extract(rows), [
      'open',
      'open',
      'open',
      'open',
      'open',
      'open',
    ]);
    const one = dimRows(
      rows,
      [{ ...namedFacts('a.mov', 'video'), audioTracks: 1 }],
      (id) => launches.get(id),
    );
    assert.deepEqual(extract(one), ['run', 'run', 'run', 'run', 'run', 'run']);
    assert.deepEqual(
      one.map(({ id }) => id),
      rows.map(({ id }) => id),
    );
    const two = dimRows(
      rows,
      [{ ...namedFacts('a.mov', 'video'), audioTracks: 2 }],
      (id) => launches.get(id),
    );
    assert.deepEqual(extract(two), [
      'open',
      'open',
      'open',
      'open',
      'open',
      'open',
    ]);
  });
});

describe('typing while files are held', () => {
  const row = (
    key: string,
    title: string,
    section: 'now' | 'adjust' | 'file',
    more: Partial<HeldRow> = {},
  ): HeldRow => ({
    id: `held:h:${key}`,
    toolId: key.split(':')[0],
    ...(key.includes(':') && { choice: key.split(':')[1] }),
    title,
    section,
    does: section === 'adjust' ? 'open' : 'run',
    ...more,
  });
  const state = (rows: HeldRow[]): HeldState => ({
    id: 'h',
    what: 'files',
    origin: 'drop',
    label: 'a.mp4',
    kind: 'video',
    count: 1,
    rows,
  });
  const words = (toolId: string, choice?: string) =>
    toolId === 'change-aspect-ratio'
      ? {
          keywords: ['crop', 'reframe'],
          own:
            choice === '1-1' ? ['Square'] : choice ? ['Vertical'] : undefined,
        }
      : undefined;
  const rows = [
    row('extract-audio:m4a', 'Extract Audio as M4A', 'now', { typed: true }),
    row('change-aspect-ratio:9-16', 'Change to 9:16 with Bars', 'now'),
    row('change-aspect-ratio:1-1', 'Change to 1:1 with Bars', 'now'),
    row('convert-video:mov', 'Convert to MOV', 'now'),
    row('convert-video:avi', 'Convert to AVI', 'now', { typed: true }),
    row('convert-video:webm', 'Convert to WebM', 'now', {
      blocked: { reason: 'Already WebM' },
    }),
    row('trim-video', 'Trim Video', 'adjust'),
    row('crop-video', 'Crop Video', 'adjust'),
  ];
  const first = (query: string) =>
    heldSections(state(rows), query, words).flatMap(({ items }) => items)[0]
      ?.title;

  test('the best match comes first, whichever section it is in', () => {
    assert.equal(first('crop'), 'Crop Video');
    assert.equal(first('trim'), 'Trim Video');
    assert.equal(first('m4a'), 'Extract Audio as M4A');
  });

  test('alike, they keep their order, those that can’t be done last', () => {
    const titles = heldSections(state(rows), 'convert', words)[0].items.map(
      ({ title }) => title,
    );
    assert.deepEqual(titles, [
      'Convert to MOV',
      'Convert to AVI',
      'Convert to WebM',
    ]);
    // What was typed whole is still what is selected, and says why not.
    assert.equal(first('webm'), 'Convert to WebM');
  });

  test('a choice is found by its own words, before its tool’s others', () => {
    assert.equal(first('square'), 'Change to 1:1 with Bars');
    assert.equal(first('vertical'), 'Change to 9:16 with Bars');
    assert.equal(first('reframe'), 'Change to 9:16 with Bars');
  });

  test('nothing typed: the sections in their order, less what waits', () => {
    const all = heldSections(state(rows), '', words);
    assert.deepEqual(
      all.map(({ heading, items }) => [heading, items.length]),
      [
        ['Do Now', 4],
        ['Open to Adjust', 2],
        ['File', 0],
      ],
    );
  });
});

describe('what the files need first', () => {
  const launches: Record<string, Launch> = {
    first: {
      kind: 'instant',
      action: 'First',
      words: { doing: 'Doing', done: 'Done' },
      firstFor: ({ ext }) => ext === 'pdf',
    },
    other: {
      kind: 'instant',
      action: 'Other',
      words: { doing: 'Doing', done: 'Done' },
    },
  };
  const launchOf = (toolId: string) => launches[toolId];
  const row = (key: string, extra: Partial<HeldRow> = {}): HeldRow => ({
    id: heldRowId('h1', key),
    toolId: key.split('@')[0],
    title: key,
    section: 'now',
    does: 'run',
    ...extra,
  });
  const file = (name: string, kind: FileKind): HeldFacts => ({
    name,
    ext: name.split('.').pop() ?? '',
    kind,
    count: 1,
  });
  const pdf = file('a.pdf', 'pdf');

  test('moves to the top of its section, and is shown before typing', () => {
    const rows = [
      row('other'),
      row('first', { typed: true }),
      row('other-open', { toolId: 'other', section: 'adjust', does: 'open' }),
    ];
    const led = leadRows(rows, [pdf], launchOf);
    assert.deepEqual(
      led.map(({ id }) => id),
      ['held:h1:first', 'held:h1:other', 'held:h1:other-open'],
    );
    assert.equal(led[0].typed, undefined);
    // Already first, the same rows are given back.
    assert.equal(leadRows(led, [pdf], launchOf), led);
  });

  test('stays where it is when not every file needs it, or it can’t run', () => {
    const rows = [row('other'), row('first')];
    assert.equal(leadRows(rows, [pdf, file('b.mov', 'video')], launchOf), rows);
    assert.equal(leadRows(rows, [], launchOf), rows);
    const blocked = [row('other'), row('first', { blocked: { reason: 'No' } })];
    assert.equal(leadRows(blocked, [pdf], launchOf), blocked);
  });

  test('takes the start from what was done last, which is left in place', () => {
    const rows = [row('other', { last: true }), row('first')];
    const led = leadRows(rows, [pdf], launchOf);
    assert.deepEqual(
      led.map(({ id, last }) => [id, last]),
      [
        ['held:h1:first', undefined],
        ['held:h1:other', undefined],
      ],
    );
    // Already first, what was done last is still let go of.
    const first = [row('first'), row('other', { last: true })];
    assert.equal(leadRows(first, [pdf], launchOf)[1].last, undefined);
    // Done last itself, it stays marked.
    const again = [row('first', { last: true }), row('other')];
    assert.equal(leadRows(again, [pdf], launchOf), again);
    // With nothing leading, nothing changes.
    const video = [row('other', { last: true }), row('first')];
    const held = [file('b.mov', 'video')];
    assert.equal(leadRows(video, held, launchOf), video);
  });

  test('of several kinds, one for one kind leaves what was done last to all', () => {
    const rows = [row('other', { last: true }), row('first@pdf')];
    const led = leadRows(rows, [pdf, file('b.mov', 'video')], launchOf);
    assert.equal(led.find(({ id }) => id === 'held:h1:other')?.last, true);
  });

  test('of several kinds, a row for one kind asks it of those files alone', () => {
    const rows = [row('other'), row('first@pdf')];
    const led = leadRows(rows, [pdf, file('b.mov', 'video')], launchOf);
    assert.deepEqual(
      led.map(({ id }) => id),
      ['held:h1:first@pdf', 'held:h1:other'],
    );
  });
});

describe('a row refused for the files held', () => {
  const launches: Record<string, Launch> = {
    convert: {
      kind: 'choice',
      action: 'Convert',
      words: { doing: 'Converting', done: 'Converted' },
      choices: [
        {
          id: 'text',
          title: 'Convert to Text',
          values: {},
          refuses: ({ ext }) => (ext === 'scan' ? 'It has no text.' : null),
        },
      ],
    },
  };
  const launchOf = (toolId: string) => launches[toolId];
  const row: HeldRow = {
    id: heldRowId('h1', 'convert:text'),
    toolId: 'convert',
    choice: 'text',
    title: 'Convert to Text',
    detail: 'quality 80',
    section: 'now',
    does: 'run',
    last: true,
  };
  const scan: HeldFacts = {
    name: 'a.scan',
    ext: 'scan',
    kind: 'pdf',
    count: 1,
  };

  test('isn’t selected to begin with, though it was done last', () => {
    const [refused] = dimRows([row], [scan], launchOf);
    assert.deepEqual(refused.blocked, { reason: 'It has no text.' });
    assert.equal(refused.last, undefined);
    // One that can still be done keeps it.
    const [kept] = dimRows([row], [{ ...scan, ext: 'pdf' }], launchOf);
    assert.equal(kept.last, true);
  });

  test('shows its tool’s other choices, not kept for typing', () => {
    const more: Launch = {
      ...launches.convert,
      choices: [
        ...(launches.convert.choices ?? []),
        { id: 'archive', title: 'Convert to Archive', values: {} },
      ],
    };
    const typed = (id: string, toolId: string): HeldRow => ({
      ...row,
      id: heldRowId('h1', `${toolId}:${id}`),
      toolId,
      choice: id,
      last: undefined,
      typed: true,
    });
    const rows = [
      { ...row, typed: true as const },
      typed('archive', 'convert'),
      typed('archive', 'other'),
    ];
    const [text, archive, other] = dimRows(rows, [scan], () => more);
    // The one refused says why, and the one left is what can still be
    // done; a tool where nothing was refused waits for typing as before.
    assert.deepEqual([text.typed, archive.typed], [undefined, undefined]);
    assert.ok(text.blocked);
    assert.equal(archive.blocked, undefined);
    assert.equal(other.typed, true);
    // A tool refused whole shows nothing more.
    const whole: Launch = { ...more, refuses: () => 'Not a PDF.' };
    const [, kept] = dimRows(rows.slice(0, 2), [scan], () => whole);
    assert.equal(kept.typed, true);
    // Nor does one whose every choice is refused, nor one with choices
    // that would only change nothing.
    const none: Launch = {
      ...more,
      choices: (more.choices ?? []).map((choice) => ({
        ...choice,
        refuses: () => 'It has no text.',
      })),
    };
    const [, alone] = dimRows(rows.slice(0, 2), [scan], () => none);
    assert.equal(alone.typed, true);
    const pointless: Launch = {
      ...more,
      choices: (more.choices ?? []).map((choice) =>
        choice.id === 'text'
          ? {
              id: 'text',
              title: 'Convert to Text',
              values: {},
              pointless: () => 'Already text',
            }
          : choice,
      ),
    };
    const [same, after] = dimRows(rows.slice(0, 2), [scan], () => pointless);
    assert.ok(same.blocked);
    assert.equal(after.typed, true);
    const elsewhere = dimRows(rows, [{ ...scan, ext: 'pdf' }], () => more);
    assert.deepEqual(
      elsewhere.map((one) => one.typed),
      [true, true, true],
    );
  });

  test('says why in the row, and offers neither to run nor to open', () => {
    const [refused] = dimRows([row], [scan], launchOf);
    const item = heldItem(refused);
    assert.equal(item.subtitle, 'It has no text.');
    assert.equal(item.dimmed, 'It has no text.');
    assert.equal(item.does, undefined);
    assert.deepEqual(heldStep(refused, 'do'), {
      step: 'say',
      note: 'It has no text.',
    });
  });

  test('one dimmed with a fix still says what ↵ does, and its detail', () => {
    const toolkit = heldItem({
      ...row,
      does: 'open',
      blocked: {
        reason: 'Needs the Documents toolkit',
        fix: 'install-toolkit',
      },
    });
    assert.equal(toolkit.does, 'open');
    assert.equal(toolkit.subtitle, 'quality 80');
    const mac = heldItem({
      ...row,
      does: 'open',
      blocked: {
        reason: 'Needs macOS 26',
        fix: 'open',
        mac: true,
        short: 'macOS 26',
      },
    });
    assert.equal(mac.does, 'open');
    assert.equal(mac.subtitle, 'macOS 26');
  });
});
