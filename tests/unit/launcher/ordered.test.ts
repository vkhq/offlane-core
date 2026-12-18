// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's search answered in order: for each fixture, the core's
// answer is what the Electron launcher's page assembles from the same
// answers of the service (pageSearch.ts, a copy of the page's own code), in
// sections, notes, aliases, footers and what ⌘↵ runs. Then the parts that
// aren't the page's: files coming later, ⌘K's filter, and a view's rows.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { ExternalToolId } from '../../../shared/externalTools';
import { COMMAND_MARKS } from '../../../shared/launcher/commandMarks';
import { ITEM_ACTIONS } from '../../../shared/launcher/commands';
import { SEARCH_FILES_ID } from '../../../shared/launcher/fallbacks';
import { heldItem, type HeldState } from '../../../shared/launcher/held';
import type { Strictness } from '../../../shared/launcher/rank';
import type {
  ActionDescriptor,
  LauncherItem,
  ScoredItem,
} from '../../../shared/launcher/types';
import {
  filterActions,
  footerOf,
  NO_CONTEXT,
  type OrderedInput,
  orderedAnswer,
  type ShowContext,
  type ToolFacts,
  toolRows,
  withRowKeys,
} from '../../../src/launcher/ordered';
import { type PageInput, type PageTool, pageSearch } from './pageSearch';

const NOW = Date.UTC(2026, 11, 4, 12);
const DAY = 24 * 60 * 60 * 1000;

const GROUPS = [
  { id: 'video', name: 'Video' },
  { id: 'audio', name: 'Audio' },
  { id: 'images', name: 'Images' },
];

const TOOLS: ToolFacts[] = [
  {
    id: 'compress-video',
    name: 'Compress Video',
    group: 'video',
    keywords: ['smaller', 'shrink'],
    description: 'Makes a video smaller.',
    featured: true,
  },
  {
    id: 'trim-video',
    name: 'Trim Video',
    group: 'video',
    keywords: ['cut'],
    description: 'Cuts a video’s start and end.',
  },
  {
    id: 'video-to-gif',
    name: 'Video to GIF',
    group: 'video',
    keywords: ['animation'],
    description: 'Makes a GIF.',
    featured: true,
  },
  {
    id: 'extract-audio',
    name: 'Extract Audio',
    group: 'audio',
    keywords: ['mp3', 'sound'],
    description: 'Takes the sound out of a video.',
  },
  {
    id: 'download-video',
    name: 'Download Video',
    group: 'video',
    keywords: ['youtube'],
    description: 'Downloads a video.',
    enabledBy: 'ytdlp',
  },
  {
    id: 'convert-images',
    name: 'Convert Images',
    group: 'images',
    keywords: ['png', 'jpg'],
    description: 'Changes pictures’ format.',
  },
];

/** The same tools as the page's catalogue makes them. */
const PAGE_TOOLS: PageTool[] = TOOLS.map((tool) => ({
  item: {
    id: `tool:${tool.id}`,
    source: 'tool',
    title: tool.name,
    subtitle: GROUPS.find(({ id }) => id === tool.group)?.name ?? tool.group,
    keywords: tool.keywords ? [...tool.keywords] : undefined,
    description: tool.description,
    actions: [...ITEM_ACTIONS.tool],
  },
  manifest: {
    id: tool.id,
    featured: tool.featured,
    ...(tool.enabledBy && { enabledBy: tool.enabledBy }),
  },
}));

const app = (name: string, score: number): ScoredItem => ({
  item: {
    id: `app:/Applications/${name}.app`,
    source: 'app',
    title: name,
    subtitle: 'Applications',
    icon: { type: 'cached', key: `/Applications/${name}.app` },
    actions: ['open', 'reveal', 'copy-path'],
  },
  score,
});

const file = (name: string, folder = false): LauncherItem => ({
  id: `file:/Users/someone/Documents/${name}`,
  source: 'file',
  title: name,
  subtitle: '~/Documents',
  ...(folder ? { folder: true } : { kind: 'pdf' }),
  actions: ['open', 'reveal', 'quick-look', 'copy-file', 'copy-path'],
});

const output = (name: string): LauncherItem => ({
  id: `output:/Users/someone/Movies/Offlane/${name}`,
  source: 'output',
  title: name,
  kind: 'video',
  actions: ['open', 'reveal', 'quick-look', 'copy-file'],
});

const finishedRun: LauncherItem = {
  id: 'run:r1',
  source: 'run',
  title: 'Compressed holiday.mov',
  fresh: true,
  actions: ['open', 'reveal', 'hold', 'copy-file'],
};

const clip: LauncherItem = {
  id: 'clip:c1',
  source: 'clip',
  title: 'hello there',
  clip: 'text',
  actions: ['paste-clip', 'copy-clip', 'pin', 'delete-clip'],
};

/** What is the same in every fixture unless it says otherwise. */
interface Fixture {
  query: string;
  enabledExternal?: ExternalToolId[];
  ready?: string[];
  cantRun?: OrderedInput['state']['cantRun'];
  frecency?: OrderedInput['state']['frecency'];
  affinity?: OrderedInput['state']['affinity'];
  aliases?: Record<string, string>;
  quicklinks?: OrderedInput['state']['quicklinks'];
  clipboardHistory?: boolean;
  pins?: OrderedInput['state']['pins'];
  hints?: OrderedInput['state']['hints'];
  returnOnFile?: 'open' | 'actions';
  shown?: Partial<ShowContext>;
  main?: OrderedInput['main'];
  files?: OrderedInput['files'];
  held?: HeldState | null;
  typed?: OrderedInput['typed'];
  calc?: OrderedInput['calc'];
}

const toolAction = (toolId: string) =>
  ({ 'compress-video': 'Compress' })[toolId];

function inputs(fixture: Fixture): { core: OrderedInput; page: PageInput } {
  const shown = { ...NO_CONTEXT, ...fixture.shown };
  const state: OrderedInput['state'] = {
    enabledExternal: fixture.enabledExternal ?? [],
    ready: fixture.ready ?? [
      'compress-video',
      'trim-video',
      'video-to-gif',
      'extract-audio',
      'download-video',
    ],
    cantRun: fixture.cantRun ?? {},
    frecency: fixture.frecency ?? {},
    affinity: fixture.affinity ?? {},
    aliases: fixture.aliases ?? {},
    quicklinks: fixture.quicklinks ?? [],
    locale: 'en-GB',
    numbers: { decimal: '.', group: ',', locale: 'en-GB' },
    clipboardHistory: fixture.clipboardHistory ?? false,
    pins: fixture.pins ?? { pinned: [], hidden: [] },
    returnOnFile: fixture.returnOnFile ?? 'open',
    hints: fixture.hints ?? [],
  };
  const main = fixture.main ?? { items: [] };
  const files = fixture.files ?? { items: [], done: true };
  const core: OrderedInput = {
    query: fixture.query,
    now: NOW,
    state,
    tools: toolRows(TOOLS, GROUPS),
    main,
    files,
    shown,
    held: fixture.held ?? null,
    typed: fixture.typed ?? null,
    toolAction,
    calc: fixture.calc ?? null,
  };
  const page: PageInput = {
    query: fixture.query,
    now: NOW,
    tools: PAGE_TOOLS,
    toolAction,
    enabledExternal: state.enabledExternal,
    readyTools: new Set(state.ready),
    cantRunTools: state.cantRun,
    learnt: {
      frecency: state.frecency,
      affinity: state.affinity,
      aliases: state.aliases,
    },
    quicklinks: state.quicklinks,
    locale: state.locale,
    numbers: state.numbers,
    clipboardOn: state.clipboardHistory,
    pinState: state.pins,
    hints: state.hints,
    justNow: shown.justNow,
    returnOnFile: state.returnOnFile,
    copiedHost: shown.clipboardHost,
    frontApp: shown.frontApp,
    finder: shown.finder,
    copied: shown.copied,
    attached: fixture.held ?? null,
    typedNow: fixture.typed
      ? { rows: [...fixture.typed.rows], note: fixture.typed.note }
      : null,
    refused: shown.refused,
    jobs: shown.running ? [{}] : [],
    finished: [...shown.finished],
    calc: fixture.calc ?? null,
    fromMain: [...main.items],
    outputs: [...(main.outputs ?? [])],
    clips: [...(main.clips ?? [])],
    files: { ...files, items: [...files.items] },
  };
  return { core, page };
}

const youtube = {
  id: 'q1',
  name: 'Search YouTube',
  alias: 'yt',
  arguments: [{ name: 'query' }],
  icon: 'globe' as const,
};

const held: HeldState = {
  id: 'h1',
  what: 'files',
  origin: 'finder',
  label: 'holiday.mov',
  kind: 'video',
  count: 1,
  rows: [
    {
      id: 'held:h1:compress-video',
      toolId: 'compress-video',
      title: 'Compress Video',
      detail: 'quality 80',
      section: 'now',
      does: 'run',
      last: true,
    },
    {
      id: 'held:h1:trim-video',
      toolId: 'trim-video',
      title: 'Trim Video',
      section: 'adjust',
      does: 'open',
    },
    {
      id: 'held:h1:file-reveal',
      file: 'reveal',
      title: 'Reveal in Finder',
      section: 'file',
      does: 'run',
    },
  ],
  note: 'Image tools aren’t ready yet.',
};

/** The fixtures, by what each shows. */
const FIXTURES: Record<string, Fixture> = {
  'the empty launcher: suggestions, commands, hints': {
    query: '',
    frecency: {
      'tool:trim-video': [3, NOW - DAY],
      'command:history': [1, NOW - 2 * DAY],
    },
    main: {
      items: [app('Safari', 0.9), app('Mail', 0.4)],
      outputs: [output('holiday-small.mp4')],
    },
    hints: ['drop', 'paste'],
  },
  'the empty launcher with what was noticed as it showed': {
    query: '',
    main: { items: [app('Safari', 0.9)], outputs: [output('a.mp4')] },
    enabledExternal: ['ytdlp'],
    pins: { pinned: ['command:settings', 'tool:video-to-gif'], hidden: [] },
    hints: ['finder'],
    shown: {
      clipboardHost: 'youtube.com',
      copied: 'files',
      finder: 'refused',
      justNow: {
        id: 'recent:shot',
        source: 'file',
        title: 'Screenshot.png',
        kind: 'image',
        actions: ['open', 'reveal'],
      },
      finished: [finishedRun],
      refused: 'Offlane isn’t allowed to control System Events.',
      frontApp: 'Notes',
    },
  },
  'the empty launcher, apps used most giving way to tools': {
    query: '',
    main: {
      items: [
        app('Safari', 0.9),
        app('Mail', 0.8),
        app('Notes', 0.7),
        app('Music', 0.6),
        app('Maps', 0.5),
        app('Photos', 0.4),
      ],
    },
  },
  'apps, merged with tools by score': {
    query: 'saf',
    main: { items: [app('Safari', 1.2), app('Safe Exam', 0.6)] },
    files: { items: [], done: true },
  },
  'a tool before an app named as surely': {
    query: 'compress',
    main: { items: [app('Compressor', 0.4)] },
    files: { items: [], done: true },
  },
  'apps first among weaker matches, above a tool that matches better': {
    query: 'ompress',
    main: { items: [app('Compressor', 0.4)] },
    files: { items: [], done: true },
  },
  'an alias typed whole comes first': {
    query: 'cv',
    aliases: { 'tool:compress-video': 'cv', 'app:/Applications/Mail.app': 'm' },
    main: { items: [app('Calvados', 0.3)] },
  },
  'commands, and one hidden': {
    query: 'histo',
    pins: { pinned: [], hidden: ['command:history'] },
    clipboardHistory: true,
  },
  'a quicklink by its alias, filled in': {
    query: 'yt cats',
    quicklinks: [youtube],
  },
  'the calculator': {
    query: '2+2',
    calc: { result: '4', copy: '4', expression: '2 + 2' },
  },
  'a timer': { query: 'timer 25m' },
  'files still coming': {
    query: 'f report',
    files: { items: [file('report.pdf')], done: false },
  },
  'files found, with more than fit, and ↵ set to show what can be done': {
    query: 'f report',
    returnOnFile: 'actions',
    files: {
      items: [
        file('report.pdf'),
        file('Reports', true),
        file('report 2.pdf'),
        file('report 3.pdf'),
        file('report 4.pdf'),
        file('report 5.pdf'),
      ],
      done: true,
    },
  },
  'nothing found': { query: 'zzqxv', files: { items: [], done: true } },
  'files found, typed in main search': {
    query: 'report',
    files: { items: [file('report.pdf')], done: false },
  },
  'files that can’t be searched': {
    query: 'f zzqxv',
    files: { items: [], done: true, note: 'Spotlight indexing is off.' },
  },
  'only files, with too little typed': {
    query: 'f a',
    files: { items: [], done: true },
  },
  'only outputs': {
    query: 'o gif',
    main: { items: [], outputs: [output('cat.gif')] },
  },
  'only clipboard history, pasted into the app in front': {
    query: 'c hello',
    clipboardHistory: true,
    main: { items: [], clips: [clip] },
    shown: { frontApp: 'Notes' },
  },
  'a tool this Mac can’t run, dimmed': {
    query: 'extract',
    cantRun: {
      'extract-audio': { words: 'Needs macOS 26', short: 'Needs macOS 26' },
    },
  },
  'what is held': { query: '', held },
  'what is held, searched': { query: 'trim', held },
  'what is held, with settings typed': {
    query: 'x2',
    held,
    typed: {
      rows: [
        {
          item: {
            id: 'held:h1:speed-video',
            source: 'held',
            title: 'Speed Up 2×',
            does: 'run',
            actions: ['do', 'adjust'],
          },
        },
      ],
      note: 'Read as a speed.',
    },
  },
  'what is held, matching nothing': { query: 'zzqxv', held },
};

describe('the search answered in order', () => {
  for (const [name, fixture] of Object.entries(FIXTURES)) {
    test(`is what the page shows: ${name}`, () => {
      const { core, page } = inputs(fixture);
      const answer = orderedAnswer(core);
      const shown = pageSearch(page);
      assert.deepEqual(answer.sections, shown.sections);
      assert.deepEqual(answer.notes, shown.notes);
      assert.deepEqual(answer.aliases, shown.aliases);
      assert.deepEqual(answer.footers, shown.footers);
      assert.deepEqual(answer.secondary, shown.secondary);
    });
  }

  test('the fixtures show what they are named for', () => {
    const headings = (fixture: Fixture) =>
      orderedAnswer(inputs(fixture).core).sections.map(
        ({ heading }) => heading,
      );
    assert.deepEqual(
      headings(FIXTURES['the empty launcher: suggestions, commands, hints']),
      ['Suggestions', 'Commands', 'Getting Started'],
    );
    assert.deepEqual(
      headings(
        FIXTURES['the empty launcher with what was noticed as it showed'],
      ),
      [
        'Just Finished',
        'Permission Needed',
        'Clipboard',
        'Finder Selection',
        'Just Now',
        'Pinned',
        'Suggestions',
        'Commands',
      ],
    );
    const sources = (name: string) =>
      orderedAnswer(inputs(FIXTURES[name]).core)
        .sections.find(({ heading }) => heading === 'Results')
        ?.items.slice(0, 2)
        .map(({ source }) => source);
    assert.deepEqual(sources('a tool before an app named as surely'), [
      'tool',
      'app',
    ]);
    assert.deepEqual(
      sources(
        'apps first among weaker matches, above a tool that matches better',
      ),
      ['app', 'tool'],
    );
    // The person's scripts that take what was typed come after the rows
    // every search ends with, and say what ↵ does to them.
    const plain = inputs(FIXTURES['the calculator']).core;
    const taker: LauncherItem = {
      id: `fallback:script:${'ab'.repeat(16)}`,
      source: 'fallback',
      title: 'Take',
      subtitle: 'Script',
      actions: ['open'],
    };
    const typed = orderedAnswer({
      ...plain,
      main: { ...plain.main, fallbacks: [taker] },
    });
    const last = typed.sections.at(-1);
    assert.match(last?.heading ?? '', /^Use “/);
    assert.equal(last?.items.at(-1)?.id, taker.id);
    assert.equal(last?.items[0].id, 'fallback:files');
    assert.equal(
      last?.items.length,
      (orderedAnswer(plain).sections.at(-1)?.items.length ?? 0) + 1,
    );
    const calc = orderedAnswer(inputs(FIXTURES['the calculator']).core);
    assert.equal(calc.sections[0].heading, 'Calculator');
    assert.equal(calc.secondary['calc:answer'], 'copy-expression');
    const alias = orderedAnswer(
      inputs(FIXTURES['an alias typed whole comes first']).core,
    );
    assert.equal(alias.sections[0].items[0].id, 'tool:compress-video');
    assert.deepEqual(alias.aliases, { 'tool:compress-video': 'cv' });
    const link = orderedAnswer(
      inputs(FIXTURES['a quicklink by its alias, filled in']).core,
    );
    assert.equal(link.sections[0].items[0].id, 'quicklink:q1');
    assert.equal(link.sections[0].items[0].subtitle, 'cats');
    const hidden = orderedAnswer(
      inputs(FIXTURES['commands, and one hidden']).core,
    );
    assert.ok(
      hidden.sections.every(({ items }) =>
        items.every(({ id }) => id !== 'command:history'),
      ),
    );
  });

  test('says what ↵, ⌘↵, ⇥ and ⌘K do for each row', () => {
    const files = orderedAnswer(
      inputs(
        FIXTURES[
          'files found, with more than fit, and ↵ set to show what can be done'
        ],
      ).core,
    );
    assert.deepEqual(
      files.footers['file:/Users/someone/Documents/report.pdf'],
      [
        { label: 'Show What Can Be Done', keys: ['↵'] },
        { label: 'Reveal in Finder', keys: ['⌘', '↵'] },
        { label: 'Hold', keys: ['⇥'] },
        { label: 'Actions', keys: ['⌘', 'K'] },
      ],
    );
    // A folder isn't held, and its ↵ opens it whatever the setting.
    const folder = files.footers['file:/Users/someone/Documents/Reports'];
    assert.equal(
      folder.some(({ label }) => label === 'Hold'),
      false,
    );
    assert.notEqual(folder[0].label, 'Show What Can Be Done');
    // The files view lists every file found, folders among them.
    const shownFiles = files.sections.find(
      ({ heading }) => heading === 'Files',
    );
    assert.equal(shownFiles?.items.length, 6);
    const clips = orderedAnswer(
      inputs(FIXTURES['only clipboard history, pasted into the app in front'])
        .core,
    );
    assert.equal(clips.footers['clip:c1'][0].label, 'Paste into Notes');
    const heldRows = orderedAnswer(inputs(FIXTURES['what is held']).core);
    assert.equal(
      heldRows.footers['held:h1:compress-video'][0].label,
      'Compress',
    );
    assert.equal(heldRows.secondary['held:h1:compress-video'], 'adjust');
  });

  test('is done at once unless files are still being looked for, in the files view alone', () => {
    const done = (fixture: Fixture) => orderedAnswer(inputs(fixture).core).done;
    assert.equal(done(FIXTURES['files still coming']), false);
    assert.equal(
      done({ query: 'f report', files: { items: [], done: false } }),
      false,
    );
    // Main search never waits for files.
    assert.equal(
      done({ query: 'report', files: { items: [], done: false } }),
      true,
    );
    assert.equal(done({ query: '', files: { items: [], done: false } }), true);
    assert.equal(
      done({ query: 'a saf', files: { items: [], done: false } }),
      true,
    );
    assert.equal(
      done({ query: 'trim', held, files: { items: [], done: false } }),
      true,
    );
    // Nothing that matches: what else can be done with the text comes in
    // the first answer, Search in Files first, whatever files would say.
    const first = orderedAnswer(
      inputs({ query: 'zzqxv', files: { items: [], done: false } }).core,
    );
    assert.equal(first.done, true);
    assert.deepEqual(
      first.sections.map(({ heading }) => heading),
      ['Use “zzqxv” with…'],
    );
    assert.equal(first.sections[0].items[0].id, SEARCH_FILES_ID);
    assert.equal(first.sections[0].items[0].title, 'Search in Files');
    assert.deepEqual(first.notes, []);
  });

  test('main search lists no files, nor what files would say, and offers Search in Files first', () => {
    for (const files of [
      { items: [file('report.pdf')], done: true },
      { items: [file('report.pdf')], done: false },
      { items: [], done: true, note: 'Spotlight indexing is off.' },
    ]) {
      const answer = orderedAnswer(inputs({ query: 'report', files }).core);
      assert.ok(
        answer.sections.every(
          ({ heading, items }) =>
            heading !== 'Files' &&
            items.every(({ source }) => source !== 'file'),
        ),
      );
      assert.deepEqual(answer.notes, []);
      assert.equal(answer.done, true);
      assert.equal(answer.sections.at(-1)?.items[0].id, SEARCH_FILES_ID);
    }
    // Something matching doesn't take it away.
    const matched = orderedAnswer(inputs({ query: 'trim' }).core);
    assert.deepEqual(
      matched.sections.map(({ heading }) => heading),
      ['Results', 'Use “trim” with…'],
    );
    assert.equal(matched.sections[1].items[0].id, SEARCH_FILES_ID);
    // Nothing typed: none of these rows.
    const empty = orderedAnswer(inputs({ query: '' }).core);
    assert.ok(
      empty.sections.every(({ items }) =>
        items.every(({ id }) => id !== SEARCH_FILES_ID),
      ),
    );
  });
});

describe('the ⌘K panel’s filter', () => {
  const action = (
    id: ActionDescriptor['id'],
    title: string,
    group: ActionDescriptor['group'],
    keywords?: string[],
  ): ActionDescriptor =>
    ({ id, title, group, ...(keywords && { keywords }) }) as ActionDescriptor;
  const actions = [
    action('open', 'Open', 'main'),
    action('reveal', 'Reveal in Finder', 'file', ['finder', 'show']),
    action('copy-path', 'Copy Path', 'file'),
    action('trash', 'Move to Trash', 'danger'),
  ];

  test('nothing typed: every action, as given', () => {
    assert.deepEqual(filterActions(actions, ''), actions);
    assert.deepEqual(filterActions(actions, '  '), actions);
  });

  test('typed: those that match, best first, what can’t be undone last', () => {
    assert.deepEqual(
      filterActions(actions, 'finder').map(({ id }) => id),
      ['reveal'],
    );
    assert.deepEqual(
      filterActions(actions, 'mo').map(({ id }) => id),
      ['trash'],
    );
    assert.deepEqual(filterActions(actions, 'zzqx'), []);
  });
});

describe('a view’s rows', () => {
  const opened = { frontApp: null, returnOnFile: 'open' } as const;

  test('say what ⌘↵ runs on each that has something for it', () => {
    const sections = withRowKeys(
      [
        { title: 'Apps', items: [app('Safari', 1).item] },
        { items: [clip, { ...clip, id: 'clip:c2', actions: ['paste-clip'] }] },
        {
          items: [{ id: 'x', source: 'command', title: 'X', actions: ['run'] }],
        },
      ],
      opened,
    );
    assert.deepEqual(sections[0].secondary, {
      'app:/Applications/Safari.app': 'reveal',
    });
    assert.deepEqual(sections[1].secondary, { 'clip:c1': 'copy-clip' });
    assert.equal('secondary' in sections[2], false);
  });

  test('say in the footer what ↵, ⌘↵, ⇥ and ⌘K do, as the search’s rows do', () => {
    const rows = [clip, file('report.pdf'), file('Reports', true)];
    const context = { frontApp: 'Notes', returnOnFile: 'actions' } as const;
    const [section] = withRowKeys([{ items: rows }], context);
    // The same entries as the search's rows get for the same row.
    for (const row of rows) {
      assert.deepEqual(section.footers?.[row.id], footerOf(row, context));
    }
    assert.deepEqual(section.footers?.['clip:c1'], [
      { label: 'Paste into Notes', keys: ['↵'] },
      { label: 'Copy to Clipboard', keys: ['⌘', '↵'] },
      { label: 'Actions', keys: ['⌘', 'K'] },
    ]);
    assert.deepEqual(
      section.footers?.['file:/Users/someone/Documents/report.pdf'],
      [
        { label: 'Show What Can Be Done', keys: ['↵'] },
        { label: 'Reveal in Finder', keys: ['⌘', '↵'] },
        { label: 'Hold', keys: ['⇥'] },
        { label: 'Actions', keys: ['⌘', 'K'] },
      ],
    );
    // With no app in front, ↵ on a copy says what it does without one.
    const [alone] = withRowKeys([{ items: [clip] }], opened);
    assert.notEqual(alone.footers?.['clip:c1'][0].label, 'Paste into Notes');
  });

  test('a held row refused for the files says ↵ sees why, never runs', () => {
    const context = { frontApp: null, returnOnFile: 'open' } as const;
    const toolAction = () => 'Convert';
    const word = heldItem({
      id: 'held:h1:convert-pdf:word',
      toolId: 'convert-pdf',
      choice: 'word',
      title: 'Convert PDF to Word',
      section: 'now',
      does: 'run',
      blocked: { reason: 'Scan.pdf is a scan.' },
    });
    // Its tool's page offers its other choices, so it can be adjusted.
    assert.deepEqual(footerOf(word, { ...context, toolAction }), [
      { label: 'See Why', keys: ['↵'] },
      { label: 'Adjust', keys: ['⌘', '↵'] },
      { label: 'Actions', keys: ['⌘', 'K'] },
    ]);
    // A tool refused whole has nothing to adjust.
    const audio = heldItem({
      id: 'held:h1:extract-audio',
      toolId: 'extract-audio',
      title: 'Extract Audio',
      section: 'now',
      does: 'run',
      blocked: { reason: 'This video has no sound' },
    });
    assert.deepEqual(footerOf(audio, { ...context, toolAction }), [
      { label: 'See Why', keys: ['↵'] },
      { label: 'Actions', keys: ['⌘', 'K'] },
    ]);
    // One that can run still says its tool's word.
    const runs = heldItem({
      id: 'held:h1:convert-pdf:word',
      toolId: 'convert-pdf',
      choice: 'word',
      title: 'Convert PDF to Word',
      section: 'now',
      does: 'run',
    });
    assert.equal(
      footerOf(runs, { ...context, toolAction })[0].label,
      'Convert',
    );
  });

  test('a row with nothing to do has no footer, and a section with none says nothing', () => {
    const idle: LauncherItem = {
      id: 'note',
      source: 'command',
      title: 'Nothing',
      actions: [],
    };
    const [section] = withRowKeys([{ items: [idle] }], opened);
    assert.equal('footers' in section, false);
    assert.equal('secondary' in section, false);
    assert.deepEqual(section.items, [idle]);
  });
});

describe('Settings › Launcher’s later choices', () => {
  const answered = (fixture: Fixture, more: Partial<OrderedInput['state']>) => {
    const { core } = inputs(fixture);
    return orderedAnswer({ ...core, state: { ...core.state, ...more } });
  };
  const titlesUnder = (
    answer: ReturnType<typeof orderedAnswer>,
    start: string,
  ) =>
    answer.sections
      .find(({ heading }) => heading.startsWith(start))
      ?.items.map(({ title }) => title);

  test('Slim Start: nothing is listed until something is typed', () => {
    const slim = answered({ query: '' }, { slimStart: true });
    assert.deepEqual(slim, {
      done: true,
      sections: [],
      notes: [],
      aliases: {},
      footers: {},
      secondary: {},
      slim: true,
    });
    const typed = answered({ query: 'trim' }, { slimStart: true });
    assert.equal(typed.slim, undefined);
    assert.deepEqual(typed, orderedAnswer(inputs({ query: 'trim' }).core));
    // Off, the empty launcher lists what it always did.
    const usual = answered({ query: '' }, { slimStart: false });
    assert.equal(usual.slim, undefined);
    assert.ok(usual.sections.length > 0);
  });

  test('Slim Start gives way to what has to be seen', () => {
    const cases: Fixture[] = [
      { query: '', held },
      { query: '', shown: { running: true } },
      {
        query: '',
        shown: { refused: 'Offlane isn’t allowed to control Finder' },
      },
      {
        query: '',
        shown: {
          finished: [
            {
              id: 'run:r1',
              source: 'run',
              title: 'cat.gif',
              actions: ['open'],
            },
          ],
        },
      },
    ];
    for (const fixture of cases) {
      const answer = answered(fixture, { slimStart: true });
      assert.equal(answer.slim, undefined, JSON.stringify(fixture.shown));
      assert.deepEqual(answer, orderedAnswer(inputs(fixture).core));
    }
    // The first-run walkthrough is over the launcher: not slim under it.
    const walking = answered(
      { query: '' },
      {
        slimStart: true,
        walkthrough: {} as NonNullable<OrderedInput['state']['walkthrough']>,
      },
    );
    assert.equal(walking.slim, undefined);
  });

  test('the rows for whatever was typed are those chosen, in the order chosen', () => {
    const script: LauncherItem = {
      id: `fallback:script:${'a'.repeat(32)}`,
      source: 'fallback',
      title: 'Shout',
      actions: ['open'],
    };
    const fixture: Fixture = {
      query: 'zzqxv',
      main: { items: [], fallbacks: [script] },
      files: { items: [], done: true },
    };
    assert.deepEqual(titlesUnder(orderedAnswer(inputs(fixture).core), 'Use'), [
      'Search in Files',
      'Search Google',
      'Define Word',
      'Search DuckDuckGo',
      'Search YouTube',
      'Search Wikipedia',
      'Search Maps',
      'Shout',
    ]);
    const chosen = answered(fixture, {
      noMatchRows: {
        order: [script.id, 'fallback:wikipedia'],
        hidden: ['fallback:google', 'fallback:youtube', 'fallback:maps'],
      },
    });
    assert.deepEqual(titlesUnder(chosen, 'Use'), [
      'Shout',
      'Search Wikipedia',
      'Search in Files',
      'Define Word',
      'Search DuckDuckGo',
    ]);
    // Every row hidden: the section goes, and the search says it found
    // nothing.
    const none = answered(fixture, {
      noMatchRows: {
        order: [],
        hidden: [
          'fallback:files',
          'fallback:google',
          'fallback:define',
          'fallback:duckduckgo',
          'fallback:youtube',
          'fallback:wikipedia',
          'fallback:maps',
          script.id,
        ],
      },
    });
    assert.deepEqual(none.sections, []);
    assert.deepEqual(none.notes, [{ text: 'No results', kind: 'empty' }]);
  });

  test('what is typed is matched as strictly as chosen', () => {
    const results = (query: string, matchStrictness?: Strictness) =>
      titlesUnder(answered({ query }, { matchStrictness }), 'Results') ?? [];
    // A letter left out.
    assert.deepEqual(results('cmprs'), ['Compress Video']);
    assert.deepEqual(results('cmprs', 'strict'), []);
    // A slip of the finger.
    assert.deepEqual(results('comperss'), []);
    assert.deepEqual(results('comrpess', 'loose'), ['Compress Video']);
    // What a name starts with comes first each way; matched loosely, a
    // weaker match may trail it.
    for (const strictness of ['loose', 'default', 'strict'] as const) {
      assert.equal(results('trim', strictness)[0], 'Trim Video', strictness);
    }
    assert.deepEqual(results('trim', 'strict'), ['Trim Video']);
  });
});

describe('quicklinks by tag', () => {
  const tagged = (name: string, ...tags: string[]) => ({
    id: name.toLowerCase(),
    name,
    arguments: [],
    icon: 'globe' as const,
    tags,
  });
  const quicklinks = [
    tagged('Jira', 'work'),
    tagged('Wiki', 'Work', 'reading'),
    tagged('News', 'reading'),
    youtube,
  ];
  const found = (query: string) =>
    orderedAnswer(inputs({ query, quicklinks }).core).sections.map(
      ({ heading, items }) => [heading, items.map(({ title }) => title)],
    );

  test('#tag lists those tagged so, and nothing else', () => {
    assert.deepEqual(found('#work'), [['Quicklinks', ['Jira', 'Wiki']]]);
    assert.deepEqual(found('#READ'), [['Quicklinks', ['News', 'Wiki']]]);
    assert.deepEqual(found('#'), [['Quicklinks', ['Jira', 'News', 'Wiki']]]);
  });

  test('what follows the tag narrows them', () => {
    assert.deepEqual(found('#work wik'), [['Quicklinks', ['Wiki']]]);
  });

  test('a tag nothing has is searched like anything else', () => {
    assert.equal(
      found('#nothing').some(([heading]) => heading === 'Quicklinks'),
      false,
    );
  });
});

describe('the row selected as the panel shows', () => {
  const seenRun: LauncherItem = {
    id: 'run:r0',
    source: 'run',
    title: 'Muted clip.mov',
    actions: ['open', 'reveal', 'hold', 'copy-file'],
  };
  const selected = (fixture: Fixture) =>
    orderedAnswer(inputs(fixture).core).selected;
  const main = { items: [app('Safari', 0.9)] };

  test('with nothing typed, the newest run that ended since it last showed', () => {
    assert.equal(
      selected({
        query: '',
        main,
        shown: { finished: [finishedRun, seenRun] },
      }),
      'run:r1',
    );
  });

  test('without one, as it always was', () => {
    assert.equal(selected({ query: '', main }), undefined);
    // Rows seen in an earlier show don't take it again: the first row that
    // isn't one does.
    assert.equal(
      selected({ query: '', main, shown: { finished: [seenRun] } }),
      'app:/Applications/Safari.app',
    );
  });

  test('not while something is typed or held', () => {
    const shown = { finished: [finishedRun] };
    assert.equal(selected({ query: 'saf', main, shown }), undefined);
    assert.equal(selected({ query: '', main, shown, held }), undefined);
  });

  const command = (id: string, score: number): ScoredItem => ({
    item: { id, source: 'command', title: id, actions: ['run'] },
    score,
  });
  const capture = command('command:capture-area', 0.99);
  const acting = [
    capture,
    command('command:record-screen', 0.98),
    command('command:system-sleep-displays', 0.97),
    command('command:window-left-half', 0.96),
    command('command:mute-microphones', 0.95),
    {
      item: {
        id: 'script:/Users/someone/Scripts/tidy.sh',
        source: 'script' as const,
        title: 'Tidy',
        actions: ['run' as const],
      },
      score: 0.94,
    },
  ];
  const answerOf = (fixture: Fixture) => orderedAnswer(inputs(fixture).core);
  const rowsOf = (fixture: Fixture) =>
    answerOf(fixture).sections.flatMap(({ items }) =>
      items.map(({ id }) => id),
    );

  test('with nothing typed, only a row that opens or shows something', () => {
    const fixture = {
      query: '',
      main: { items: [...acting, app('Safari', 0.9)] },
    };
    // The suggestions keep their order: the capture is still first.
    const rows = rowsOf(fixture);
    assert.equal(rows[0], 'command:capture-area');
    const at = rows.indexOf(selected(fixture) ?? '');
    assert.ok(at > 0);
    // Every row above the one selected is one that acts.
    const ids = new Set(acting.map(({ item }) => item.id));
    assert.ok(rows.slice(0, at).every((id) => ids.has(id)));
    assert.equal(ids.has(rows[at]), false);
  });

  test('a command that opens a view may be selected first', () => {
    const fixture = {
      query: '',
      main: {
        items: [capture, command('command:clipboard-history', 0.98)],
      },
    };
    assert.deepEqual(rowsOf(fixture).slice(0, 2), [
      'command:capture-area',
      'command:clipboard-history',
    ]);
    assert.equal(selected(fixture), 'command:clipboard-history');
  });

  test('after a run ends, its row; once seen, past it and the capture', () => {
    const items = [capture, app('Safari', 0.9)];
    assert.equal(
      selected({
        query: '',
        main: { items },
        shown: { finished: [finishedRun, seenRun] },
      }),
      'run:r1',
    );
    const fixture = {
      query: '',
      main: { items },
      shown: { finished: [seenRun] },
    };
    assert.deepEqual(rowsOf(fixture).slice(0, 3), [
      'run:r0',
      'command:capture-area',
      'app:/Applications/Safari.app',
    ]);
    assert.equal(selected(fixture), 'app:/Applications/Safari.app');
  });

  test('when the selected row is hidden, the next by the same rule', () => {
    const items = [capture, app('Safari', 0.9), app('Notes', 0.8)];
    assert.equal(
      selected({ query: '', main: { items } }),
      'app:/Applications/Safari.app',
    );
    // Safari hidden: the capture moves up past where it was, and is still
    // passed over.
    const hidden = {
      query: '',
      main: { items },
      pins: { pinned: [], hidden: ['app:/Applications/Safari.app'] },
    };
    assert.equal(rowsOf(hidden)[0], 'command:capture-area');
    assert.equal(selected(hidden), 'app:/Applications/Notes.app');
  });

  test('ranked again, a capture that comes to the top is passed over', () => {
    const before = {
      query: '',
      main: {
        items: [app('Safari', 0.99), command('command:capture-area', 0.5)],
      },
    };
    assert.equal(rowsOf(before)[0], 'app:/Applications/Safari.app');
    assert.equal(selected(before), undefined);
    const after = {
      query: '',
      main: { items: [capture, app('Safari', 0.9)] },
    };
    assert.equal(rowsOf(after)[0], 'command:capture-area');
    assert.equal(selected(after), 'app:/Applications/Safari.app');
  });

  test('when no row opens or shows something, none is selected', () => {
    const shows = Object.entries(COMMAND_MARKS)
      .filter(([, mark]) => mark === 'shows')
      .map(([id]) => id);
    const tools = TOOLS.map(({ id }) => `tool:${id}`);
    const answer = answerOf({
      query: '',
      ready: [],
      main: { items: acting },
      pins: { pinned: [], hidden: [...shows, ...tools] },
    });
    assert.ok(answer.sections.length > 0);
    assert.equal(answer.none, true);
    assert.equal(answer.selected, undefined);
    // With something to choose, it says nothing of `none`.
    assert.equal(answerOf({ query: '', main }).none, undefined);
  });

  test('typed, the first row as ever, a capture included', () => {
    const fixture = {
      query: 'capture area',
      main: { items: [capture, app('Safari', 0.9)] },
    };
    assert.equal(rowsOf(fixture)[0], 'command:capture-area');
    assert.equal(selected(fixture), undefined);
    assert.equal(answerOf(fixture).none, undefined);
  });
});

describe('a command’s subtitle, as things stand', () => {
  const SAVE = 'command:save-offlane-folder';
  const rowsOf = (query: string, commandSubtitles?: Record<string, string>) => {
    const { core } = inputs({ query });
    const answer = orderedAnswer({
      ...core,
      state: { ...core.state, ...(commandSubtitles && { commandSubtitles }) },
    });
    return answer.sections.flatMap(({ items }) => items);
  };
  const subtitleOf = (rows: LauncherItem[]) =>
    rows.find(({ id }) => id === SAVE)?.subtitle;

  test('takes the place of the usual one, found or listed', () => {
    const said = { [SAVE]: 'No Offlane folder chosen yet' };
    assert.equal(
      subtitleOf(rowsOf('save offlane', said)),
      'No Offlane folder chosen yet',
    );
    assert.equal(subtitleOf(rowsOf('', said)), 'No Offlane folder chosen yet');
  });

  test('without one, the row says what it always says', () => {
    assert.equal(subtitleOf(rowsOf('save offlane')), 'Offlane');
    assert.equal(subtitleOf(rowsOf('', {})), 'Offlane');
    // Nor does one for another command change it.
    assert.equal(
      subtitleOf(rowsOf('save offlane', { 'command:settings': 'x' })),
      'Offlane',
    );
  });
});
