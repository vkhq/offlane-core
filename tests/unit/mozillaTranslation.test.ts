// SPDX-License-Identifier: GPL-3.0-or-later
// Translate on Mozilla's engine: which models a translation takes (through
// English where no model joins two languages), the small detector behind
// "Detect Language", the worker's work on a fake engine and tiny fake
// models (every file checked against its hash first), main's side of the
// worker (one request at a time, cancelled, timed out, crashed, let go of
// when idle), and the tool run end to end through the queue.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';

import { Engines, setEngines } from '../../main/engines';
import {
  ENGINE_PART,
  MozillaTranslation,
  type TranslationWorkerHandle,
  modelFiles,
} from '../../main/engines/translation';
import {
  type FileRef,
  type TranslateRequest,
  TranslationService,
  directionLanguages,
  isTranslateRequest,
  sentenceLines,
} from '../../main/engines/translationWorker';
import { HelperError } from '../../main/helper/run';
import { type ToolHandler, ToolQueue } from '../../main/tools/queue';
import { publishedParts } from '../../main/toolkits/publishedParts';
import { languageChoices } from '../../shared/engines';
import type { MacState } from '../../shared/helper/reasons';
import { macChoices } from '../../shared/helper/reasons';
import { detectLanguage } from '../../shared/text/detectLanguage';
import {
  directionPart,
  languagesOf,
  partDirection,
  routeDownload,
  routeOf,
  routeStatus,
  sourcesOf,
  splitDirection,
} from '../../shared/text/translationRoutes';
import type { ToolJob } from '../../shared/tools';
import handler from '../../tools/text/translate/handler';
import {
  pairProblem,
  translateProblem,
} from '../../tools/text/translate/problems';
import { freshDir } from '../fixtures/texts';

const sha = (data: string | Uint8Array) =>
  createHash('sha256').update(data).digest('hex');

const fakeEngine = path.resolve(__dirname, '../fakes/bergamot.cjs');

type Stats = {
  loads: number;
  models: number;
  deleted: number;
  translations: number;
};
const stats = () =>
  (globalThis as { fakeBergamot?: Stats }).fakeBergamot ?? {
    loads: 0,
    models: 0,
    deleted: 0,
    translations: 0,
  };

/** Installed parts as the engines' folder would hold them: the fake engine
 *  and a tiny fake model for each direction, by part id. */
function installParts(directions: string[]) {
  const root = freshDir('engines');
  const parts = new Map<
    string,
    { dir: string; files: Record<string, string> }
  >();
  const put = (id: string, files: Record<string, string | Uint8Array>) => {
    const dir = path.join(root, id);
    mkdirSync(dir, { recursive: true });
    const hashes: Record<string, string> = {};
    for (const [name, data] of Object.entries(files)) {
      writeFileSync(path.join(dir, name), data);
      hashes[name] = sha(data);
    }
    parts.set(id, { dir, files: hashes });
  };
  put(ENGINE_PART, {
    'bergamot-translator.js': readFileSync(fakeEngine),
    'bergamot-translator.wasm': new Uint8Array([0, 97, 115, 109]),
  });
  for (const direction of directions) {
    const [from, to] = splitDirection(direction)!;
    const short = `${from}${to}`.replace(/-Han[st]/g, '');
    const vocabs: Record<string, string> = direction.includes('zh')
      ? { [`srcvocab.${short}.spm`]: 'src', [`trgvocab.${short}.spm`]: 'trg' }
      : { [`vocab.${short}.spm`]: 'vocab' };
    put(directionPart(direction), {
      [`model.${short}.intgemm.alphas.bin`]: `FAKE-MODEL ${from} ${to}`,
      [`lex.50.50.${short}.s2t.bin`]: 'lex',
      ...vocabs,
    });
  }
  return parts;
}

/** A worker that does its work in this process, as the real one does in
 *  its own: what main sends goes through the same check. */
function inProcessWorker(service = new TranslationService()) {
  const started: {
    killed: boolean;
    sent: TranslateRequest[];
    /** Ends the worker by itself, as a crash would. */
    crash: () => void;
  }[] = [];
  const start = (): TranslationWorkerHandle => {
    const record = {
      killed: false,
      sent: [] as TranslateRequest[],
      crash: () => {
        for (const one of listeners.exit) one(1);
      },
    };
    started.push(record);
    const listeners: {
      message: ((raw: unknown) => void)[];
      exit: ((code: number) => void)[];
    } = {
      message: [],
      exit: [],
    };
    return {
      postMessage(raw) {
        if (!isTranslateRequest(raw)) return;
        record.sent.push(raw);
        void service.handle(raw).then((answer) => {
          if (!record.killed) for (const one of listeners.message) one(answer);
        });
      },
      kill() {
        if (record.killed) return false;
        record.killed = true;
        setTimeout(() => {
          for (const one of listeners.exit) one(0);
        }, 0);
        return true;
      },
      on(event: 'message' | 'exit', listener: (value: never) => void) {
        listeners[event].push(listener as never);
        return this;
      },
    } as TranslationWorkerHandle;
  };
  return { start, started };
}

/** Every direction Mozilla's models are published for. */
const published = publishedParts.flatMap((part) => {
  const direction =
    part.program === ENGINE_PART ? partDirection(part.id) : null;
  return direction ? [direction] : [];
});

describe('the models a translation takes', () => {
  const have =
    (...directions: string[]) =>
    (one: string) =>
      directions.includes(one);

  test('a direction’s languages, scripts and all', () => {
    assert.deepEqual(splitDirection('fr-en'), ['fr', 'en']);
    assert.deepEqual(splitDirection('zh-Hant-en'), ['zh-Hant', 'en']);
    assert.deepEqual(splitDirection('en-zh-Hans'), ['en', 'zh-Hans']);
    assert.equal(splitDirection('en-en'), null);
    assert.equal(splitDirection('../en'), null);
    assert.equal(partDirection('translation-de-en'), 'de-en');
    assert.equal(partDirection('whisper-small'), null);
  });

  test('every published model is known as a direction, to or from English', () => {
    const models = publishedParts.filter(
      (part) => part.program === ENGINE_PART,
    );
    assert.ok(models.length > 100);
    assert.equal(published.length, models.length);
    for (const direction of published) {
      assert.ok(splitDirection(direction)!.includes('en'), direction);
    }
  });

  test('a direct model first, else through English, else none', () => {
    assert.deepEqual(routeOf('fr', 'en', have('fr-en')), ['fr-en']);
    assert.deepEqual(routeOf('fr', 'de', have('fr-en', 'en-de')), [
      'fr-en',
      'en-de',
    ]);
    assert.deepEqual(routeOf('fr', 'de', have('fr-de', 'fr-en', 'en-de')), [
      'fr-de',
    ]);
    assert.equal(routeOf('fr', 'de', have('fr-en')), null);
    assert.equal(routeOf('en', 'fr', have('fr-en')), null);
    assert.deepEqual(routeOf('fr', 'fr', have()), []);
  });

  test('installed, downloadable or not at all', () => {
    const installed = have('fr-en');
    const all = have(...published);
    assert.equal(routeStatus('fr', 'en', installed, all), 'installed');
    assert.equal(routeStatus('fr', 'de', installed, all), 'downloadable');
    // No Japanese → English is published: only the other way.
    assert.equal(routeStatus('ja', 'en', installed, all), 'unsupported');
    assert.equal(routeStatus('en', 'ja', installed, all), 'downloadable');
  });

  test('French → German downloads both halves, or the one still missing', () => {
    const all = have(...published);
    assert.deepEqual(routeDownload('fr', 'de', have(), all), [
      'translation-fr-en',
      'translation-en-de',
    ]);
    assert.deepEqual(routeDownload('fr', 'de', have('fr-en'), all), [
      'translation-en-de',
    ]);
    assert.deepEqual(
      routeDownload('fr', 'de', have('fr-en', 'en-de'), all),
      [],
    );
    assert.equal(routeDownload('ja', 'de', have(), all), null);
  });

  test('the languages offered are those of the models there', () => {
    assert.deepEqual(languagesOf(['fr-en', 'en-de']), ['fr', 'en', 'de']);
    assert.deepEqual(languagesOf([]), []);
    // German can't be translated from: only into.
    assert.deepEqual(sourcesOf(['fr-en', 'en-de']), ['fr', 'en']);
  });
});

describe('Detect Language on Mozilla’s engine', () => {
  const among = languagesOf(published);
  const samples: [string, string][] = [
    [
      'en',
      'The weather was cold, and we stayed in the house for the whole day with the children.',
    ],
    [
      'fr',
      'Le temps était froid et nous sommes restés à la maison avec les enfants pour la journée.',
    ],
    [
      'de',
      'Das Wetter war kalt, und wir sind mit den Kindern den ganzen Tag im Haus geblieben, weil es nicht aufhörte.',
    ],
    [
      'es',
      'El tiempo era frío y nos quedamos en la casa todo el día con los niños, pero no fue muy aburrido.',
    ],
    [
      'pt',
      'O tempo estava frio e ficamos em casa o dia todo com as crianças, mas não foi muito chato para ela.',
    ],
    [
      'it',
      'Il tempo era freddo e siamo rimasti a casa tutto il giorno con i bambini, ma non è stato noioso per loro.',
    ],
    [
      'nl',
      'Het weer was koud en we zijn de hele dag met de kinderen in het huis gebleven, maar het was niet saai.',
    ],
    [
      'sv',
      'Vädret var kallt och vi stannade inne i huset hela dagen med barnen, men det var inte tråkigt för oss.',
    ],
    [
      'pl',
      'Pogoda była zimna i zostaliśmy w domu przez cały dzień z dziećmi, ale nie było to nudne dla nich.',
    ],
    [
      'ru',
      'Погода была холодной, и мы весь день оставались дома с детьми, но это было не так скучно, как казалось.',
    ],
    [
      'uk',
      'Погода була холодною, і ми весь день залишалися вдома з дітьми, але це не було нудно для нас.',
    ],
    [
      'el',
      'Ο καιρός ήταν κρύος και μείναμε στο σπίτι όλη την ημέρα με τα παιδιά.',
    ],
    ['ja', '天気が寒かったので、私たちは一日中子供たちと家にいました。'],
    [
      'zh-Hant',
      '天氣很冷，所以我們整天和孩子們待在家裡，這樣說來時間過得很快。',
    ],
    [
      'ar',
      'كان الطقس باردا وبقينا في المنزل طوال اليوم مع الأطفال، ولكن هذا لم يكن مملا.',
    ],
    [
      'fa',
      'هوا سرد بود و ما تمام روز با بچه‌ها در خانه ماندیم، اما این برای ما کسل کننده نبود.',
    ],
    [
      'hi',
      'मौसम ठंडा था और हम पूरे दिन बच्चों के साथ घर में रहे, लेकिन यह हमारे लिए उबाऊ नहीं था।',
    ],
    ['th', 'อากาศหนาวและเราอยู่บ้านทั้งวันกับเด็กๆ แต่ก็ไม่น่าเบื่อเลย'],
  ];

  // Neighbours that share most of their words, told by what they don't.
  samples.push(
    [
      'da',
      'Vejret var koldt, og vi blev hjemme hele dagen med børnene, men det var ikke kedeligt for os efter det.',
    ],
    [
      'nb',
      'Været var kaldt, og vi ble hjemme hele dagen med barna, men det var ikke kjedelig for oss etter det.',
    ],
    [
      'id',
      'Cuaca sangat dingin dan kami tinggal di rumah sepanjang hari dengan anak-anak, tetapi itu tidak membosankan karena kami bisa bermain.',
    ],
    [
      'ms',
      'Cuaca sangat sejuk dan kami tinggal di rumah sepanjang hari dengan kanak-kanak, tetapi ia tidak membosankan kerana kami boleh bermain.',
    ],
    [
      'ca',
      'El temps era fred i ens vam quedar a casa tot el dia amb els nens, però no va ser gaire avorrit per a nosaltres.',
    ],
    [
      'gl',
      'O tempo estaba frío e quedamos na casa todo o día cos nenos, pero non foi moi aburrido para nós.',
    ],
    [
      'az',
      'Hava soyuq idi və bütün günü uşaqlarla evdə qaldıq, amma bu bizim üçün darıxdırıcı deyildi.',
    ],
    [
      'tr',
      'Hava soğuktu ve bütün gün çocuklarla evde kaldık, ama bu bizim için sıkıcı değildi çünkü oyun oynadık.',
    ],
    [
      'bg',
      'Времето беше студено и останахме вкъщи цял ден с децата, но това не беше скучно за нас, защото играхме игри.',
    ],
    [
      'sr',
      'Време је било хладно и остали смо код куће цео дан са децом, али нам није било досадно јер смо играли игре.',
    ],
    [
      'ur',
      'موسم ٹھنڈا تھا اور ہم پورا دن بچوں کے ساتھ گھر میں رہے، لیکن یہ ہمارے لیے بورنگ نہیں تھا۔',
    ],
    [
      'mr',
      'हवामान थंड होते आणि आम्ही दिवसभर मुलांसोबत घरी राहिलो, पण ते आमच्यासाठी कंटाळवाणे नव्हते.',
    ],
  );

  for (const [language, text] of samples) {
    test(`${language} is told`, () => {
      assert.equal(detectLanguage(text, among), language);
    });
  }

  test('between close neighbours, no guess rather than a wrong one', () => {
    const croatian =
      'Vrijeme je bilo hladno i ostali smo kod kuće cijeli dan s djecom, ali nam nije bilo dosadno jer smo igrali igre.';
    assert.ok(['hr', null].includes(detectLanguage(croatian, among)));
  });

  test('Simplified Chinese is told from Traditional', () => {
    const simplified =
      '天气很冷，所以我们整天和孩子们待在家里，这样说来时间过得很快。';
    assert.equal(detectLanguage(simplified, ['zh-Hans', 'zh-Hant']), 'zh-Hans');
    // Only Traditional can be translated from: Simplified isn't among them.
    assert.equal(detectLanguage(simplified, ['zh-Hant']), null);
  });

  test('too short, mixed, or not among the languages: not guessed', () => {
    assert.equal(detectLanguage('Hello.', among), null);
    assert.equal(detectLanguage('1234 5678 — 90 %', among), null);
    assert.equal(
      detectLanguage('The weather was cold and we stayed in the house.', [
        'fr',
        'de',
      ]),
      null,
    );
    // Korean has no models.
    assert.equal(
      detectLanguage(
        '날씨가 추워서 우리는 하루 종일 아이들과 집에 있었습니다.',
        among,
      ),
      null,
    );
  });

  test('words a run’s marks and links stand for don’t sway it', () => {
    const text =
      'Le ⟦0⟧temps⟦1⟧ était froid et nous sommes restés à la maison avec les enfants.';
    assert.equal(detectLanguage(text, among), 'fr');
  });
});

describe('the worker', () => {
  beforeEach(() => {
    delete (globalThis as { fakeBergamot?: Stats }).fakeBergamot;
  });

  /** A request for `directions` in turn, from files installed for them. */
  function request(
    parts: ReturnType<typeof installParts>,
    directions: string[],
    texts: string[],
    id = 1,
  ): TranslateRequest {
    const ref = (id: string, name: string): FileRef => {
      const part = parts.get(id)!;
      return { path: path.join(part.dir, name), sha256: part.files[name] };
    };
    return {
      type: 'translate',
      id,
      engine: {
        js: ref(ENGINE_PART, 'bergamot-translator.js'),
        wasm: ref(ENGINE_PART, 'bergamot-translator.wasm'),
      },
      steps: directions.map((direction) => ({
        direction,
        files: modelFiles(parts.get(directionPart(direction))!)!,
      })),
      texts,
    };
  }

  test('one model, or two through English, in order', async () => {
    const parts = installParts(['fr-en', 'en-de']);
    const service = new TranslationService();
    assert.deepEqual(
      await service.handle(request(parts, ['fr-en'], ['Bonjour.'])),
      { type: 'done', id: 1, texts: ['[en] Bonjour.'] },
    );
    assert.deepEqual(
      await service.handle(request(parts, ['fr-en', 'en-de'], ['Bonjour.'], 2)),
      { type: 'done', id: 2, texts: ['[de] [en] Bonjour.'] },
    );
    // The engine loaded once; each model once.
    assert.equal(stats().loads, 1);
    assert.equal(stats().models, 2);
  });

  test('a direction’s languages, English always one side', () => {
    assert.deepEqual(directionLanguages('en-fr'), ['en', 'fr']);
    assert.deepEqual(directionLanguages('fr-en'), ['fr', 'en']);
    assert.deepEqual(directionLanguages('en-zh-Hans'), ['en', 'zh-Hans']);
    assert.deepEqual(directionLanguages('zh-Hans-en'), ['zh-Hans', 'en']);
    assert.throws(() => directionLanguages('fr-de'));
  });

  test('a model with a vocabulary for each language', async () => {
    const parts = installParts(['en-zh-Hans']);
    const files = modelFiles(parts.get('translation-en-zh-Hans')!)!;
    assert.equal(files.vocabs.length, 2);
    assert.match(files.vocabs[0].path, /srcvocab/);
    const answer = await new TranslationService().handle(
      request(parts, ['en-zh-Hans'], ['Hello.']),
    );
    assert.deepEqual(answer, {
      type: 'done',
      id: 1,
      texts: ['[zh-Hans] Hello.'],
    });
  });

  test('empty texts stay empty; line breaks stay where sentences end', async () => {
    const parts = installParts(['fr-en']);
    const answer = await new TranslationService().handle(
      request(
        parts,
        ['fr-en'],
        ['', '  ', 'Une ligne.\nUne autre.', 'Coupée\nen deux.'],
      ),
    );
    assert.deepEqual(answer, {
      type: 'done',
      id: 1,
      texts: [
        '',
        '  ',
        '[en] Une ligne.\n[en] Une autre.',
        '[en] Coupée en deux.',
      ],
    });
  });

  test('sentences, by lines', () => {
    assert.deepEqual(sentenceLines('One.\nTwo.'), ['One.', 'Two.']);
    assert.deepEqual(sentenceLines('Broken\nin two.\nNext.'), [
      'Broken in two.',
      'Next.',
    ]);
    assert.deepEqual(sentenceLines('A\n\nB'), ['A', '', 'B']);
  });

  test('a file not as it was downloaded is refused before use', async () => {
    const parts = installParts(['fr-en']);
    const model = parts.get('translation-fr-en')!;
    writeFileSync(
      path.join(model.dir, 'model.fren.intgemm.alphas.bin'),
      'FAKE-MODEL fr de',
    );
    const answer = await new TranslationService().handle(
      request(parts, ['fr-en'], ['Bonjour.']),
    );
    assert.equal(answer.type, 'failed');
    assert.equal(answer.type === 'failed' && answer.code, 'unreadable');
    assert.equal(stats().models, 0);
    // The engine's own code too: nothing of it runs.
    const loads = stats().loads;
    const fresh = installParts(['fr-en']);
    const engine = fresh.get(ENGINE_PART)!;
    writeFileSync(
      path.join(engine.dir, 'bergamot-translator.js'),
      'globalThis.ran = true;',
    );
    const second = await new TranslationService().handle(
      request(fresh, ['fr-en'], ['x']),
    );
    assert.equal(second.type === 'failed' && second.code, 'unreadable');
    assert.equal((globalThis as { ran?: boolean }).ran, undefined);
    assert.equal(stats().loads, loads);
  });

  test('the engine failing is said in words, without a path', async () => {
    const parts = installParts(['fr-en']);
    const answer = await new TranslationService().handle(
      request(parts, ['fr-en'], ['FAIL']),
    );
    assert.equal(answer.type, 'failed');
    assert.ok(answer.type === 'failed' && !answer.message.includes('/'));
  });

  test('only the last few models stay loaded', async () => {
    const directions = ['fr-en', 'de-en', 'es-en', 'it-en', 'nl-en'];
    const parts = installParts(directions);
    const service = new TranslationService();
    for (const [index, direction] of directions.entries()) {
      await service.handle(request(parts, [direction], ['x'], index));
    }
    assert.equal(stats().models, 5);
    assert.equal(stats().deleted, 1);
  });

  test('a request is checked before it is read', () => {
    const parts = installParts(['fr-en']);
    const good = request(parts, ['fr-en'], ['x']);
    assert.ok(isTranslateRequest(good));
    assert.ok(!isTranslateRequest({ ...good, texts: [1] }));
    assert.ok(
      !isTranslateRequest({
        ...good,
        engine: {
          ...good.engine,
          js: { path: 'relative.js', sha256: good.engine.js.sha256 },
        },
      }),
    );
    assert.ok(
      !isTranslateRequest({ ...good, steps: [{ direction: 'fr-en' }] }),
    );
  });
});

describe('main’s side of the worker', () => {
  beforeEach(() => {
    delete (globalThis as { fakeBergamot?: Stats }).fakeBergamot;
  });

  function engine(
    directions: string[],
    deps: Partial<ConstructorParameters<typeof MozillaTranslation>[0]> = {},
  ) {
    const parts = installParts(directions);
    const worker = inProcessWorker();
    const translation = new MozillaTranslation({
      published,
      installed: (id) => parts.get(id) ?? null,
      start: worker.start,
      ...deps,
    });
    return { translation, worker, parts };
  }

  test('offers the languages of the models downloaded', () => {
    const { translation } = engine(['fr-en', 'en-de']);
    assert.deepEqual(translation.directions(), ['en-de', 'fr-en']);
    assert.deepEqual([...translation.languages()].sort(), ['de', 'en', 'fr']);
    assert.deepEqual(engine([]).translation.languages(), []);
  });

  test('says whether a pair is here, can be downloaded, or can’t be made', async () => {
    const { translation } = engine(['fr-en']);
    const status = (from: string, to: string) =>
      translation.run('translation-language', { from, to, install: false });
    assert.deepEqual(await status('fr', 'en'), { status: 'installed' });
    assert.deepEqual(await status('fr', 'de'), { status: 'downloadable' });
    assert.deepEqual(await status('ja', 'en'), { status: 'unsupported' });
    // Asking to install downloads nothing: only the sheet does.
    assert.deepEqual(
      await translation.run('translation-language', {
        from: 'fr',
        to: 'de',
        install: true,
      }),
      { status: 'downloadable' },
    );
  });

  test('translates, through English where it must, in one worker', async () => {
    const { translation, worker } = engine(['fr-en', 'en-de']);
    assert.deepEqual(
      await translation.run('translate', {
        from: 'fr',
        to: 'de',
        texts: ['Bonjour.', ''],
      }),
      { from: 'fr', texts: ['[de] [en] Bonjour.', ''] },
    );
    assert.deepEqual(
      await translation.run('translate', {
        from: 'fr',
        to: 'en',
        texts: ['Salut.'],
      }),
      { from: 'fr', texts: ['[en] Salut.'] },
    );
    assert.equal(worker.started.length, 1);
    translation.stop();
  });

  test('Detect Language finds the language, or says it couldn’t', async () => {
    const { translation } = engine(['fr-en']);
    const french =
      'Le temps était froid et nous sommes restés à la maison avec les enfants.';
    assert.deepEqual(
      await translation.run('translate', {
        from: null,
        to: 'en',
        texts: [french],
      }),
      { from: 'fr', texts: [`[en] ${french}`] },
    );
    // Already in English: given back, for the tool to say so.
    const english =
      'The weather was cold, and we stayed in the house with the children.';
    assert.deepEqual(
      await translation.run('translate', {
        from: null,
        to: 'en',
        texts: [english],
      }),
      { from: 'en', texts: [english] },
    );
    await assert.rejects(
      translation.run('translate', { from: null, to: 'en', texts: ['Hi.'] }),
      (error: HelperError) => error.code === 'language-unsupported',
    );
    translation.stop();
  });

  test('a pair not downloaded is missing; one that can’t be, unsupported', async () => {
    const { translation, worker } = engine(['fr-en']);
    await assert.rejects(
      translation.run('translate', { from: 'fr', to: 'de', texts: ['x'] }),
      (error: HelperError) => error.code === 'language-missing',
    );
    await assert.rejects(
      translation.run('translate', { from: 'ja', to: 'en', texts: ['x'] }),
      (error: HelperError) => error.code === 'language-unsupported',
    );
    // No worker was started for either.
    assert.equal(worker.started.length, 0);
  });

  test('a model with a file missing isn’t run', async () => {
    const { translation, parts } = engine(['fr-en']);
    const part = parts.get('translation-fr-en')!;
    delete part.files['lex.50.50.fren.s2t.bin'];
    await assert.rejects(
      translation.run('translate', { from: 'fr', to: 'en', texts: ['x'] }),
      (error: HelperError) => error.code === 'model-not-ready',
    );
  });

  test('cancelled: the one under way stops its worker; one waiting is dropped', async () => {
    const hang = new TranslationService();
    hang.handle = () => new Promise(() => {});
    const parts = installParts(['fr-en']);
    const worker = inProcessWorker(hang);
    const translation = new MozillaTranslation({
      published,
      installed: (id) => parts.get(id) ?? null,
      start: worker.start,
    });
    const first = new AbortController();
    const second = new AbortController();
    const one = translation.run(
      'translate',
      { from: 'fr', to: 'en', texts: ['a'] },
      { signal: first.signal },
    );
    const two = translation.run(
      'translate',
      { from: 'fr', to: 'en', texts: ['b'] },
      { signal: second.signal },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Only the first was sent: one at a time.
    assert.equal(worker.started[0].sent.length, 1);
    second.abort();
    await assert.rejects(
      two,
      (error: HelperError) => error.code === 'cancelled',
    );
    assert.equal(worker.started[0].killed, false);
    first.abort();
    await assert.rejects(
      one,
      (error: HelperError) => error.code === 'cancelled',
    );
    assert.equal(worker.started[0].killed, true);
  });

  test('too long, crashed, or saying something else: failed, worker stopped', async () => {
    const parts = installParts(['fr-en']);
    const hang = new TranslationService();
    hang.handle = () => new Promise(() => {});
    const slow = inProcessWorker(hang);
    const timed = new MozillaTranslation({
      published,
      installed: (id) => parts.get(id) ?? null,
      start: slow.start,
      timeoutMs: () => 20,
    });
    await assert.rejects(
      timed.run('translate', { from: 'fr', to: 'en', texts: ['a'] }),
      /took too long/,
    );
    assert.equal(slow.started[0].killed, true);

    const liar = new TranslationService();
    liar.handle = async (request) => ({
      type: 'done',
      id: request.id,
      texts: [],
    });
    const lying = inProcessWorker(liar);
    const confused = new MozillaTranslation({
      published,
      installed: (id) => parts.get(id) ?? null,
      start: lying.start,
    });
    await assert.rejects(
      confused.run('translate', { from: 'fr', to: 'en', texts: ['a'] }),
      /something unexpected/,
    );
    assert.equal(lying.started[0].killed, true);

    // A worker that ends by itself fails what it had, and the next
    // request starts another.
    const crashing = inProcessWorker(hang);
    const crashed = new MozillaTranslation({
      published,
      installed: (id) => parts.get(id) ?? null,
      start: crashing.start,
    });
    const pending = crashed.run('translate', {
      from: 'fr',
      to: 'en',
      texts: ['a'],
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    crashing.started[0].crash();
    await assert.rejects(pending, /stopped unexpectedly/);
  });

  test('let go of once idle, and when downloads change while idle', async () => {
    const { translation, worker } = engine(['fr-en'], { idleMs: 20 });
    await translation.run('translate', { from: 'fr', to: 'en', texts: ['a'] });
    assert.equal(worker.started[0].killed, false);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(worker.started[0].killed, true);
    await translation.run('translate', { from: 'fr', to: 'en', texts: ['b'] });
    assert.equal(worker.started.length, 2);
    translation.stopIfIdle();
    assert.equal(worker.started[1].killed, true);
  });
});

describe('what Translate says on Mozilla’s engine', () => {
  const name = 'Mozilla Translation';
  test('its languages are downloaded under To, not added in System Settings', () => {
    assert.match(
      pairProblem('fr', 'de', 'downloadable', name)!,
      /Add Language… under To/,
    );
    assert.match(
      pairProblem('fr', 'ja', 'unsupported', name)!,
      /^Mozilla Translation can’t translate from French to Japanese/,
    );
    for (const code of [
      'language-missing',
      'language-unsupported',
      'unreadable',
      'failed',
    ] as const) {
      const words = translateProblem(code, null, 'de', name);
      assert.doesNotMatch(words, /System Settings|macOS/, code);
    }
  });
});

describe('Translate, run on Mozilla’s engine', () => {
  const parts = installParts(['fr-en', 'en-de', 'de-en']);
  const worker = inProcessWorker();
  const translation = new MozillaTranslation({
    published,
    installed: (id) => parts.get(id) ?? null,
    start: worker.start,
  });
  // A Mac too old for macOS's own translation.
  const state: MacState = {
    status: 'known',
    capabilities: {
      macos: '15.5',
      text: { available: false, languages: [] },
      subject: { available: false },
      speech: { available: false, languages: [], installed: [] },
      translation: { available: false, languages: [] },
      model: { availability: 'unsupported-os', contextSize: null },
    },
  };
  const engines = new Engines({
    tools: [{ id: 'translate', name: 'Translate', area: 'translation' }],
    mac: () => state,
    run: () => Promise.reject(new Error('macOS’s engine isn’t here.')),
    installed: (id) => (parts.has(id) ? 1000 : null),
    downloaded: (id) => (id === 'mozilla-translation' ? translation.run : null),
    languages: (id) =>
      id === 'mozilla-translation' ? translation.languages() : null,
  });
  setEngines(engines);
  after(() => {
    setEngines(null);
    translation.stop();
  });

  async function translate(input: string, values: Record<string, unknown>) {
    const out = freshDir('translations');
    const queue = new ToolQueue({
      handlers: new Map([['translate', handler as unknown as ToolHandler]]),
      getFfmpeg: () => null,
      getOutputDir: () => out,
      macChoices: () => macChoices(state),
      engineOffers: (id) => engines.offersFor(id),
    });
    const [job] = queue.run('translate', {
      files: [input],
      links: [],
      values: {
        engine: 'mozilla-translation',
        from: 'fr',
        to: 'de',
        ...values,
      },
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
    return { job: ended, outputs: queue.outputsOf(job.id), out };
  }
  const document = (name: string, text: string) => {
    const file = path.join(freshDir('documents'), name);
    writeFileSync(file, text);
    return file;
  };

  test('the engine is offered ready, with its own languages', () => {
    const [macos, mozilla] = engines.offersFor('translate');
    assert.equal(macos.ready, false);
    assert.equal(mozilla.id, 'mozilla-translation');
    assert.equal(mozilla.ready, true);
    // From keeps Detect Language; both end with Add Language….
    const from = languageChoices(
      'translation-languages',
      macChoices(state),
      mozilla,
      'Detect Language',
    );
    assert.deepEqual([...from.list!].sort(), ['de', 'en', 'fr']);
    assert.equal(from.automatic, 'Detect Language');
    assert.equal(from.adds, true);
    const to = languageChoices(
      'translation-languages',
      macChoices(state),
      mozilla,
    );
    assert.equal(to.automatic, undefined);
    assert.equal(to.adds, true);
    // On macOS's engine, the Mac's list, with nothing to add here.
    assert.deepEqual(
      languageChoices('translation-languages', macChoices(state), macos),
      { list: [] },
    );
  });

  test('French to German, through English, saved beside', async () => {
    const { job, outputs, out } = await translate(
      document('notes.md', '# Titre\n\nUn paragraphe.\n'),
      {},
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(readdirSync(out), ['notes-de.md']);
    assert.equal(
      readFileSync(outputs[0], 'utf8'),
      '# [de] [en] Titre\n\n[de] [en] Un paragraphe.\n',
    );
  });

  test('Detect Language, on its own detector', async () => {
    const { job, outputs } = await translate(
      document(
        'notes.txt',
        'Das Wetter war kalt, und wir sind mit den Kindern den ganzen Tag im Haus geblieben.\n',
      ),
      { from: '', to: 'en' },
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.match(readFileSync(outputs[0], 'utf8'), /^\[en\] Das Wetter/);
  });

  test('a pair not downloaded stops before any work, saying where to add it', async () => {
    const before = worker.started.reduce(
      (sum, one) => sum + one.sent.length,
      0,
    );
    const { job, out } = await translate(document('notes.txt', 'Bonjour.\n'), {
      from: 'de',
      to: 'fr',
    });
    assert.equal(job.status, 'failed');
    assert.equal(
      job.error,
      pairProblem('de', 'fr', 'downloadable', 'Mozilla Translation'),
    );
    assert.deepEqual(readdirSync(out), []);
    const sent = worker.started.reduce((sum, one) => sum + one.sent.length, 0);
    assert.equal(sent, before);
  });

  test('a language sent with its region runs on the model without one', async () => {
    const { job, outputs } = await translate(
      document('notes.txt', 'Un paragraphe.\n'),
      { from: 'fr-FR', to: 'de-DE' },
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(path.basename(outputs[0]), 'notes-de.txt');
  });

  test('a language none of its models has is refused, as main checks it', async () => {
    await assert.rejects(
      translate(document('notes.txt', 'Hola.\n'), { from: 'es' }),
      /can’t work in that language/,
    );
  });
});
