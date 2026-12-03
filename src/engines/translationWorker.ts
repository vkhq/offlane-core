// SPDX-License-Identifier: GPL-3.0-or-later
//
// The work of the translation worker: Mozilla's translation engine, built
// as WebAssembly, run on text with the models main names. It runs in a
// process of its own (see translationWorkerMain.ts), so an engine that
// crashes or takes all its memory takes only that process with it.
//
// Every file is read here and checked against the SHA-256 main gives with
// it before it is used, the engine's own code included: what runs is what
// was checked, even if the file is swapped after main looked at it. The
// engine has no network features, and is given no paths but its own.
//
// No Electron import: tests run this in their own process, with a fake
// engine.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import vm from 'node:vm';

/** A file to read, with the hash it must have. */
export type FileRef = { path: string; sha256: string };

/** A direction's model files, as the engine takes them: one vocabulary, or
 *  one for each language. */
export type ModelFiles = {
  model: FileRef;
  lex: FileRef;
  vocabs: FileRef[];
};

/** main → worker: translate `texts` through each step in turn (one, or two
 *  through English). */
export type TranslateRequest = {
  type: 'translate';
  id: number;
  engine: { js: FileRef; wasm: FileRef };
  steps: { direction: string; files: ModelFiles }[];
  texts: string[];
};

/** Why the worker couldn't: a file not as it should be, or anything else. */
export type WorkerFailure = 'unreadable' | 'failed';

/** worker → main. */
export type WorkerAnswer =
  | { type: 'done'; id: number; texts: string[] }
  | { type: 'failed'; id: number; code: WorkerFailure; message: string };

/** What is used of the engine's WebAssembly module (Bergamot's bindings). */
type Deletable = { delete(): void };
type AlignedMemory = Deletable & { getByteArrayView(): Uint8Array };
type Vector<T> = Deletable & {
  push_back(value: T): void;
  size(): number;
  get(index: number): T;
};
type Response = { getTranslatedText(): string };
type TranslationModel = Deletable;
type ResponseOptions = {
  qualityScores: boolean;
  alignment: boolean;
  html: boolean;
};
export type Bergamot = {
  AlignedMemory: new (bytes: number, alignment: number) => AlignedMemory;
  AlignedMemoryList: new () => Vector<AlignedMemory>;
  VectorString: new () => Vector<string>;
  VectorResponseOptions: new () => Vector<ResponseOptions>;
  TranslationModel: new (
    source: string,
    target: string,
    config: string,
    model: AlignedMemory,
    lex: AlignedMemory,
    vocabs: Vector<AlignedMemory>,
    quality: AlignedMemory | null,
  ) => TranslationModel;
  BlockingService: new (options: { cacheSize: number }) => Deletable & {
    translate(
      model: TranslationModel,
      texts: Vector<string>,
      options: Vector<ResponseOptions>,
    ): Vector<Response>;
    translateViaPivoting(
      first: TranslationModel,
      second: TranslationModel,
      texts: Vector<string>,
      options: Vector<ResponseOptions>,
    ): Vector<Response>;
  };
};

/** A file that isn't what main said it is. */
class Unreadable extends Error {}

/** Models kept loaded at once: a route takes two, and the next run often
 *  the same ones. */
const KEPT_MODELS = 4;

/** Memory the engine starts with, in bytes: what a translation of plain
 *  text takes, so it seldom has to grow. */
const INITIAL_MEMORY = 234_291_200;

/** How the engine's models are run: greedy search, one thread, as quiet as
 *  it goes, for models whose weights are 8-bit with scales ("alphas"). */
function engineConfig(modelFile: string): string {
  const config: Record<string, string> = {
    'beam-size': '1',
    normalize: '1.0',
    'word-penalty': '0',
    'max-length-break': '128',
    'mini-batch-words': '1024',
    workspace: '128',
    'max-length-factor': '2.0',
    'skip-cost': 'true',
    'cpu-threads': '0',
    quiet: 'true',
    'quiet-translation': 'true',
    'gemm-precision': modelFile.endsWith('intgemm8.bin')
      ? 'int8shift'
      : 'int8shiftAlphaAll',
    alignment: 'soft',
  };
  return Object.entries(config)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n');
}

/** Reads `ref`, refusing it unless its bytes have its hash. */
export async function readChecked(ref: FileRef): Promise<Buffer> {
  const bytes = await readFile(ref.path).catch(() => {
    throw new Unreadable('A translation file couldn’t be read.');
  });
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== ref.sha256) {
    throw new Unreadable('A translation file isn’t as it was downloaded.');
  }
  return bytes;
}

/**
 * Loads the engine from its checked code and WebAssembly. Its code is run
 * as a CommonJS module of its own, with Node's own require (the worker is
 * bundled, and its require isn't Node's), and given the WebAssembly's
 * bytes, so it reads no file itself. A build made to be called (a
 * loadBergamot function, or the module's export) is called with the
 * options; a plain one (Emscripten's default, as downloaded) fills in the
 * `Module` it finds when it runs, so it is given the options as that.
 */
async function loadEngine(code: Buffer, wasm: Buffer, file: string) {
  return new Promise<Bergamot>((resolve, reject) => {
    let returned: unknown;
    const options: Record<string, unknown> = {
      INITIAL_MEMORY,
      wasmBinary: wasm,
      // The engine's own words are for no one here.
      print: () => {},
      printErr: () => {},
      onAbort: () => reject(new Error('The translation engine stopped.')),
      onRuntimeInitialized: () => {
        // The module is the object given, filled in; a build that makes a
        // new one gives it back instead.
        const ready = 'BlockingService' in options ? options : returned;
        void Promise.resolve().then(() => resolve(ready as Bergamot));
      },
    };
    const given = new Set(Object.keys(options));
    const module: { exports: unknown } = { exports: {} };
    const body = `${code.toString('utf8')}\n;return typeof loadBergamot === 'function' ? loadBergamot : undefined;`;
    try {
      const wrapped = vm.compileFunction(
        body,
        ['exports', 'require', 'module', '__filename', '__dirname', 'Module'],
        { filename: file },
      );
      const declared = wrapped(
        module.exports,
        createRequire(file),
        module,
        file,
        path.dirname(file),
        options,
      ) as unknown;
      const exported = module.exports as
        | ((options: object) => unknown)
        | { loadBergamot?: (options: object) => unknown };
      const load =
        typeof declared === 'function'
          ? declared
          : typeof exported === 'function'
            ? exported
            : exported.loadBergamot;
      if (typeof load === 'function') {
        returned = load(options);
      } else if (Object.keys(options).every((key) => given.has(key))) {
        // Neither called nor run on the options: not an engine.
        reject(new Error('The translation engine didn’t load.'));
      }
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

/** The source and target languages of a direction, "en-zh-Hans" or
 *  "zh-Hans-en": every model goes to or from English. */
export function directionLanguages(direction: string): [string, string] {
  if (direction.startsWith('en-')) return ['en', direction.slice(3)];
  if (direction.endsWith('-en')) return [direction.slice(0, -3), 'en'];
  throw new Unreadable('A translation model’s direction isn’t known.');
}

/** What a line that ends a sentence ends with. */
const SENTENCE_ENDS = '.!?…:;。！？」"”’)]';

/**
 * Splits `text` where its lines end a sentence, so each is translated as
 * one and its line breaks come back where they were: a line broken in
 * the middle of a sentence (as subtitles are) is joined to the next, as
 * the engine would read it. Blank lines stay as they are.
 */
export function sentenceLines(text: string): string[] {
  const units: string[] = [];
  let open = false;
  for (const line of text.split('\n')) {
    if (open && line.trim() !== '') {
      units[units.length - 1] += ` ${line.trim()}`;
    } else {
      units.push(line);
    }
    const end = line.trimEnd().at(-1);
    open = end !== undefined && !SENTENCE_ENDS.includes(end);
  }
  return units;
}

/** What the worker does with each request, one at a time. */
export class TranslationService {
  private engine: { key: string; bergamot: Bergamot } | null = null;
  private service:
    | (Deletable & InstanceType<Bergamot['BlockingService']>)
    | null = null;
  /** Loaded models, by direction and hash, the most recently used last. */
  private readonly models = new Map<string, TranslationModel>();

  /** Answers `request`; never throws. */
  async handle(request: TranslateRequest): Promise<WorkerAnswer> {
    try {
      const texts = await this.translate(request);
      return { type: 'done', id: request.id, texts };
    } catch (error) {
      return {
        type: 'failed',
        id: request.id,
        code: error instanceof Unreadable ? 'unreadable' : 'failed',
        // Only the kind of failure: a path can carry a person's name.
        message:
          error instanceof Unreadable
            ? error.message
            : 'The translation engine couldn’t translate this.',
      };
    }
  }

  private async translate(request: TranslateRequest): Promise<string[]> {
    const bergamot = await this.load(request.engine);
    const models = [];
    for (const step of request.steps) {
      models.push(await this.model(bergamot, step.direction, step.files));
    }
    if (models.length < 1 || models.length > 2) {
      throw new Error('A translation takes one or two models.');
    }
    // Each text in its lines (see sentenceLines), the empty ones kept as
    // they are, sent together.
    const units = request.texts.map(sentenceLines);
    const sent: string[] = [];
    for (const lines of units) {
      for (const line of lines) if (line.trim() !== '') sent.push(line.trim());
    }
    const translated = this.run(bergamot, models, sent);
    let next = 0;
    return units.map((lines) =>
      lines
        .map((line) => {
          if (line.trim() === '') return line;
          // Without a pattern, which a long run of spaces would slow.
          const lead = line.slice(0, line.length - line.trimStart().length);
          const trail = line.slice(line.trimEnd().length);
          return `${lead}${translated[next++]}${trail}`;
        })
        .join('\n'),
    );
  }

  private run(
    bergamot: Bergamot,
    models: TranslationModel[],
    texts: string[],
  ): string[] {
    if (texts.length === 0) return [];
    this.service ??= new bergamot.BlockingService({ cacheSize: 0 });
    const messages = new bergamot.VectorString();
    const options = new bergamot.VectorResponseOptions();
    let responses: Vector<Response> | null = null;
    try {
      for (const text of texts) {
        messages.push_back(text);
        options.push_back({
          qualityScores: false,
          alignment: false,
          html: false,
        });
      }
      responses =
        models.length === 2
          ? this.service.translateViaPivoting(
              models[0],
              models[1],
              messages,
              options,
            )
          : this.service.translate(models[0], messages, options);
      if (responses.size() !== texts.length) {
        throw new Error('The engine gave back a different number of texts.');
      }
      const out: string[] = [];
      for (let index = 0; index < texts.length; index += 1) {
        out.push(String(responses.get(index).getTranslatedText()));
      }
      return out;
    } finally {
      messages.delete();
      options.delete();
      responses?.delete();
    }
  }

  /** The engine, loaded once, from files with these hashes. */
  private async load(engine: TranslateRequest['engine']): Promise<Bergamot> {
    const key = `${engine.js.sha256}:${engine.wasm.sha256}`;
    if (this.engine?.key === key) return this.engine.bergamot;
    if (this.engine) {
      // A different build: this process can't unload the one it has.
      throw new Error('The translation engine changed while it was running.');
    }
    const [code, wasm] = await Promise.all([
      readChecked(engine.js),
      readChecked(engine.wasm),
    ]);
    const bergamot = await loadEngine(code, wasm, engine.js.path);
    this.engine = { key, bergamot };
    return bergamot;
  }

  /** A direction's model, loaded once while it is among the last used. */
  private async model(
    bergamot: Bergamot,
    direction: string,
    files: ModelFiles,
  ): Promise<TranslationModel> {
    const key = [direction, files.model, files.lex, ...files.vocabs]
      .map((one) => (typeof one === 'string' ? one : one.sha256))
      .join(':');
    const kept = this.models.get(key);
    if (kept) {
      this.models.delete(key);
      this.models.set(key, kept);
      return kept;
    }
    if (files.vocabs.length < 1 || files.vocabs.length > 2) {
      throw new Unreadable('A translation model’s files aren’t complete.');
    }
    const aligned = async (ref: FileRef, alignment: number) => {
      const bytes = await readChecked(ref);
      const memory = new bergamot.AlignedMemory(bytes.byteLength, alignment);
      memory.getByteArrayView().set(bytes);
      return memory;
    };
    const model = await aligned(files.model, 256);
    const lex = await aligned(files.lex, 64);
    const vocabs = new bergamot.AlignedMemoryList();
    for (const vocab of files.vocabs)
      vocabs.push_back(await aligned(vocab, 64));
    // The languages first, as the engine's bindings take them: the
    // direction's, "en-fr" or "zh-Hans-en", English always one side.
    const [source, target] = directionLanguages(direction);
    const loaded = new bergamot.TranslationModel(
      source,
      target,
      engineConfig(path.basename(files.model.path)),
      model,
      lex,
      vocabs,
      null,
    );
    this.models.set(key, loaded);
    while (this.models.size > KEPT_MODELS) {
      const [oldest, dropped] = this.models.entries().next().value!;
      this.models.delete(oldest);
      dropped.delete();
    }
    return loaded;
  }
}

/** Whether `raw`, from main, is a request this worker takes; the worker
 *  is main's, but a message is still checked before it is read. */
export function isTranslateRequest(raw: unknown): raw is TranslateRequest {
  const ref = (one: unknown): one is FileRef =>
    typeof one === 'object' &&
    one !== null &&
    typeof (one as FileRef).path === 'string' &&
    path.isAbsolute((one as FileRef).path) &&
    typeof (one as FileRef).sha256 === 'string' &&
    /^[a-f0-9]{64}$/.test((one as FileRef).sha256);
  if (typeof raw !== 'object' || raw === null) return false;
  const request = raw as TranslateRequest;
  return (
    request.type === 'translate' &&
    Number.isSafeInteger(request.id) &&
    ref(request.engine?.js) &&
    ref(request.engine?.wasm) &&
    Array.isArray(request.steps) &&
    request.steps.every(
      (step) =>
        typeof step?.direction === 'string' &&
        ref(step.files?.model) &&
        ref(step.files?.lex) &&
        Array.isArray(step.files?.vocabs) &&
        step.files.vocabs.every(ref),
    ) &&
    Array.isArray(request.texts) &&
    request.texts.every((text) => typeof text === 'string')
  );
}
