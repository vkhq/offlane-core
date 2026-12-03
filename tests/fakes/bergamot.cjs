// SPDX-License-Identifier: GPL-3.0-or-later
// A stand-in for Mozilla's translation engine as WebAssembly, for tests:
// built as the real one is (Emscripten's plain output, which fills in the
// `Module` it finds when it runs, and calls its onRuntimeInitialized), has
// the same classes, and "translates" by putting the target language before
// each text, so a test can see which models ran: "Hello." through French →
// English, then English → German, comes back as "[de] [en] Hello.". Its
// models are tiny text files: "FAKE-MODEL fr en".
//
// A text that is exactly "FAIL" makes it throw, as the engine does when
// it aborts. What it made and deleted is counted on
// globalThis.fakeBergamot, so tests can see models let go of.

// As Emscripten writes it: the options given, if any, are filled in.
// oxlint-disable-next-line no-var
var Module = typeof Module != 'undefined' ? Module : {};

(function start() {
  const stats = (globalThis.fakeBergamot ??= {
    loads: 0,
    models: 0,
    deleted: 0,
    translations: 0,
  });
  stats.loads += 1;

  class Vector {
    constructor() {
      this.items = [];
    }
    push_back(value) {
      this.items.push(value);
    }
    size() {
      return this.items.length;
    }
    get(index) {
      return this.items[index];
    }
    delete() {}
  }

  class AlignedMemory {
    constructor(bytes, alignment) {
      if (![64, 256].includes(alignment)) throw new Error('alignment');
      this.bytes = new Uint8Array(bytes);
    }
    getByteArrayView() {
      return this.bytes;
    }
    delete() {}
  }

  class TranslationModel {
    constructor(source, target, config, model, lex, vocabs, quality) {
      if (!/gemm-precision: int8shiftAlphaAll/.test(config)) {
        throw new Error('config');
      }
      if (quality !== null || vocabs.size() < 1) throw new Error('files');
      const said = new TextDecoder().decode(model.getByteArrayView());
      const found = /^FAKE-MODEL (\S+) (\S+)$/.exec(said.trim());
      if (!found) throw new Error('not a model');
      if (found[1] !== source || found[2] !== target) {
        throw new Error('languages');
      }
      this.to = found[2];
      stats.models += 1;
    }
    delete() {
      stats.deleted += 1;
    }
  }

  const translateWith = (models, texts) => {
    const out = new Vector();
    for (const text of texts.items) {
      if (text === 'FAIL') throw new Error('aborted');
      stats.translations += 1;
      let result = text;
      for (const model of models) result = `[${model.to}] ${result}`;
      out.push_back({ getTranslatedText: () => result });
    }
    return out;
  };

  class BlockingService {
    translate(model, texts, options) {
      if (options.size() !== texts.size()) throw new Error('options');
      return translateWith([model], texts);
    }
    translateViaPivoting(first, second, texts, options) {
      if (options.size() !== texts.size()) throw new Error('options');
      return translateWith([first, second], texts);
    }
    delete() {}
  }

  Object.assign(Module, {
    AlignedMemory,
    AlignedMemoryList: Vector,
    VectorString: Vector,
    VectorResponseOptions: Vector,
    TranslationModel,
    BlockingService,
  });
  if (!(Module.wasmBinary instanceof Uint8Array)) {
    Module.onAbort?.();
    return;
  }
  setTimeout(() => Module.onRuntimeInitialized?.(), 0);
})();
