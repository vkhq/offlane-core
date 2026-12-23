// SPDX-License-Identifier: GPL-3.0-or-later
// Translate: only a document's words are translated, and they are put back
// where they were, so Markdown keeps its markup, code and links' targets,
// and subtitles their times, whatever the engine does with the marks that
// stand for markup; the words it says when it can't; and the tool run end
// to end on the fake helper, in batches, stopping before any work for a
// pair of languages this Mac hasn't added.
import assert from 'node:assert/strict';
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { Engines, setEngines } from '../../src/engines';
import { HelperRunner, type HelperRun } from '../../src/helper/run';
import { type ToolHandler, ToolQueue } from '../../src/tools/queue';
import {
  HELPER_ERROR_CODES,
  type Capabilities,
} from '../../shared/helper/protocol';
import { type MacState, macChoices } from '../../shared/helper/reasons';
import {
  BATCH_CHARS,
  BATCH_TEXTS,
  MAX_PIECE_CHARS,
  batchesOf,
  maskSpans,
  piecesOf,
  translateDocument,
  unmask,
  unwrapped,
} from '../../shared/text/translateJoin';
import { readOriginalText } from '../../src/tools/outputs';
import {
  MAX_TEXT_BYTES,
  parseCues,
  showsOriginal,
} from '../../shared/textResult';
import type { ToolJob } from '../../shared/tools';
import handler from '../../tools/text/translate/handler';
import {
  NO_WORDS,
  alreadyIn,
  pairProblem,
  sameLanguage,
  translateAction,
  translateProblem,
} from '../../tools/text/translate/problems';
import {
  freshDir,
  longText,
  markdownParts,
  md,
  srt,
  vtt,
} from '../fixtures/texts';

/** A translator that writes every word in capitals, as a stand-in for a
 *  real one: what it touched is easy to see. */
const shout = async (texts: string[]) =>
  texts.map((text) => text.toUpperCase());

/** A translator that also records what it was sent. */
function recording(
  change: (text: string) => string = (text) => text.toUpperCase(),
) {
  const sent: string[][] = [];
  const translate = async (texts: string[]) => {
    sent.push(texts);
    return texts.map(change);
  };
  return { sent, translate };
}

describe('Markdown, translated', () => {
  test('words change; headings, lists, code and links’ targets stay', async () => {
    const result = await translateDocument(md(), 'markdown', shout);
    const p = markdownParts;
    assert.ok(result);
    const lines = result.split('\n');
    assert.equal(lines[0], `# ${p.title.toUpperCase()}`);
    assert.ok(lines.includes(`## ${p.heading.toUpperCase()}`));
    for (const item of p.items)
      assert.ok(lines.includes(`- ${item.toUpperCase()}`));
    p.steps.forEach((step, i) =>
      assert.ok(lines.includes(`${i + 1}. ${step.toUpperCase()}`)),
    );
    // The fenced code, its language and fences as they were.
    assert.ok(result.includes(`\`\`\`js\n${p.code}\n\`\`\``));
    // The link's words translated, its target untouched.
    assert.ok(result.includes(`[${p.linkText.toUpperCase()}](${p.linkUrl})`));
    // Inline code untouched, the words around it translated.
    assert.ok(result.includes('USE `npm ci` BEFORE ANYTHING ELSE.'));
    assert.ok(lines.includes(`> ${p.quote.toUpperCase()}`));
    // Nothing moved: the same lines, blank ones where they were.
    assert.equal(lines.length, md().split('\n').length);
    lines.forEach((line, i) =>
      assert.equal(line === '', md().split('\n')[i] === '', `line ${i + 1}`),
    );
  });

  test('a link’s words are sent with the sentence, its markup as marks', async () => {
    const { sent, translate } = recording();
    await translateDocument(
      'See [the docs](https://a.example/x "Docs") now.\n',
      'markdown',
      translate,
    );
    assert.deepEqual(sent, [['See ⟦0⟧the docs⟦1⟧ now.']]);
  });

  test('pictures, references, tags, entities and addresses stay', async () => {
    const text = [
      'An ![old map](map.png) of <span lang="fr">the town</span> &amp; more.',
      '',
      'Read [the guide][guide] or visit https://example.com/path.',
      '',
      '[guide]: https://example.com/guide',
      '',
    ].join('\n');
    const result = await translateDocument(text, 'markdown', shout);
    assert.equal(
      result,
      [
        'AN ![OLD MAP](map.png) OF <span lang="fr">THE TOWN</span> &amp; MORE.',
        '',
        'READ [THE GUIDE][guide] OR VISIT https://example.com/path.',
        '',
        '[guide]: https://example.com/guide',
        '',
      ].join('\n'),
    );
  });

  test('table cells are translated, their pipes and rule kept', async () => {
    const text = '| Name | Price |\n| --- | ---: |\n| Bread | 2.50 |\n';
    assert.equal(
      await translateDocument(text, 'markdown', shout),
      '| NAME | PRICE |\n| --- | ---: |\n| BREAD | 2.50 |\n',
    );
  });

  test('numbers, code and markup with no words are never sent', async () => {
    const { sent, translate } = recording();
    const text =
      '# 2024\n\n```\nlet a = 1;\n```\n\n[`npm`](https://npmjs.com)\n\n---\n';
    assert.equal(await translateDocument(text, 'markdown', translate), null);
    assert.deepEqual(sent, []);
  });

  test('marks the engine dropped, repeated or swapped: that part again, as its runs', async () => {
    const text = 'Use `npm ci` and `npm test` here.\n\nAll done.\n';
    for (const broken of [
      (source: string) => source.replace('⟦1⟧', ''),
      (source: string) => source.replace('⟦0⟧', '⟦0⟧ ⟦0⟧'),
      (source: string) =>
        source.replace('⟦0⟧', '#').replace('⟦1⟧', '⟦0⟧').replace('#', '⟦1⟧'),
      (source: string) => source.replace('⟦1⟧', '⟦ 1 ⟧⟧'),
    ]) {
      const { sent, translate } = recording((source) =>
        source.includes('⟦')
          ? broken(source).toUpperCase()
          : source.toUpperCase(),
      );
      const result = await translateDocument(text, 'markdown', translate);
      assert.equal(result, 'USE `npm ci` AND `npm test` HERE.\n\nALL DONE.\n');
      // Sent once whole, then once as runs; the part that came back whole
      // isn't sent again.
      assert.equal(sent.length, 2);
      assert.deepEqual(sent[1], ['Use', 'and', 'here.']);
    }
  });

  test('marks with spaces inside them still count', () => {
    assert.equal(unmask('A ⟦ 0 ⟧ b ⟦1⟧', ['`x`', '`y`']), 'A `x` b `y`');
    assert.equal(unmask('A ⟦1⟧ b ⟦0⟧', ['`x`', '`y`']), null);
    assert.equal(unmask('A b', ['`x`']), null);
    assert.equal(unmask('A ⟦0⟧ b ⟦2⟧', ['`x`']), null);
    assert.deepEqual(maskSpans('a `b` c', [{ start: 2, end: 5 }]), {
      source: 'a ⟦0⟧ c',
      tokens: ['`b`'],
    });
  });

  test('words that hold a mark’s brackets themselves are sent as runs', async () => {
    const { sent, translate } = recording();
    const text = 'Brackets ⟦0⟧ and `code` here.\n';
    assert.equal(
      await translateDocument(text, 'markdown', translate),
      'BRACKETS ⟦0⟧ AND `code` HERE.\n',
    );
    assert.deepEqual(sent, [['Brackets ⟦0⟧ and', 'here.']]);
  });
});

describe('subtitles, translated', () => {
  test('SRT: numbers and times as they were, each cue’s words translated', async () => {
    const result = await translateDocument(srt(), 'srt', shout);
    assert.ok(result);
    const before = parseCues(srt());
    const after = parseCues(result);
    assert.deepEqual(
      after.map((cue) => [cue.start, cue.end]),
      before.map((cue) => [cue.start, cue.end]),
    );
    assert.deepEqual(
      after.map((cue) => cue.text),
      before.map((cue) => cue.text.toUpperCase()),
    );
    // Each line is as it was, but for the cues' words; numbers and times
    // are byte for byte the same.
    const was = srt().split('\n');
    const now = result.split('\n');
    assert.equal(now.length, was.length);
    now.forEach((line, i) => {
      if (/^\d+$|-->/.test(was[i])) assert.equal(line, was[i]);
      else assert.equal(line, was[i].toUpperCase());
    });
  });

  test('VTT: header, times, settings, tags and entities kept', async () => {
    const text = [
      'WEBVTT',
      '',
      'NOTE made by hand',
      '',
      'intro',
      '00:00:01.000 --> 00:00:02.500 align:start',
      '<v Sam>Hello <i>there</i> &amp; welcome',
      '',
    ].join('\n');
    assert.equal(
      await translateDocument(text, 'vtt', shout),
      [
        'WEBVTT',
        '',
        'NOTE made by hand',
        '',
        'intro',
        '00:00:01.000 --> 00:00:02.500 align:start',
        '<v Sam>HELLO <i>THERE</i> &amp; WELCOME',
        '',
      ].join('\n'),
    );
    const fixture = await translateDocument(vtt(), 'vtt', shout);
    assert.deepEqual(
      parseCues(fixture!).map((cue) => [cue.start, cue.end]),
      parseCues(vtt()).map((cue) => [cue.start, cue.end]),
    );
  });

  test('a cue’s two lines are sent together, as one sentence', async () => {
    const { sent, translate } = recording();
    await translateDocument(
      '1\n00:00:01,000 --> 00:00:02,000\nWhere are\nyou going?\n',
      'srt',
      translate,
    );
    assert.deepEqual(sent, [['Where are\nyou going?']]);
  });
});

describe('plain text, and long texts', () => {
  test('each paragraph is sent once, as one line, the blank lines between kept', async () => {
    const { sent, translate } = recording();
    const text = 'First line\nsecond line.\n\n\nNext <one> & `this`.\n';
    assert.equal(
      await translateDocument(text, 'plain', translate),
      'FIRST LINE SECOND LINE.\n\n\nNEXT <ONE> & `THIS`.\n',
    );
    // Plain text has no markup: angle brackets and backticks are words.
    assert.deepEqual(sent, [
      ['First line second line.', 'Next <one> & `this`.'],
    ]);
  });

  test('a paragraph wrapped to a width is unwrapped; lines that end sentences stay', () => {
    assert.equal(
      unwrapped(
        'a single man in possession\nof a good fortune, “have you\n  heard that',
      ),
      'a single man in possession of a good fortune, “have you heard that',
    );
    assert.equal(
      unwrapped('Roses are red.\nViolets are blue.\n“Quoted.”\n“And on.”'),
      'Roses are red.\nViolets are blue.\n“Quoted.”\n“And on.”',
    );
    assert.equal(unwrapped('Mr.\nsmith'), 'Mr. smith');
    assert.equal(unwrapped('Done.\r\nNext'), 'Done.\r\nNext');
  });

  test('a paragraph too long to send at once goes in pieces, cut at sentences', async () => {
    const paragraph = longText(5000).replace(/\n\n/g, ' ');
    const pieces = piecesOf(paragraph);
    assert.equal(pieces.join(''), paragraph);
    assert.ok(pieces.length > 1);
    for (const piece of pieces) assert.ok(piece.length <= MAX_PIECE_CHARS);
    for (const piece of pieces.slice(0, -1)) assert.match(piece, /\.\s$/);
    const { sent, translate } = recording();
    assert.equal(
      await translateDocument(paragraph, 'plain', translate),
      paragraph.toUpperCase(),
    );
    assert.ok(sent.flat().every((text) => text.length <= MAX_PIECE_CHARS));
  });

  test('pieces of text with no sentences or spaces, never splitting a character', () => {
    const spaced = 'word '.repeat(3000);
    assert.ok(piecesOf(spaced).every((piece) => piece.endsWith(' ')));
    const emoji = '😀'.repeat(4000);
    const pieces = piecesOf(emoji, 999);
    assert.equal(pieces.join(''), emoji);
    for (const piece of pieces) {
      assert.ok(piece.length <= 999);
      assert.ok(!/[\ud800-\udbff]$/.test(piece));
    }
  });

  test('batches keep order, and stay within their counts', () => {
    const texts = Array.from({ length: 250 }, (_, i) => `text ${i}`);
    const batches = batchesOf(texts);
    assert.deepEqual(batches, [
      [0, BATCH_TEXTS],
      [BATCH_TEXTS, 2 * BATCH_TEXTS],
      [2 * BATCH_TEXTS, 250],
    ]);
    const big = Array.from({ length: 10 }, () => 'x'.repeat(BATCH_CHARS / 4));
    assert.deepEqual(batchesOf(big), [
      [0, 4],
      [4, 8],
      [8, 10],
    ]);
    // One text longer than a batch is a batch of its own.
    assert.deepEqual(batchesOf(['a', 'x'.repeat(BATCH_CHARS + 1), 'b']), [
      [0, 1],
      [1, 2],
      [2, 3],
    ]);
    assert.deepEqual(batchesOf([]), []);
  });
});

describe('what Translate says', () => {
  test('a pair to add, one this Mac can’t do, and one that is here', () => {
    assert.equal(
      pairProblem('en', 'fr', 'downloadable'),
      'Add English and French in System Settings › General › Language & Region › Translation Languages.',
    );
    assert.equal(
      pairProblem('en', 'fr', 'unsupported'),
      'This Mac can’t translate from English to French.',
    );
    assert.equal(pairProblem('en', 'fr', 'installed'), null);
  });

  test('every reason of the engine’s is a sentence of the person’s', () => {
    for (const code of HELPER_ERROR_CODES) {
      for (const from of ['en', null]) {
        const words = translateProblem(code, from, 'fr');
        assert.match(words, /[.!?]$/, code);
        assert.ok(!/helper|error|code|null/i.test(words), code);
      }
    }
  });

  test('the button names the language', () => {
    assert.equal(translateAction('fr'), 'Translate to French');
    assert.equal(translateAction(''), 'Translate');
  });
});

describe('the original, beside a translation on its card', () => {
  test('only Translate’s card shows it', () => {
    assert.equal(showsOriginal('translate'), true);
    assert.equal(showsOriginal('transcribe'), false);
    assert.equal(showsOriginal('summarize'), false);
  });

  test('read again as the tool read it; too long to show is refused, not cut', async () => {
    const dir = freshDir('originals');
    const notes = path.join(dir, 'notes.md');
    writeFileSync(notes, '# Notes\n');
    const made = path.join(dir, 'notes-fr.md');
    writeFileSync(made, '# [fr] Notes\n');
    assert.deepEqual(await readOriginalText(notes, made), {
      kind: 'markdown',
      text: '# Notes\n',
    });
    // Three bytes a character: under the characters read, over what shows.
    const long = path.join(dir, 'long.txt');
    writeFileSync(long, '€'.repeat(MAX_TEXT_BYTES / 3 + 1));
    utimesSync(made, new Date(), new Date(Date.now() + 1000));
    await assert.rejects(readOriginalText(long, made), /too long to show/);
  });

  test('a file changed, swapped for a link, or gone since is never read', async () => {
    const dir = freshDir('originals');
    const notes = path.join(dir, 'notes.txt');
    const made = path.join(dir, 'notes-fr.txt');
    writeFileSync(notes, 'Hello.\n');
    writeFileSync(made, '[fr] Hello.\n');
    const old = new Date(Date.now() - 60_000);
    utimesSync(made, old, old);
    // Written to after the translation was made.
    writeFileSync(notes, 'Something else.\n');
    await assert.rejects(readOriginalText(notes, made), /has changed/);
    // A link to another file put in its place.
    const secret = path.join(dir, 'secret.txt');
    writeFileSync(secret, 'Not for the page.\n');
    rmSync(notes);
    symlinkSync(secret, notes);
    utimesSync(made, new Date(), new Date(Date.now() + 60_000));
    await assert.rejects(readOriginalText(notes, made), /has changed/);
    rmSync(notes);
    await assert.rejects(readOriginalText(notes, made), /has changed/);
    // Changed while it was read.
    writeFileSync(notes, 'Hello.\n');
    utimesSync(notes, old, old);
    await assert.rejects(
      readOriginalText(notes, made, async () => {
        writeFileSync(notes, 'Changed meanwhile.\n');
        return {
          kind: 'plain',
          text: 'Hello.\n',
          note: null,
          pages: null,
          scanned: [],
        };
      }),
      /has changed/,
    );
  });
});

// The tool itself, on the fake helper, which translates between English,
// French and German by putting "[fr] " before each text.
describe('Translate, run', () => {
  const fake = path.resolve(__dirname, '../fakes/helper.mjs');
  const log = path.join(freshDir('helper-log'), 'requests.log');
  const env: Record<string, string> = { FAKE_HELPER_LOG: log };
  const runner = new HelperRunner({
    program: () => ({ file: process.execPath, args: [fake] }),
    env,
  });
  after(() => {
    setEngines(null);
    runner.stop();
  });
  const fakeCaps: Capabilities = {
    macos: '27.0.1',
    text: { available: false, languages: [] },
    subject: { available: false },
    speech: { available: false, languages: [], installed: [] },
    translation: { available: true, languages: ['en', 'fr', 'de'] },
    model: { availability: 'available', contextSize: 4096 },
  };
  const state: MacState = { status: 'known', capabilities: fakeCaps };
  const run: HelperRun = (command, request, opts) =>
    runner.run(command, request, opts);
  const engines = new Engines({
    tools: [{ id: 'translate', name: 'Translate', area: 'translation' }],
    mac: () => state,
    run,
  });
  setEngines(engines);

  /** `reported` hears every step the tool reports; the `progress` given back
   *  holds only those the queue passed on, at most a few a second. */
  async function translate(
    input: string,
    values: Record<string, unknown>,
    reported: (percent: number | null) => void = () => {},
  ) {
    const out = freshDir('translations');
    const tool = handler as unknown as ToolHandler;
    const watched: ToolHandler = {
      ...tool,
      run: (context) =>
        tool.run({
          ...context,
          progress: (percent) => {
            reported(percent);
            context.progress(percent);
          },
        }),
    };
    const queue = new ToolQueue({
      handlers: new Map([['translate', watched]]),
      getFfmpeg: () => null,
      getOutputDir: () => out,
      macChoices: () => macChoices(state),
      engineOffers: (id) => engines.offersFor(id),
    });
    const progress: number[] = [];
    queue.on('job-updated', (one) => {
      if (typeof one.progress === 'number') progress.push(one.progress);
    });
    const [job] = queue.run('translate', {
      files: [input],
      links: [],
      values: { engine: 'macos', from: 'en', to: 'fr', ...values },
    });
    const ended = await new Promise<ToolJob>((resolve) => {
      const check = () => {
        const now = queue.list().find((one) => one.id === job.id)!;
        if (now.status !== 'queued' && now.status !== 'running') {
          queue.off('job-updated', check);
          resolve(now);
        }
      };
      queue.on('job-updated', check);
      check();
    });
    return { job: ended, outputs: queue.outputsOf(job.id), out, progress };
  }

  const requests = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean)
      : [];
  const document = (name: string, text: string) => {
    const file = path.join(freshDir('documents'), name);
    writeFileSync(file, text);
    return file;
  };

  test('Markdown is saved as Markdown, named with the language, its markup kept', async () => {
    const { job, outputs, out } = await translate(
      document('notes.md', md()),
      {},
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(readdirSync(out), ['notes-fr.md']);
    const text = readFileSync(outputs[0], 'utf8');
    const p = markdownParts;
    assert.ok(text.startsWith(`# [fr] ${p.title}\n`));
    assert.ok(
      text.includes(
        `[fr] Read **this** first, then *that*, and see [${p.linkText}](${p.linkUrl}).`,
      ),
    );
    assert.ok(text.includes(`\`\`\`js\n${p.code}\n\`\`\``));
    assert.equal(job.note, undefined);
  });

  test('subtitles keep their times', async () => {
    const { job, outputs } = await translate(document('talk.srt', srt()), {});
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(path.basename(outputs[0]), 'talk-fr.srt');
    const after = parseCues(readFileSync(outputs[0], 'utf8'));
    assert.deepEqual(
      after.map((cue) => [cue.start, cue.end]),
      parseCues(srt()).map((cue) => [cue.start, cue.end]),
    );
    assert.ok(after.every((cue) => cue.text.startsWith('[fr] ')));
  });

  test('a pair not added yet stops it before any work', async () => {
    env.FAKE_HELPER_TRANSLATION_MISSING = '["fr"]';
    try {
      const before = requests().length;
      const { job, out } = await translate(
        document('notes.txt', 'Hello.\n'),
        {},
      );
      assert.equal(job.status, 'failed');
      assert.equal(job.error, pairProblem('en', 'fr', 'downloadable'));
      const asked = requests().slice(before);
      assert.equal(asked.length, 1);
      assert.match(asked[0], /^translation-language /);
      assert.deepEqual(readdirSync(out), []);
    } finally {
      delete env.FAKE_HELPER_TRANSLATION_MISSING;
    }
  });

  test('From and To the same, or a language this Mac doesn’t list, is refused', async () => {
    const same = await translate(document('notes.txt', 'Hello.\n'), {
      from: 'fr',
    });
    assert.equal(same.job.status, 'failed');
    assert.equal(same.job.error, sameLanguage('fr'));
    await assert.rejects(
      translate(document('notes.txt', 'Hello.\n'), { to: 'xx' }),
      /can’t work in that language/,
    );
    await assert.rejects(
      translate(document('notes.txt', 'Hello.\n'), {
        engine: '/usr/bin/translate',
      }),
      /engine can’t be used here/,
    );
  });

  test('Detect Language: found in the first batch, then used for the rest', async () => {
    const before = requests().length;
    const text = Array.from({ length: 150 }, (_, i) => `Paragraph ${i}.`).join(
      '\n\n',
    );
    const { job } = await translate(document('long.txt', text), { from: '' });
    assert.equal(job.status, 'done', job.error ?? '');
    const sent = requests()
      .slice(before)
      .map((line) => JSON.parse(line.slice(line.indexOf(' ') + 1)));
    assert.equal(sent.length, 2);
    assert.equal(sent[0].from, null);
    assert.equal(sent[1].from, 'en');
  });

  test('a document already in the language asked for says so', async () => {
    env.FAKE_HELPER_DETECTED = 'fr';
    try {
      const { job, out } = await translate(
        document('notes.txt', 'Bonjour.\n'),
        { from: '' },
      );
      assert.equal(job.status, 'failed');
      assert.equal(job.error, alreadyIn('fr'));
      assert.deepEqual(readdirSync(out), []);
    } finally {
      delete env.FAKE_HELPER_DETECTED;
    }
  });

  test('500 paragraphs go in batches, in order, the bar moving', async () => {
    const before = requests().length;
    const sent = () =>
      requests()
        .slice(before)
        .filter((line) => line.startsWith('translate '));
    const text = longText(500 * 60);
    // Every step the tool reports, with the batches sent by then: how many
    // the queue passes on depends on how fast this machine is.
    const steps: { percent: number | null; batches: number }[] = [];
    const { job, outputs, progress } = await translate(
      document('book.txt', text),
      {},
      (percent) => steps.push({ percent, batches: sent().length }),
    );
    assert.equal(job.status, 'done', job.error ?? '');
    const batches = sent();
    assert.ok(batches.length >= 5, `${batches.length} batches`);
    const result = readFileSync(outputs[0], 'utf8');
    const expected = text
      .split('\n\n')
      .map((paragraph) => `[fr] ${paragraph.trim()}`)
      .join('\n\n');
    assert.equal(result, `${expected}\n`);
    // The bar moves on once after each batch, before the next one is sent.
    const moves = steps.filter((step) => step.batches > 0);
    assert.deepEqual(
      moves.map((step) => step.batches),
      batches.map((_, i) => i + 1),
    );
    const percents = steps.map((step) => step.percent ?? -1);
    assert.equal(percents[0], 0);
    assert.equal(percents.at(-1), 100);
    for (let i = 1; i < moves.length; i += 1) {
      assert.ok(moves[i].percent! > moves[i - 1].percent!);
    }
    for (let i = 1; i < percents.length; i += 1) {
      assert.ok(percents[i] >= percents[i - 1]);
    }
    // What the queue passes on starts and ends there too, and never goes back.
    assert.equal(progress[0], 0);
    assert.equal(progress.at(-1), 100);
    for (let i = 1; i < progress.length; i += 1) {
      assert.ok(progress[i] >= progress[i - 1]);
    }
  });

  test('a document with no words is said plainly, and nothing is saved', async () => {
    const { job, out } = await translate(
      document('numbers.txt', '1 2 3\n\n4.5\n'),
      {},
    );
    assert.equal(job.status, 'failed');
    assert.equal(job.error, NO_WORDS);
    assert.deepEqual(readdirSync(out), []);
  });

  test('a kind of file it can’t read is refused in words', async () => {
    const { job } = await translate(document('photo.jpg', 'x'), {});
    assert.equal(job.status, 'failed');
    assert.match(job.error ?? '', /can’t read this kind of file/);
  });
});
