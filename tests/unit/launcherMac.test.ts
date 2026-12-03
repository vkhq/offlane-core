// SPDX-License-Identifier: GPL-3.0-or-later
// The tools that use macOS itself, as the launcher offers them for what is
// held: the rows for each kind of file, dimmed in place with why this Mac
// can't run one, and the values a run uses, which main works out from the
// Mac's own lists; and Copy on the card of a run that made text.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { Held } from '../../main/launcher/service/held';
import { QuickRuns } from '../../main/launcher/service/features/quickrun';
import {
  type EngineOffer,
  type EngineSources,
  engineOffers,
} from '../../shared/engines';
import type { FileKind } from '../../shared/fileKinds';
import type { Capabilities } from '../../shared/helper/protocol';
import { macChoices, type MacState } from '../../shared/helper/reasons';
import { type CantRun, cantRun } from '../../shared/launcher/cantRun';
import { type ToolInfo, toolsForKinds } from '../../shared/launcher/fileTools';
import type { HeldRow, HeldState } from '../../shared/launcher/held';
import { heldSections } from '../../shared/launcher/held';
import {
  heldRows,
  heldStep,
  macDim,
  namedFacts,
} from '../../shared/launcher/heldRows';
import {
  checkLaunch,
  type Launch,
  type LaunchMac,
  launchValues,
  withLanguages,
} from '../../shared/launcher/launch';
import {
  allText,
  type QuickJob,
  quickJobActions,
  textToCopy,
} from '../../shared/launcher/quickJobs';
import type { Options } from '../../shared/tools';
import { loadTools } from './toolLaunches';

const tools = loadTools();
const byId = new Map(tools.map((tool) => [tool.id, tool]));
const optionsOf = (id: string): Options => {
  const tool = byId.get(id);
  assert.ok(tool, id);
  return tool.options;
};
const launchOf = (id: string): Launch => {
  const launch = byId.get(id)?.launch;
  assert.ok(launch, id);
  return launch;
};

/** The nine, as the launcher may offer them. */
const NINE = [
  'replace-audio',
  'burn-in-subtitles',
  'record-audio',
  'batch-rename',
  'remove-background',
  'extract-text',
  'transcribe',
  'translate',
  'summarize',
];

/** A Mac that can do everything, changed by `change`. */
function mac(change: (c: Capabilities) => void = () => {}): MacState {
  const capabilities: Capabilities = {
    macos: '27.0.1',
    text: { available: true, languages: ['en-US', 'fr-FR'] },
    subject: { available: true },
    speech: {
      available: true,
      languages: ['en-US', 'fr-FR', 'de-DE'],
      installed: ['en-US', 'fr-FR'],
    },
    translation: { available: true, languages: ['en', 'fr', 'de'] },
    model: { availability: 'available', contextSize: 4096 },
  };
  change(capabilities);
  return { status: 'known', capabilities };
}

/** What main knows: this Mac, nothing downloaded, the Media toolkit as
 *  `media` says. */
const sources = (
  state: MacState,
  media: 'installed' | 'offered' | 'none' = 'installed',
): EngineSources => ({
  mac: state,
  part: () => null,
  installed: () => null,
  toolkit: () =>
    media === 'none'
      ? null
      : media === 'installed'
        ? { installed: 80_000_000, offered: null }
        : { installed: null, offered: 80_000_000 },
});

/** The engines a tool offers on this Mac. */
function offersFor(
  id: string,
  state: MacState,
  media?: 'installed' | 'offered' | 'none',
): EngineOffer[] {
  const engine = Object.values(optionsOf(id)).find(
    (setting) => setting.kind === 'engine',
  );
  if (engine?.kind !== 'engine') return [];
  return engineOffers(
    engine.area,
    byId.get(id)?.name ?? id,
    sources(state, media),
  );
}

/** The person reads French first, then English. */
const launchMac = (state: MacState): LaunchMac => ({
  choices: macChoices(state),
  preferred: ['fr-FR', 'en-GB'],
});

/** Why `id` can't run on `state`, as main works it out for its rows. */
function whyNot(
  id: string,
  state: MacState,
  {
    remembered,
    media,
  }: {
    remembered?: Record<string, string | boolean>;
    media?: 'installed' | 'offered' | 'none';
  } = {},
): CantRun | null {
  const options = optionsOf(id);
  return cantRun({
    options,
    offers: offersFor(id, state, media),
    macReason: null,
    values: launchValues(options, launchOf(id), {
      remembered,
      mac: launchMac(state),
    }),
    mac: state,
  });
}

describe('the nine, from the launcher', () => {
  test('each is offered as it is meant to be', () => {
    const kinds: Record<string, string> = Object.fromEntries(
      NINE.map((id) => [id, launchOf(id).kind]),
    );
    assert.deepEqual(kinds, {
      'replace-audio': 'editor',
      'burn-in-subtitles': 'editor',
      'record-audio': 'editor',
      'batch-rename': 'editor',
      'remove-background': 'instant',
      'extract-text': 'instant',
      transcribe: 'choice',
      translate: 'choice',
      summarize: 'instant',
    });
    for (const id of NINE) {
      assert.deepEqual(checkLaunch(optionsOf(id), launchOf(id)), [], id);
    }
  });

  test('run first with the values meant, built by main', () => {
    const state = mac();
    const values = (id: string, choice?: string) => {
      const launch = withLanguages(
        launchOf(id),
        optionsOf(id),
        launchMac(state),
      );
      return launchValues(optionsOf(id), launch, {
        choice,
        mac: launchMac(state),
      });
    };
    assert.deepEqual(
      [
        values('remove-background')?.background,
        values('remove-background')?.format,
      ],
      ['Transparent', 'PNG'],
    );
    assert.deepEqual(
      [values('extract-text')?.format, values('extract-text')?.language],
      ['Plain Text', ''],
    );
    assert.deepEqual(
      [values('summarize')?.length, values('summarize')?.style],
      ['Medium', 'Paragraph'],
    );
    // The person's own language, of those this Mac can hear.
    assert.equal(values('transcribe', 'srt')?.format, 'SRT');
    assert.equal(values('transcribe', 'srt')?.language, 'fr-FR');
    // Into the language the row names; from whatever the document is in.
    assert.equal(values('translate', 'de')?.to, 'de');
    assert.equal(values('translate', 'de')?.from, '');
  });

  test('Translate offers the person’s own language first, then by name', () => {
    const launch = withLanguages(
      launchOf('translate'),
      optionsOf('translate'),
      launchMac(mac()),
    );
    assert.deepEqual(
      launch.choices?.map(({ id, title }) => `${id} ${title}`),
      [
        'fr Translate to French',
        'en Translate to English',
        'de Translate to German',
      ],
    );
    // Found by the language's name, as typed.
    assert.ok(launch.choices?.[2].words?.includes('german'));
    // Until the Mac's languages are known, only its page.
    const unknown = withLanguages(
      launchOf('translate'),
      optionsOf('translate'),
      {
        choices: {},
        preferred: ['fr-FR'],
      },
    );
    assert.deepEqual(unknown.choices, []);
    const rows = heldRows({
      holdId: 'h1',
      kind: 'pdf',
      count: 1,
      tools: [{ id: 'translate', name: 'Translate', accepts: ['pdf'] }],
      launchOf: () => unknown,
    });
    assert.deepEqual(
      rows.map(({ title, does }) => `${title} · ${does}`),
      ['Translate… · open'],
    );
  });

  test('a language this Mac hasn’t is never kept, nor one forged', () => {
    const state = mac();
    const options = optionsOf('transcribe');
    const launch = launchOf('transcribe');
    for (const language of ['ja-JP', 'x', '../../etc', 42]) {
      const values = launchValues(options, launch, {
        remembered: { language } as never,
        choice: 'srt',
        mac: launchMac(state),
      });
      assert.equal(values?.language, 'fr-FR', String(language));
    }
    // One remembered that it has is kept.
    const kept = launchValues(options, launch, {
      remembered: { language: 'de-DE' },
      choice: 'srt',
      mac: launchMac(state),
    });
    assert.equal(kept?.language, 'de-DE');
    // A Mac with no speech: none, and the run is refused.
    const none = launchValues(options, launch, {
      choice: 'srt',
      mac: launchMac(mac((c) => (c.speech.languages = []))),
    });
    assert.equal(none?.language, '');
    // Extract Text's Automatic stays automatic.
    const automatic = launchValues(
      optionsOf('extract-text'),
      launchOf('extract-text'),
      {
        remembered: { language: 'ja-JP' } as never,
        mac: launchMac(state),
      },
    );
    assert.equal(automatic?.language, '');
  });

  test('a Translate choice the Mac doesn’t offer is refused', () => {
    const launch = withLanguages(
      launchOf('translate'),
      optionsOf('translate'),
      launchMac(mac()),
    );
    assert.throws(() =>
      launchValues(optionsOf('translate'), launch, {
        choice: 'ja',
        mac: launchMac(mac()),
      }),
    );
  });

  test('a remembered JPEG with no background gives way to the defaults', () => {
    const values = launchValues(
      optionsOf('remove-background'),
      launchOf('remove-background'),
      { remembered: { background: 'Transparent', format: 'JPEG' } },
    );
    assert.equal(values?.format, 'PNG');
    const white = launchValues(
      optionsOf('remove-background'),
      launchOf('remove-background'),
      { remembered: { background: 'White', format: 'JPEG' } },
    );
    assert.deepEqual([white?.background, white?.format], ['White', 'JPEG']);
    assert.equal(
      launchOf('remove-background').detail?.(white ?? {}),
      'white, JPEG',
    );
  });
});

describe('why a tool can’t run, as its rows say', () => {
  test('nothing, on a Mac that can run it all', () => {
    for (const id of NINE) assert.equal(whyNot(id, mac()), null, id);
  });

  test('each reason, in full and in a few words', () => {
    const offModel = mac((c) => (c.model.availability = 'not-enabled'));
    assert.deepEqual(whyNot('summarize', offModel), {
      words: 'Summarize uses Apple Intelligence, which is turned off.',
      short: 'Apple Intelligence is off',
    });
    const old = mac((c) => {
      c.macos = '15.5';
      c.speech.available = false;
      c.translation.available = false;
      c.model.availability = 'unsupported-os';
    });
    assert.deepEqual(whyNot('transcribe', old), {
      words: 'Transcribe needs macOS 26 or later. This Mac has macOS 15.5.',
      short: 'Needs macOS 26',
    });
    assert.deepEqual(whyNot('translate', old)?.short, 'Needs macOS 26.4');
    assert.deepEqual(
      whyNot(
        'summarize',
        mac((c) => (c.model.availability = 'not-ready')),
      ),
      {
        words:
          'Apple Intelligence is still getting ready on this Mac. Try again in a few minutes.',
        short: 'Getting ready',
      },
    );
    assert.deepEqual(
      whyNot(
        'remove-background',
        mac((c) => (c.subject.available = false)),
      )?.short,
      'Not on this Mac',
    );
    // Asked still, or not found out: said, never a code.
    assert.equal(
      whyNot('extract-text', { status: 'checking' })?.short,
      'Checking…',
    );
    assert.match(
      whyNot('extract-text', { status: 'unknown' })?.words ?? '',
      /couldn’t find out whether this Mac can run Extract Text/,
    );
  });

  test('speech still to download from Apple', () => {
    const why = whyNot('transcribe', mac(), {
      remembered: { language: 'de-DE' },
    });
    assert.equal(why?.short, 'Language to download');
    assert.match(
      why?.words ?? '',
      /^German \(Germany\) speech isn’t on this Mac yet/,
    );
  });

  test('a media tool runs on FFmpeg where macOS isn’t known, else says why', () => {
    const unknown: MacState = { status: 'unknown' };
    assert.equal(
      whyNot('replace-audio', unknown, { media: 'installed' }),
      null,
    );
    assert.match(
      whyNot('replace-audio', unknown, { media: 'offered' })?.words ?? '',
      /couldn’t find out/,
    );
    // Batch Rename needs nothing of either.
    assert.equal(whyNot('batch-rename', unknown), null);
  });

  test('an engine chosen that isn’t downloaded gives way, as a run does', () => {
    // FFmpeg chosen, not installed: macOS, which can.
    assert.equal(
      whyNot('record-audio', mac(), {
        remembered: { engine: 'ffmpeg' },
        media: 'offered',
      }),
      null,
    );
    // macOS chosen, where it can't: said, though FFmpeg is there.
    assert.equal(
      whyNot(
        'replace-audio',
        { status: 'unknown' },
        {
          remembered: { engine: 'macos' },
          media: 'installed',
        },
      )?.short,
      'Couldn’t check this Mac',
    );
  });
});

/** The ready tools for files of these kinds, as the launcher has them. */
const ready: ToolInfo[] = tools
  .filter(({ hasHandler }) => hasHandler)
  .map(({ id, name, accepts, oneFile }) => ({
    id,
    name,
    accepts: accepts as FileKind[],
    ...(oneFile && { oneFile }),
  }));

/** The rows for one file of `kind` named `name`, on `state`. */
function rowsOn(name: string, kind: FileKind, state: MacState) {
  const launches = (id: string) => {
    const launch = byId.get(id)?.launch;
    return launch && withLanguages(launch, optionsOf(id), launchMac(state));
  };
  const why = (id: string) => (NINE.includes(id) ? whyNot(id, state) : null);
  return {
    rows: heldRows({
      holdId: 'h1',
      kind,
      count: 1,
      tools: toolsForKinds([kind], ready, [], {}, 0),
      launchOf: launches,
      facts: [namedFacts(name, kind)],
      cantRun: why,
    }),
    launches,
    why,
  };
}

/** The nine's rows, as lines: those found only by typing, when there are
 *  more than fit, say so. */
const said = (rows: readonly HeldRow[], ids: readonly string[]) =>
  rows
    .filter(({ toolId }) => ids.includes(toolId ?? ''))
    .map(
      ({ title, does, blocked, typed }) =>
        `${title} · ${does}${blocked ? ` · ${blocked.short ?? blocked.reason}` : ''}${typed ? ' · typed' : ''}`,
    );

describe('rows per held kind', () => {
  // A video has more tools than fit before typing: the video tools are
  // shown first, and these are found by typing.
  test('a video', () => {
    assert.deepEqual(said(rowsOn('clip.mov', 'video', mac()).rows, NINE), [
      'Transcribe as Plain Text · run · typed',
      'Transcribe as SRT · run · typed',
      'Transcribe as VTT · run · typed',
      'Burn In Subtitles · open',
      'Replace Audio · open · typed',
      'Transcribe… · open · typed',
      'Batch Rename · open · typed',
    ]);
  });

  test('a sound', () => {
    assert.deepEqual(said(rowsOn('memo.m4a', 'audio', mac()).rows, NINE), [
      'Transcribe as Plain Text · run',
      'Transcribe as SRT · run',
      'Transcribe as VTT · run · typed',
      'Transcribe… · open',
      'Batch Rename · open',
    ]);
  });

  test('a picture', () => {
    assert.deepEqual(said(rowsOn('cat.heic', 'image', mac()).rows, NINE), [
      'Remove Background · run',
      'Extract Text · run',
      'Batch Rename · open',
    ]);
  });

  // As for a video, the PDF tools come first; what is used rises.
  test('a PDF', () => {
    assert.deepEqual(said(rowsOn('paper.pdf', 'pdf', mac()).rows, NINE), [
      'Extract Text · run',
      'Summarize · run · typed',
      'Translate to French · run · typed',
      'Translate to English · run · typed',
      'Translate to German · run · typed',
      'Translate… · open · typed',
      'Batch Rename · open · typed',
    ]);
  });
});

describe('reasons dim in place', () => {
  const off = mac((c) => (c.model.availability = 'not-enabled'));

  test('a tool this Mac can’t run keeps its place, dimmed, and opens', () => {
    const can = rowsOn('paper.pdf', 'pdf', mac()).rows;
    const cannot = rowsOn('paper.pdf', 'pdf', off).rows;
    assert.deepEqual(
      cannot.map(({ id }) => id),
      can.map(({ id }) => id),
    );
    const summarize = cannot.find(({ toolId }) => toolId === 'summarize');
    assert.deepEqual(summarize?.blocked, {
      reason: 'Summarize uses Apple Intelligence, which is turned off.',
      fix: 'open',
      mac: true,
      short: 'Apple Intelligence is off',
    });
    assert.equal(summarize?.does, 'open');
    assert.ok(summarize);
    // ↵ opens its page, which says what to do; never runs it.
    assert.deepEqual(heldStep(summarize, 'do'), { step: 'open' });
    assert.deepEqual(heldStep(summarize, 'quick-run'), { step: 'open' });
    // The few words are in place of its detail; the whole for VoiceOver.
    const state: HeldState = {
      id: 'h1',
      what: 'files',
      origin: 'drop',
      label: 'paper.pdf',
      kind: 'pdf',
      count: 1,
      rows: cannot,
    };
    // Found by typing, as a PDF's own tools come first.
    const item = heldSections(state, 'summarize')
      .flatMap(({ items }) => items)
      .find(({ id }) => id === summarize.id);
    assert.equal(item?.subtitle, 'Apple Intelligence is off');
    assert.equal(item?.dimmed, summarize.blocked?.reason);
  });

  test('as the Mac’s answer changes, under the same ids', () => {
    const { rows, launches } = rowsOn('paper.pdf', 'pdf', mac());
    const facts = [namedFacts('paper.pdf', 'pdf')];
    const why = (state: MacState) => (id: string) =>
      NINE.includes(id) ? whyNot(id, state) : null;
    const dimmed = macDim(rows, facts, launches, why(off));
    assert.deepEqual(
      dimmed.map(({ id }) => id),
      rows.map(({ id }) => id),
    );
    const summarize = (list: readonly HeldRow[]) =>
      list.find(({ toolId }) => toolId === 'summarize');
    assert.equal(summarize(dimmed)?.blocked?.mac, true);
    // On again: as it was.
    const again = macDim(dimmed, facts, launches, why(mac()));
    assert.deepEqual(summarize(again), summarize(rows));
    // Unchanged, the same rows.
    assert.ok(
      macDim(rows, facts, launches, why(mac())).every(
        (row, at) => row === rows[at],
      ),
    );
  });

  test('another reason is said first, and kept', () => {
    const toolkit: HeldRow = {
      id: 'held:h1:transcribe:srt',
      toolId: 'transcribe',
      choice: 'srt',
      title: 'Transcribe as SRT',
      section: 'now',
      does: 'open',
      blocked: { reason: 'Needs the Media toolkit', fix: 'install-toolkit' },
    };
    const [row] = macDim([toolkit], [], launchOf, () => ({
      words: 'Not here',
      short: 'Not here',
    }));
    assert.equal(row, toolkit);
  });

  test('a held file’s rows are dimmed when the Mac’s answer comes', () => {
    let state: MacState = mac();
    const pushed: (HeldState | null)[] = [];
    const launches = (id: string) => byId.get(id)?.launch;
    const held = new Held({
      toolsFor: (kinds) => toolsForKinds(kinds, ready, [], {}, 0),
      launchOf: launches,
      cantRun: (id) => (NINE.includes(id) ? whyNot(id, state) : null),
      push: (one) => pushed.push(one),
      newId: () => 'h1',
    });
    held.hold(['/Users/me/paper.pdf'], 'drop');
    const before = held.state();
    assert.ok(before);
    const summarize = (one: HeldState | null) =>
      one?.rows.find(({ toolId }) => toolId === 'summarize');
    assert.equal(summarize(before)?.blocked, undefined);
    // Nothing changed: the page isn't told again.
    held.redim();
    assert.equal(pushed.length, 1);
    state = mac((c) => (c.model.availability = 'not-ready'));
    held.redim();
    assert.equal(pushed.length, 2);
    assert.equal(summarize(held.state())?.blocked?.short, 'Getting ready');
    assert.deepEqual(
      held.state()?.rows.map(({ id }) => id),
      before.rows.map(({ id }) => id),
    );
    // A row it handed out is still that row.
    const row = summarize(held.state());
    assert.ok(row);
    assert.equal(held.lookup(row.id), row);
    held.release();
    held.redim();
    assert.equal(pushed.at(-1), null);
  });
});

describe('the values main builds for a run', () => {
  test('from the Mac’s lists, never the page', () => {
    const state = mac();
    const runs = new QuickRuns({
      queue: {
        run: () => [],
        cancel: () => {},
        optionsOf: (id) => byId.get(id)?.options,
        outputsOf: () => [],
        on: () => undefined,
      },
      ready: () => true,
      launchOf: (id) => {
        const launch = byId.get(id)?.launch;
        return launch && withLanguages(launch, optionsOf(id), launchMac(state));
      },
      remembered: () => ({ language: 'ja-JP', engine: 'nothing-real' }),
      mac: () => launchMac(state),
      visible: () => true,
      changed: () => {},
      notify: () => {},
    });
    const values = runs.valuesFor({ toolId: 'transcribe', choice: 'srt' });
    assert.equal(values?.language, 'fr-FR');
    assert.equal(values?.engine, '');
    assert.equal(
      runs.valuesFor({ toolId: 'translate', choice: 'en' })?.to,
      'en',
    );
  });
});

describe('Copy on a text result’s card', () => {
  const card = (made: number, copies: boolean): QuickJob => ({
    id: 'r1',
    toolId: 'transcribe',
    label: 'memo.m4a',
    title: 'Transcribed memo.m4a',
    detail: '1 KB',
    state: 'done',
    progress: null,
    made,
    ...(copies && { copies: true as const }),
  });

  test('is ↵ on a run that made text, and only then', () => {
    assert.deepEqual(quickJobActions(card(1, true)), [
      'copy',
      'reveal',
      'open',
      'dismiss',
    ]);
    assert.deepEqual(quickJobActions(card(2, true)), [
      'copy',
      'reveal',
      'dismiss',
    ]);
    assert.deepEqual(quickJobActions(card(1, false)), [
      'reveal',
      'open',
      'dismiss',
    ]);
    assert.deepEqual(quickJobActions(card(0, true)), ['dismiss']);
    assert.equal(allText(['/a/memo.txt', '/a/memo.srt']), true);
    assert.equal(allText(['/a/memo.txt', '/a/cut.png']), false);
    assert.equal(allText([]), false);
  });

  test('copies the words, without a transcript’s times', () => {
    assert.equal(
      textToCopy([
        {
          kind: 'srt',
          text: '1\n00:00:00,000 --> 00:00:02,000\nHello there.\n\n2\n00:00:02,000 --> 00:00:04,000\nGoodbye.\n',
        },
        { kind: 'plain', text: '  A summary.\n' },
        { kind: 'markdown', text: '\n' },
      ]),
      'Hello there.\nGoodbye.\n\nA summary.',
    );
    assert.equal(
      textToCopy([{ kind: 'plain', text: 'x'.repeat(3 * 1024 * 1024) }]),
      null,
    );
  });
});
