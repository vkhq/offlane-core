// A language option whose choices are what this Mac can do: the page may
// hold any code, but a run takes only one from main's list, and nothing at
// all from a tool this Mac can't run.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { type ToolHandler, ToolQueue } from '../../main/tools/queue';
import {
  type MacChoices,
  type Reason,
  toolReason,
} from '../../shared/helper/reasons';
import {
  defaultValues,
  defineOptions,
  macChoice,
  macChoiceProblem,
  parseValues,
  select,
  type Setting,
  shownWhen,
  summarizeOptions,
} from '../../shared/tools';
import { rememberable } from '../../shared/launcher/launch';
import { differsFromDefaults } from '../../shared/toolSettings';
import { options as transcribe } from '../../tools/text/transcribe/options';
import { options as translate } from '../../tools/text/translate/options';
import { options as extractText } from '../../tools/text/extract-text/options';
import { options as burnIn } from '../../tools/video/burn-in-subtitles/options';

const options = defineOptions({
  from: macChoice('From', 'translation-languages', 'Detect Language'),
  to: macChoice('To', 'translation-languages'),
  source: select('Source', ['Mac', 'File']),
  spoken: shownWhen(macChoice('Spoken', 'speech-languages'), 'source', ['Mac']),
});

const choices: MacChoices = {
  'translation-languages': ['en', 'fr', 'de'],
  'speech-languages': ['en-US', 'fr-FR'],
};

describe('a language option from the Mac', () => {
  test('starts with none chosen, or automatic', () => {
    assert.deepEqual(defaultValues(options), {
      from: '',
      to: '',
      source: 'Mac',
      spoken: '',
    });
    assert.equal(options.from.automatic, 'Detect Language');
    assert.equal(options.to.automatic, undefined);
  });

  test('on the page, takes anything shaped as a language code', () => {
    assert.deepEqual(
      parseValues(options, { from: 'ja', to: 'fr', spoken: 'en-US' }),
      { from: 'ja', to: 'fr', source: 'Mac', spoken: 'en-US' },
    );
    for (const bad of ['fr; rm', '../fr', 'x'.repeat(36), 4, null, true]) {
      assert.equal(parseValues(options, { to: bad }).to, '');
    }
  });

  test('in main, takes only one from the Mac’s list', () => {
    assert.equal(parseValues(options, { to: 'fr' }, choices).to, 'fr');
    assert.equal(parseValues(options, { to: 'ja' }, choices).to, '');
    assert.equal(parseValues(options, { to: 'FR' }, choices).to, '');
    // A list of the wrong source doesn't count.
    assert.equal(parseValues(options, { to: 'en-US' }, choices).to, '');
    // Nothing, while the lists aren't known.
    assert.equal(parseValues(options, { to: 'fr' }, {}).to, '');
  });

  test('a forged language, or none where one is needed, is refused', () => {
    assert.equal(
      macChoiceProblem(
        options,
        { from: '', to: 'fr', spoken: 'en-US' },
        choices,
      ),
      null,
    );
    for (const raw of [
      { to: 'ja', spoken: 'en-US' },
      { to: 'fr', spoken: 'tlh' },
      { from: 'xx', to: 'fr', spoken: 'en-US' },
      { to: '', spoken: 'en-US' },
      { spoken: 'en-US' },
      { to: ['fr'], spoken: 'en-US' },
      { to: 'fr', spoken: 'en-US', from: 7 },
    ]) {
      assert.match(
        macChoiceProblem(options, raw, choices) ?? '',
        /This Mac can’t work in that language\. Choose another under \w+\./,
        JSON.stringify(raw),
      );
    }
    assert.ok(macChoiceProblem(options, { to: 'fr', spoken: 'en-US' }, {}));
  });

  test('one hidden is never asked for', () => {
    assert.equal(
      macChoiceProblem(options, { to: 'fr', source: 'File' }, choices),
      null,
    );
  });

  test('summarized by name, and remembered as other choices are', () => {
    assert.deepEqual(
      summarizeOptions(options, {
        from: '',
        to: 'fr',
        source: 'Mac',
        spoken: 'en-US',
      }),
      ['Detect Language', 'French', 'Mac', 'English (US)'],
    );
    assert.ok(rememberable(options, 'to'));
  });

  test('one picked for the person isn’t a change to put back', () => {
    const defaults = defaultValues(options);
    assert.equal(
      differsFromDefaults(options, { ...defaults, to: 'fr' }),
      false,
    );
    assert.equal(
      differsFromDefaults(options, { ...defaults, from: 'de' }),
      true,
    );
  });

  test('the tools that use macOS offer the Mac’s languages', () => {
    assert.equal(transcribe.language.kind, 'macChoice');
    assert.equal(transcribe.language.source, 'speech-languages');
    assert.equal(extractText.language.automatic, 'Automatic');
    assert.equal(extractText.language.source, 'text-languages');
    assert.equal(translate.from.automatic, 'Detect Language');
    assert.equal(translate.to.source, 'translation-languages');
    assert.equal(burnIn.language.kind, 'macChoice');
    const language: Setting = burnIn.language;
    assert.deepEqual(language.when, {
      option: 'subtitles',
      is: ['Transcribe'],
    });
  });
});

describe('a run of a tool that uses macOS', () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'mac-choice-')));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'notes.txt');
  writeFileSync(input, 'Bonjour');

  const ran: Record<string, unknown>[] = [];
  const handler: ToolHandler<typeof options> = {
    options,
    run: async ({ values }) => {
      ran.push(values);
    },
  };

  function queue(reason: () => Reason | null, lists: () => MacChoices) {
    return new ToolQueue({
      handlers: new Map([['translate', handler as unknown as ToolHandler]]),
      getFfmpeg: () => null,
      getOutputDir: () => dir,
      macReason: (toolId) => (toolId === 'translate' ? reason() : null),
      macChoices: lists,
    });
  }

  const request = (values: Record<string, unknown>) => ({
    files: [input],
    links: [],
    values,
  });

  test('runs with a language the Mac has', async () => {
    const tools = queue(
      () => null,
      () => choices,
    );
    const [job] = tools.run(
      'translate',
      request({ to: 'fr', spoken: 'fr-FR' }),
    );
    assert.equal(job.status, 'queued');
    for (let i = 0; i < 50 && ran.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(ran[0]?.to, 'fr');
  });

  test('refuses a forged language before anything starts', () => {
    const tools = queue(
      () => null,
      () => choices,
    );
    assert.throws(
      () => tools.run('translate', request({ to: 'ja', spoken: 'fr-FR' })),
      /This Mac can’t work in that language/,
    );
    assert.deepEqual(tools.list(), []);
  });

  test('refuses with the reason when this Mac can’t run the tool', () => {
    for (const status of ['checking', 'unknown'] as const) {
      const tools = queue(
        () => toolReason('Translate', ['translation'], { status }),
        () => ({}),
      );
      assert.throws(
        () => tools.run('translate', request({ to: 'fr', spoken: 'fr-FR' })),
        (error: Error) =>
          error.message ===
          toolReason('Translate', ['translation'], { status })?.words,
      );
      assert.deepEqual(tools.list(), []);
    }
  });
});
