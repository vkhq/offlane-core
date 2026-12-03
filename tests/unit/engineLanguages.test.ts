// SPDX-License-Identifier: GPL-3.0-or-later
// Adding a language to Tesseract or to Mozilla's translation engine: which
// languages each offers and in what order, which parts a language is, what
// Settings › Engines offers beside Remove, and main's side against a local
// fake release with a fake catalog (nothing real is downloaded): a
// language's sheet lists exactly what is fetched, the engine lists the
// language once it is here, and a page can name nothing else.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
  type EngineFamily,
  engineFamilies,
  familyAction,
  familyDownload,
  familyState,
  secondEngineLabel,
} from '../../shared/engineDownloads';
import {
  addWords,
  engineLanguages,
  languageEngine,
  languageKey,
  languageParts,
  languageRows,
  languageSheetTitle,
  languagesTitle,
  needsLanguage,
} from '../../shared/engineLanguages';
import type { DownloadPart, EngineOffer } from '../../shared/engines';
import type { MacState } from '../../shared/helper/reasons';
import { EngineDownloads } from '../../main/engines/downloads';
import { Engines } from '../../main/engines/index';
import { InstalledEngines } from '../../main/engines/installed';
import { Tesseract } from '../../main/engines/tesseract';
import { MozillaTranslation } from '../../main/engines/translation';
import type { PublishedPart } from '../../main/toolkits/parts';

const MB = 1024 * 1024;

const part = (id: string, bytes = MB): DownloadPart => ({
  id,
  name: id,
  role: 'language',
  version: '1',
  bytes,
  licence: { name: 'MIT', url: 'https://spdx.org/licenses/MIT.html' },
  madeBy: 'Tests',
  sha256: '0'.repeat(64),
});

describe('which engines take languages one by one', () => {
  test('Tesseract and Mozilla’s, by their own area only', () => {
    assert.ok(languageEngine('text', 'tesseract'));
    assert.ok(languageEngine('translation', 'mozilla-translation'));
    assert.equal(languageEngine('speech', 'whisper-small'), undefined);
    assert.equal(languageEngine('translation', 'tesseract'), undefined);
    assert.equal(languageEngine('text', 'macos'), undefined);
    assert.equal(languageEngine(null, 'tesseract'), undefined);
    assert.equal(languageEngine('text', { id: 'tesseract' }), undefined);
  });

  test('Mozilla’s has no language of its own, so one is chosen first', () => {
    assert.equal(needsLanguage('translation', 'mozilla-translation'), true);
    assert.equal(needsLanguage('text', 'tesseract'), false);
    assert.equal(needsLanguage('speech', 'whisper-small'), false);
  });
});

describe('the parts of a language', () => {
  const published = (ids: string[]) => (id: string) => ids.includes(id);

  test('Tesseract: its fast file, by the app’s code', () => {
    const offered = published(['tessdata-fast-fra', 'tessdata-fast-eng']);
    assert.deepEqual(languageParts('tesseract', 'fr', offered), [
      'tessdata-fast-fra',
    ]);
    assert.deepEqual(languageParts('tesseract', 'en', offered), [
      'tessdata-fast-eng',
    ]);
    // Not published here, or not one of its languages.
    assert.equal(languageParts('tesseract', 'de', offered), null);
    assert.equal(languageParts('tesseract', 'fra', offered), null);
    assert.equal(languageParts('tesseract', 'osd', offered), null);
  });

  test('Mozilla: the directions to and from English that are published', () => {
    const offered = published([
      'translation-fr-en',
      'translation-en-fr',
      'translation-ja-en',
      'translation-en-zh-Hant',
    ]);
    assert.deepEqual(languageParts('mozilla-translation', 'fr', offered), [
      'translation-fr-en',
      'translation-en-fr',
    ]);
    assert.deepEqual(languageParts('mozilla-translation', 'ja', offered), [
      'translation-ja-en',
    ]);
    assert.deepEqual(languageParts('mozilla-translation', 'zh-Hant', offered), [
      'translation-en-zh-Hant',
    ]);
    // English is what every other goes through, not one to add.
    assert.equal(languageParts('mozilla-translation', 'en', offered), null);
    assert.equal(languageParts('mozilla-translation', 'de', offered), null);
  });

  test('a crafted code names nothing', () => {
    const everything = () => true;
    for (const code of [
      '../fr',
      'fr/../../x',
      'fr-en',
      'en-fr',
      '',
      'x'.repeat(200),
      7,
      null,
      undefined,
      { toString: () => 'fr' },
    ]) {
      assert.equal(
        languageParts('mozilla-translation', code, everything),
        null,
        String(code),
      );
      assert.equal(
        languageParts('tesseract', code, everything),
        null,
        String(code),
      );
    }
    assert.equal(languageParts('whisper-small', 'fr', everything), null);
  });
});

describe('the language sheet', () => {
  const sizes: Record<string, number> = {
    'tessdata-fast-eng': 4 * MB,
    'tessdata-fast-fra': MB,
    'tessdata-fast-deu': 2 * MB,
    'translation-fr-en': 20 * MB,
    'translation-en-fr': 22 * MB,
    'translation-de-en': 20 * MB,
  };
  const lookup = (id: string) =>
    sizes[id] === undefined ? null : part(id, sizes[id]);

  test('Tesseract’s: each language published here, ticked when here', () => {
    const list = engineLanguages(
      'tesseract',
      Object.keys(sizes),
      lookup,
      (id) => id === 'tessdata-fast-eng' || id === 'tessdata-best-deu',
    );
    assert.deepEqual(
      list.sort((a, b) => a.code.localeCompare(b.code)),
      [
        // Its better file counts: the engine reads whichever is there.
        { code: 'de', bytes: 2 * MB, downloaded: true },
        { code: 'en', bytes: 4 * MB, downloaded: true },
        { code: 'fr', bytes: MB, downloaded: false },
      ],
    );
  });

  test('Mozilla’s: both directions, ticked once both are here', () => {
    const list = engineLanguages(
      'mozilla-translation',
      Object.keys(sizes),
      lookup,
      (id) => id === 'translation-fr-en' || id === 'translation-de-en',
    );
    assert.deepEqual(
      list.sort((a, b) => a.code.localeCompare(b.code)),
      [
        { code: 'de', bytes: 20 * MB, downloaded: true },
        { code: 'fr', bytes: 42 * MB, downloaded: false },
      ],
    );
  });

  test('the person’s languages first, then the rest by name', () => {
    const languages = ['ja', 'fr', 'de', 'mi', 'en', 'es'].map((code) => ({
      code,
      bytes: MB,
      downloaded: false,
    }));
    assert.deepEqual(
      languageRows(languages, ['de-CH', 'fr-FR']).map((row) => row.name),
      ['German', 'French', 'English', 'Japanese', 'Māori', 'Spanish'],
    );
  });

  test('a search finds a name, without its accents, or a code', () => {
    const languages = ['ja', 'fr', 'de', 'mi'].map((code) => ({
      code,
      bytes: MB,
      downloaded: false,
    }));
    const found = (search: string) =>
      languageRows(languages, [], search).map((row) => row.code);
    assert.deepEqual(found('germ'), ['de']);
    assert.deepEqual(found('  MAORI '), ['mi']);
    assert.deepEqual(found('ja'), ['ja']);
    assert.deepEqual(found('nothing like it'), []);
    assert.deepEqual(found(''), ['fr', 'de', 'ja', 'mi']);
  });

  test('says what it is for', () => {
    assert.equal(
      languagesTitle({ name: 'Tesseract' }),
      'Add a Language to Tesseract',
    );
    assert.equal(
      languageSheetTitle({ name: 'Tesseract' }, 'fr'),
      'Download French for Tesseract',
    );
    assert.equal(addWords('tesseract'), 'Add Language…');
    assert.equal(addWords('mozilla-translation'), 'Add Languages…');
    assert.equal(languageKey('tesseract', 'fr'), 'tesseract/fr');
  });

  test('Mozilla’s engine offered alone says a language comes first', () => {
    const offer: EngineOffer = {
      id: 'mozilla-translation',
      kind: 'download',
      area: 'translation',
      name: 'Mozilla Translation',
      ready: false,
      reason: null,
      download: { parts: [part('translation-engine')], bytes: 2 * MB },
      onDisk: null,
    };
    assert.deepEqual(secondEngineLabel(offer), {
      shown: 'Download Mozilla Translation…',
      spoken: 'Download Mozilla Translation…',
    });
  });
});

describe('Settings › Engines', () => {
  const catalog = [
    { id: 'tesseract', program: null },
    { id: 'tessdata-fast-eng', program: 'tesseract' },
    { id: 'tessdata-fast-fra', program: 'tesseract' },
    { id: 'translation-engine', program: null },
    { id: 'translation-fr-en', program: 'translation-engine' },
    { id: 'translation-en-fr', program: 'translation-engine' },
  ];
  const names: Record<string, string> = {
    tesseract: 'Tesseract',
    'tessdata-fast-eng': 'English',
    'tessdata-fast-fra': 'French',
    'translation-engine': 'Mozilla Translation Engine',
    'translation-fr-en': 'French → English',
    'translation-en-fr': 'English → French',
  };
  const families = (installed: string[]) =>
    engineFamilies({
      catalog,
      part: (id) =>
        names[id]
          ? {
              ...part(id),
              name: names[id],
              role: catalog.find((one) => one.id === id)?.program
                ? 'language'
                : 'program',
            }
          : null,
      installed: (id) =>
        installed.includes(id)
          ? { version: '1', bytes: MB, update: false }
          : null,
      progress: () => ({
        bytes: 1,
        installed: false,
        busy: false,
        state: { state: 'idle' },
      }),
      tools: () => [],
    });
  const family = (installed: string[], id: string) =>
    families(installed).find((one) => one.id === id)!;

  test('Tesseract: Download… until it is here, then Add Language…', () => {
    assert.deepEqual(familyAction(family([], 'tesseract')), {
      kind: 'download',
      id: 'tesseract',
      area: 'text',
    });
    const here = family(
      ['tesseract', 'tessdata-fast-eng', 'tessdata-fast-fra'],
      'tesseract',
    );
    assert.deepEqual(familyAction(here), {
      kind: 'languages',
      id: 'tesseract',
      area: 'text',
      words: 'Add Language…',
    });
    assert.equal(familyState(here), 'English ✓ · French ✓');
    // Each language is its own row, to remove on its own.
    assert.deepEqual(
      here.parts.filter((one) => one.role !== 'program').map((one) => one.id),
      ['tessdata-fast-eng', 'tessdata-fast-fra'],
    );
  });

  test('Mozilla: Add Languages… from the start, as its program alone does nothing', () => {
    assert.deepEqual(familyAction(family([], 'translation-engine')), {
      kind: 'languages',
      id: 'mozilla-translation',
      area: 'translation',
      words: 'Add Languages…',
    });
    const here = family(
      ['translation-engine', 'translation-en-fr', 'translation-fr-en'],
      'translation-engine',
    );
    assert.equal(familyState(here), 'French → English ✓ · English → French ✓');
  });

  test('nothing is offered for a program not built for this Mac', () => {
    const none = engineFamilies({
      catalog,
      part: () => null,
      installed: () => null,
      progress: () => ({
        bytes: 1,
        installed: false,
        busy: false,
        state: { state: 'idle' },
      }),
      tools: () => [],
    }).find((one) => one.id === 'tesseract')!;
    assert.equal(familyAction(none), null);
  });

  test('Cancel stops the download under way, an engine’s or a language’s', () => {
    const tesseract: Pick<EngineFamily, 'engines' | 'adds'> = family(
      [],
      'tesseract',
    );
    const going = { state: 'downloading', received: 1, total: 2 } as const;
    assert.deepEqual(familyDownload(tesseract, { tesseract: going }), {
      area: 'text',
      id: 'tesseract',
    });
    assert.deepEqual(familyDownload(tesseract, { 'tesseract/fr': going }), {
      area: 'text',
      id: 'tesseract',
      language: 'fr',
    });
    // Another engine's language, or one that failed, isn't this one's.
    assert.equal(
      familyDownload(tesseract, {
        'mozilla-translation/fr': going,
        'tesseract/de': { state: 'error', message: 'No.' },
      }),
      null,
    );
  });
});

// Main's side, against a local fake release.

const sha256 = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');

const capableMac: MacState = {
  status: 'known',
  capabilities: {
    macos: '26.4',
    text: { available: true, languages: ['en-US'] },
    subject: { available: true },
    speech: { available: true, languages: ['en-US'], installed: ['en-US'] },
    translation: { available: true, languages: ['en', 'fr'] },
    model: { availability: 'available', contextSize: 4096 },
  },
};

describe('downloading a language', () => {
  const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'engine-lang-')));
  const files: Record<string, Buffer> = {};
  const stalls = new Set<string>();
  const requests: string[] = [];
  let base = '';
  let server: http.Server;

  before(async () => {
    server = http.createServer((request, response) => {
      const name = decodeURIComponent(
        new URL(request.url ?? '/', 'http://x').pathname,
      ).slice(1);
      requests.push(name);
      const body = files[name];
      if (!body) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { 'Content-Length': body.length });
      if (stalls.has(name)) response.write(body.subarray(0, 100));
      else response.end(body);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.closeAllConnections();
    server.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  let counter = 0;
  /** Tesseract with three languages, Mozilla's engine with three
   *  directions, and a language file that belongs to another program, as
   *  a fresh release. */
  const setUp = () => {
    const n = ++counter;
    const release = `r${n}`;
    const rows: [string, string | null, PublishedPart['role'], string][] = [
      ['tesseract', null, 'program', 'tesseract'],
      ['tessdata-fast-eng', 'tesseract', 'language', 'eng.traineddata'],
      ['tessdata-fast-fra', 'tesseract', 'language', 'fra.traineddata'],
      // Named as Tesseract's would be, but run by another program.
      ['tessdata-fast-deu', 'whisper-cpp', 'language', 'deu.traineddata'],
      ['whisper-cpp', null, 'program', 'whisper-cli'],
      ['translation-engine', null, 'program', 'engine.wasm'],
      ['translation-fr-en', 'translation-engine', 'language', 'fren.bin'],
      ['translation-en-fr', 'translation-engine', 'language', 'enfr.bin'],
      ['translation-de-en', 'translation-engine', 'language', 'deen.bin'],
    ];
    const catalog = rows.map(([id, program, role, as]): PublishedPart => {
      const bytes = Buffer.alloc(500 + id.length, n);
      files[`${release}/${id}.bin`] = bytes;
      return {
        id,
        name: id,
        role,
        program,
        version: '1',
        release,
        licence: { name: 'MIT', url: 'https://spdx.org/licenses/MIT.html' },
        madeBy: 'Tests',
        targets: ['any'],
        files: [
          {
            name: `${id}.bin`,
            as,
            size: bytes.length,
            hash: { sha256: sha256(bytes) },
          },
        ],
        contents: [as],
      };
    });
    const root = path.join(tmp, `root-${n}`);
    const installed = new InstalledEngines({
      root,
      target: 'mac-arm64',
      catalog,
      url: (from, name) => `${base}/${from}/${name}`,
      freeBytes: async () => 1e15,
    });
    const tesseract = new Tesseract({ parts: installed, catalog });
    const mozilla = new MozillaTranslation({
      published: ['fr-en', 'en-fr', 'de-en'],
      installed: (id) => installed.installed(id),
      start: () => {
        throw new Error('No worker in tests.');
      },
    });
    const tools = [
      { id: 'extract-text', name: 'Extract Text', area: 'text' as const },
      { id: 'translate', name: 'Translate', area: 'translation' as const },
    ];
    const engines = new Engines({
      tools,
      mac: () => capableMac,
      run: () => Promise.reject(new Error('No helper in tests.')),
      part: (id) => installed.part(id),
      installed: (id) => installed.installedBytes(id),
      languages: (id) =>
        id === 'tesseract'
          ? tesseract.languages()
          : id === 'mozilla-translation'
            ? mozilla.languages()
            : null,
    });
    const downloads = new EngineDownloads({
      parts: installed,
      catalog,
      tools,
      offers: (id) => engines.offersFor(id),
    });
    return { release, root, installed, engines, downloads };
  };

  const settled = async (installed: InstalledEngines) => {
    for (let tries = 0; tries < 400; tries++) {
      if (
        ![
          'tesseract',
          'tessdata-fast-eng',
          'tessdata-fast-fra',
          'translation-engine',
          'translation-fr-en',
          'translation-en-fr',
        ].some((id) => installed.busy(id))
      ) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail('The download never finished.');
  };

  const offer = (engines: Engines, toolId: string, id: string) =>
    engines.offersFor(toolId).find((one) => one.id === id);

  test('Tesseract’s languages, each with its size, its own language ticked', async () => {
    const { installed, downloads } = setUp();
    await installed.install(['tesseract', 'tessdata-fast-eng']);
    const list = downloads.languages('text', 'tesseract');
    assert.deepEqual(list.engine, {
      id: 'tesseract',
      area: 'text',
      name: 'Tesseract',
    });
    // German's file is another program's, so it isn't offered.
    assert.deepEqual(
      list.languages.map((one) => [one.code, one.downloaded]).sort(),
      [
        ['en', true],
        ['fr', false],
      ],
    );
  });

  test('the sheet lists what is fetched, and the menu lists it after', async () => {
    const { release, installed, engines, downloads } = setUp();
    // Nothing yet: the engine comes with it, so it can run afterwards.
    assert.deepEqual(
      (await downloads.sheet('text', 'tesseract', 'fr')).parts.map(
        (one) => one.id,
      ),
      ['tesseract', 'tessdata-fast-eng', 'tessdata-fast-fra'],
    );
    await installed.install(['tesseract', 'tessdata-fast-eng']);
    assert.deepEqual(offer(engines, 'extract-text', 'tesseract')?.languages, [
      'en',
    ]);
    const sheet = await downloads.sheet('text', 'tesseract', 'fr');
    assert.equal(sheet.language, 'fr');
    assert.deepEqual(
      sheet.parts.map((one) => one.id),
      ['tessdata-fast-fra'],
    );
    const before = requests.length;
    await downloads.start('text', 'tesseract', 'fr');
    await settled(installed);
    assert.deepEqual(requests.slice(before), [
      `${release}/tessdata-fast-fra.bin`,
    ]);
    // Without a restart: the engine's offer is worked out afresh.
    assert.deepEqual(
      offer(engines, 'extract-text', 'tesseract')?.languages?.toSorted(),
      ['en', 'fr'],
    );
    assert.deepEqual(downloads.view().downloads, {});
    // Here now: nothing more to fetch for it.
    assert.deepEqual(
      (await downloads.sheet('text', 'tesseract', 'fr')).parts,
      [],
    );
  });

  test('Mozilla: the engine and both directions, then it translates them', async () => {
    const { installed, engines, downloads } = setUp();
    const list = downloads.languages('translation', 'mozilla-translation');
    assert.deepEqual(list.languages.map((one) => one.code).sort(), [
      'de',
      'fr',
    ]);
    const sheet = await downloads.sheet(
      'translation',
      'mozilla-translation',
      'fr',
    );
    assert.deepEqual(
      sheet.parts.map((one) => one.id),
      ['translation-engine', 'translation-fr-en', 'translation-en-fr'],
    );
    await downloads.start('translation', 'mozilla-translation', 'fr');
    await settled(installed);
    const mozilla = offer(engines, 'translate', 'mozilla-translation');
    assert.equal(mozilla?.ready, true);
    assert.deepEqual(mozilla?.languages?.toSorted(), ['en', 'fr']);
    assert.equal(
      downloads
        .languages('translation', 'mozilla-translation')
        .languages.find((one) => one.code === 'fr')?.downloaded,
      true,
    );
    // Removing one direction takes it off the list of that language.
    await downloads.remove('translation-en-fr');
    assert.equal(
      downloads
        .languages('translation', 'mozilla-translation')
        .languages.find((one) => one.code === 'fr')?.downloaded,
      false,
    );
  });

  test('stopping a language’s download keeps nothing of it', async () => {
    const { release, root, installed, downloads } = setUp();
    await installed.install(['tesseract', 'tessdata-fast-eng']);
    stalls.add(`${release}/tessdata-fast-fra.bin`);
    await downloads.start('text', 'tesseract', 'fr');
    assert.equal(
      downloads.view().downloads[languageKey('tesseract', 'fr')]?.state,
      'downloading',
    );
    // The engine itself isn't said to be downloading.
    assert.equal(downloads.view().downloads.tesseract, undefined);
    downloads.cancel('text', 'tesseract', 'fr');
    await settled(installed);
    assert.equal(installed.installed('tessdata-fast-fra'), null);
    assert.ok(installed.installed('tesseract'));
    assert.deepEqual(downloads.view().downloads, {});
    const left = readdirSync(root, { recursive: true })
      .map(String)
      .filter((name) => /\.(download|staging|resume)-/.test(name));
    assert.deepEqual(left, []);
  });

  test('a language that fails says so, until it is removed or tried again', async () => {
    const { release, installed, downloads } = setUp();
    await installed.install(['tesseract', 'tessdata-fast-eng']);
    delete files[`${release}/tessdata-fast-fra.bin`];
    await downloads.start('text', 'tesseract', 'fr');
    await settled(installed);
    const key = languageKey('tesseract', 'fr');
    assert.equal(downloads.view().downloads[key]?.state, 'error');
    // Its engine is fine, and isn't said to have failed.
    assert.equal(downloads.view().downloads.tesseract, undefined);
    await downloads.remove('tesseract');
    assert.deepEqual(downloads.view().downloads, {});
  });

  test('a second press starts nothing more', async () => {
    const { release, installed, downloads } = setUp();
    const before = requests.length;
    await Promise.all([
      downloads.start('translation', 'mozilla-translation', 'fr'),
      downloads.start('translation', 'mozilla-translation', 'fr'),
      downloads.start('translation', 'mozilla-translation', 'fr'),
    ]);
    await settled(installed);
    assert.deepEqual(requests.slice(before).toSorted(), [
      `${release}/translation-en-fr.bin`,
      `${release}/translation-engine.bin`,
      `${release}/translation-fr-en.bin`,
    ]);
  });

  test('a page can name only a language the engine’s program has', async () => {
    const { installed, downloads } = setUp();
    const before = requests.length;
    for (const [area, id, language] of [
      // German's file is run by another program.
      ['text', 'tesseract', 'de'],
      ['text', 'tesseract', 'fra'],
      ['text', 'tesseract', '../fr'],
      ['text', 'tesseract', 'x'.repeat(200)],
      ['text', 'tesseract', null],
      ['text', 'tesseract', 7],
      ['text', 'tesseract', { toString: () => 'fr' }],
      ['translation', 'mozilla-translation', 'en'],
      ['translation', 'mozilla-translation', 'fr-en'],
      ['translation', 'mozilla-translation', 'it'],
    ] as const) {
      await assert.rejects(
        downloads.sheet(area, id, language),
        /That language can’t be downloaded here/,
        String(language),
      );
      await assert.rejects(
        downloads.start(area, id, language),
        /That language can’t be downloaded here/,
      );
      assert.throws(
        () => downloads.cancel(area, id, language),
        /That language can’t be downloaded here/,
      );
    }
    // An engine whose languages don't come one by one, or none known.
    for (const [area, id] of [
      ['speech', 'whisper-small'],
      ['text', 'macos'],
      ['translation', 'tesseract'],
      ['text', '../tesseract'],
    ] as const) {
      assert.throws(() => downloads.languages(area, id), /can’t be/);
      await assert.rejects(downloads.sheet(area, id, 'fr'), /can’t be/);
    }
    assert.equal(requests.length, before);
    assert.equal(installed.busy('tessdata-fast-deu'), false);
  });
});
