import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  affinityKeys,
  bump,
  AFFINITY_HALF_LIFE,
} from '../../shared/launcher/frecency';
import {
  matchScore,
  normalize,
  rank,
  type RankContext,
  suggest,
  warmMatcher,
} from '../../shared/launcher/rank';
import { squash } from '../../shared/launcher/normalize';
import { LauncherStore } from '../../src/launcher/store';
import { allItems, appItems } from './launcherItems';
import type { LauncherItem } from '../../shared/launcher/types';

const tool = (title: string, keywords?: string[]): LauncherItem => ({
  id: `tool:${title.toLowerCase().replace(/ /g, '-')}`,
  source: 'tool',
  title,
  keywords,
  actions: ['open'],
});

const titles = (items: LauncherItem[]) => items.map((item) => item.title);

describe('normalize', () => {
  test('lower-cases, strips accents, trims and collapses spaces', () => {
    assert.equal(normalize('  Résumé   Ñandú\tGIF  '), 'resume nandu gif');
  });
});

describe('matchScore', () => {
  test('title starts with the query: 1.0', () => {
    assert.equal(matchScore('trim', tool('Trim Video')), 1);
  });

  test('a later word starts with the query: 0.92', () => {
    assert.equal(matchScore('vid', tool('Trim Video')), 0.92);
    // The query may run on across words.
    assert.equal(matchScore('to gif', tool('Video to GIF')), 0.92);
  });

  test('the query matches the initials: 0.9', () => {
    assert.equal(matchScore('cv', tool('Convert Video')), 0.9);
    assert.equal(matchScore('vtg', tool('Video to GIF')), 0.9);
    // Spaces in the query don't stop an initials match.
    assert.equal(matchScore('v t g', tool('Video to GIF')), 0.9);
  });

  test('a keyword starts with the query: 0.85', () => {
    assert.equal(
      matchScore('shor', tool('Trim Video', ['cut', 'shorten'])),
      0.85,
    );
  });

  test('a keyword typed whole: 0.91, above initials', () => {
    const downloads = tool('Downloads', ['dl', 'download']);
    assert.equal(matchScore('dl', downloads), 0.91);
    assert.equal(matchScore('DL', downloads), 0.91);
    // Above initials, below a later word of a title that starts with it.
    assert.ok(matchScore('dl', downloads) > matchScore('dl', tool('Do Lots')));
    assert.ok(
      matchScore('trash', tool('Clear Out', ['trash'])) <
        matchScore('trash', tool('Empty Trash')),
    );
    // Run together or spaced out, it is the same keyword.
    const appearance = tool('Appearance', ['dark mode']);
    assert.equal(matchScore('darkmode', appearance), 0.91);
    assert.equal(matchScore('dark  mode', appearance), 0.91);
    // A keyword of no letters is typed as it is.
    assert.equal(matchScore('~', tool('Home', ['~'])), 0.91);
  });

  test('the title contains the query: 0.7', () => {
    assert.equal(matchScore('ide', tool('Trim Video')), 0.7);
  });

  test('a keyword contains the query: 0.6', () => {
    assert.equal(matchScore('ort', tool('Trim Video', ['shorten'])), 0.6);
  });

  test('no match: 0', () => {
    assert.equal(matchScore('zip', tool('Trim Video', ['cut'])), 0);
  });

  test('the best rule wins', () => {
    // "vi" is a keyword prefix (0.85) and a word prefix (0.92).
    assert.equal(matchScore('vi', tool('Trim Video', ['visual'])), 0.92);
  });

  test('case and accents are ignored on both sides', () => {
    assert.equal(matchScore('resume', tool('Résumé Builder')), 1);
    assert.equal(matchScore('RÉSUMÉ', tool('resume builder')), 1);
  });

  test('an empty or blank query scores 0', () => {
    assert.equal(matchScore('   ', tool('Trim Video')), 0);
  });
});

describe('rank', () => {
  const items = [
    tool('Trim Video', ['cut']),
    tool('Video to GIF'),
    tool('Convert Video'),
    tool('Extract Audio'),
    tool('Trim Audio', ['cut']),
  ];

  test('best score first, non-matches dropped', () => {
    assert.deepEqual(titles(rank('vid', items)), [
      'Video to GIF', // 1.0
      'Convert Video', // 0.92
      'Trim Video', // 0.92
    ]);
  });

  test('a fuzzy match counts only where it starts a word', () => {
    // Letters left out are forgiven at the start of a word...
    assert.deepEqual(titles(rank('trnscribe', [tool('Transcribe')])), [
      'Transcribe',
    ]);
    // ...but not letters picked out from the middle of one onwards:
    // "comp" is in "extraCt audiO as MP3" only so.
    assert.deepEqual(
      titles(rank('comp', [tool('Extract Audio as MP3'), tool('Compress')])),
      ['Compress'],
    );
  });

  test('equal scores are ordered by title', () => {
    assert.deepEqual(titles(rank('trim', items)), ['Trim Audio', 'Trim Video']);
    assert.deepEqual(titles(rank('cut', items)), ['Trim Audio', 'Trim Video']);
  });

  test('accents: "resume" finds "Résumé"', () => {
    assert.deepEqual(titles(rank('resume', [tool('Résumé'), tool('Trim')])), [
      'Résumé',
    ]);
  });

  test('an empty query gives no results', () => {
    assert.deepEqual(rank('', items), []);
    assert.deepEqual(rank('   ', items), []);
  });

  test('at most `limit` results, 8 by default', () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      tool(`Tool ${String(i).padStart(2, '0')}`),
    );
    assert.equal(rank('tool', many).length, 8);
    assert.deepEqual(titles(rank('tool', many, undefined, 2)), [
      'Tool 00',
      'Tool 01',
    ]);
  });

  test("doesn't change the list it was given", () => {
    const before = titles(items);
    rank('video', items);
    assert.deepEqual(titles(items), before);
  });
});

type Use = { id: string; query: string; times: number; daysAgo: number };
type Case = { query: string; expectTop: string[]; expectNone?: boolean };
type Learnt = Case & { about: string; uses: Use[] };

const golden = JSON.parse(
  readFileSync(path.join(__dirname, 'fixtures', 'ranking.json'), 'utf8'),
) as { cases: Case[]; learnt: Learnt[] };

const DAY = 24 * 60 * 60 * 1000;
const now = Date.UTC(2026, 10, 30, 12);

/** What the launcher would have learnt from `uses`, replayed with bump. */
function learntFrom(uses: Use[]): RankContext {
  const context: RankContext = { frecency: {}, affinity: {}, now };
  for (const use of uses) {
    const at = now - use.daysAgo * DAY;
    for (let i = 0; i < use.times; i++) {
      context.frecency[use.id] = bump(context.frecency[use.id], at);
      for (const key of affinityKeys(use.query)) {
        const table = (context.affinity[key] ??= {});
        table[use.id] = bump(table[use.id], at, 1, AFFINITY_HALF_LIFE);
      }
    }
  }
  return context;
}

const ids = (items: { id: string }[]) => items.map((item) => item.id);

describe('golden ranking, nothing learnt', () => {
  for (const { query, expectTop, expectNone } of golden.cases) {
    test(`"${query}"`, () => {
      const top = ids(rank(query, [...allItems, ...appItems]));
      if (expectNone) assert.deepEqual(top, []);
      else assert.deepEqual(top.slice(0, expectTop.length), expectTop);
    });
  }
});

describe('golden ranking, after use', () => {
  for (const { about, uses, query, expectTop } of golden.learnt) {
    test(about, () => {
      const top = ids(rank(query, allItems, learntFrom(uses)));
      assert.deepEqual(top.slice(0, expectTop.length), expectTop);
    });
  }
});

test('each kind of Office file, searched for alone, finds Convert to PDF', () => {
  for (const query of [
    'spreadsheet',
    'excel',
    'word',
    'powerpoint',
    'docx',
    'xlsx',
    'pptx',
  ]) {
    const found = ids(rank(query, [...allItems, ...appItems]));
    assert.ok(found.includes('tool:convert-to-pdf'), query);
  }
});

test('using Compress PDF three times makes "comp" put it first', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'launcher-rank-'));
  try {
    const store = new LauncherStore(path.join(dir, 'launcher.json'), () => now);
    assert.equal(ids(rank('comp', allItems))[0], 'tool:compress-images');
    for (let i = 0; i < 3; i++) store.recordUse('tool:compress-pdf', 'comp', 1);
    const { frecency, affinity } = store.snapshot();
    assert.equal(
      ids(rank('comp', allItems, { frecency, affinity, now }))[0],
      'tool:compress-pdf',
    );
    store.flush();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('suggest', () => {
  const at = (daysAgo: number) => now - daysAgo * DAY;
  const titles = (items: { title: string }[]) => items.map((i) => i.title);

  test('nothing used yet: no suggestions (the page shows its defaults)', () => {
    assert.deepEqual(suggest(allItems, {}, now), []);
  });

  test('the items used most, by frecency now', () => {
    const frecency = {
      'tool:trim-video': bump(bump(undefined, at(1)), at(1)), // 2, a day ago
      'tool:video-to-gif': bump(undefined, at(0)), // 1, today
      'command:history': [8, at(28)] as [number, number], // 8 → 0.5
    };
    assert.deepEqual(titles(suggest(allItems, frecency, now)), [
      'Trim Video',
      'Video to GIF',
      'History',
    ]);
  });

  test('at most 8, and equal values by title', () => {
    const frecency = Object.fromEntries(
      allItems.slice(0, 12).map((item) => [item.id, [1, now]]),
    ) as Record<string, [number, number]>;
    const top = suggest(allItems, frecency, now);
    assert.equal(top.length, 8);
    const sorted = [...titles(top)].sort((a, b) => a.localeCompare(b));
    assert.deepEqual(titles(top), sorted);
  });

  test('ids no longer listed are skipped', () => {
    const frecency = {
      'tool:gone-tool': [5, now] as [number, number],
      'tool:mute-video': [1, now] as [number, number],
    };
    assert.deepEqual(titles(suggest(allItems, frecency, now)), ['Mute Video']);
  });
});

describe('words run together', () => {
  test('squash takes out what is between letters and digits', () => {
    assert.equal(squash(normalize('Wi-Fi  & Network 2.4')), 'wifinetwork24');
  });

  test('menubar finds Menu Bar as its start, wifi finds Wi-Fi', () => {
    assert.equal(matchScore('menubar', tool('Menu Bar')), 1);
    assert.equal(matchScore('wifi', tool('Wi-Fi')), 1);
    assert.equal(matchScore('wi fi', tool('WiFi Scanner')), 1);
  });

  test('from a later word, it scores as a later word does', () => {
    assert.equal(
      matchScore('menubar background', tool('Show menu bar background')),
      matchScore('menu bar background', tool('Show menu bar background')),
    );
  });

  test('a keyword run together counts as a keyword', () => {
    assert.equal(
      matchScore('darkmo', tool('Appearance', ['dark mode'])),
      matchScore('dark', tool('Appearance', ['dark mode'])),
    );
    assert.equal(
      matchScore('darkmode', tool('Appearance', ['dark mode'])),
      matchScore('dark mode', tool('Appearance', ['dark mode'])),
    );
  });

  test('only from the start of a word, and not for one letter', () => {
    assert.equal(matchScore('ubar', tool('Menu Bar')), 0);
    assert.equal(matchScore('nub', tool('Menu Bar')), 0);
    assert.equal(matchScore('enuba', tool('Menu Bar')), 0);
  });

  test('matched strictly too, as no letter is missing', () => {
    assert.deepEqual(
      titles(
        rank('menubar', [tool('Menu Bar'), tool('Members')], {
          frecency: {},
          affinity: {},
          strictness: 'strict',
          now: 0,
        }),
      ),
      ['Menu Bar'],
    );
  });
});

describe('warmMatcher', () => {
  test('ranks as before once the matcher is made ready', () => {
    const queries = ['s', 'sa', 'cv', 'resume', 'zzqx'];
    const before = queries.map((query) => rank(query, allItems, undefined, 50));
    warmMatcher();
    assert.deepEqual(
      queries.map((query) => rank(query, allItems, undefined, 50)),
      before,
    );
  });
});
