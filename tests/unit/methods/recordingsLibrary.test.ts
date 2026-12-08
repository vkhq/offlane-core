// SPDX-License-Identifier: GPL-3.0-or-later
// The Recordings Library's methods: who may call them, what they refuse of
// what a caller sends, and that a take is never lost as it is kept.
import assert from 'node:assert/strict';
import { readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import {
  addRecordingsLibraryMethods,
  MAX_LIBRARY_PEAKS,
  recordingsLibraryMethods,
  type KeptTake,
  type TranscribeRequest,
} from '../../../src/methods/recordingsLibrary';
import {
  RecordingsLibrary,
  type LibraryState,
} from '../../../src/recordings/library';
import { Recordings } from '../../../src/tools/recordings';
import { errorCodes } from '../../../shared/core/errors';
import { ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { scopes } from '../../../shared/core/scopes';
import type {
  LibraryPage,
  LibraryRecording,
} from '../../../shared/recordings/library';
import type { SavedFile } from '../../../shared/types';
import { freshDir } from '../../fixtures/texts';

const context = (principal: Principal, held = scopesFor(principal)) =>
  ({
    principal,
    scopes: held,
    owner: ownerKey('c1', '1'),
    signal: new AbortController().signal,
    audit: () => {},
  }) satisfies CallContext;

const app = context({ kind: 'app' });
const grant = context(
  { kind: 'grant', grant: 'g1', name: 'An AI App' },
  // Even one made, by mistake, with everything.
  scopesFor({ kind: 'grant', grant: 'g1', name: 'An AI App' }, [...scopes]),
);

const result = <T>(outcome: { result: unknown } | { error: unknown }): T => {
  assert.ok('result' in outcome, JSON.stringify(outcome));
  return outcome.result as T;
};

const refusal = (outcome: object) => {
  assert.ok('error' in outcome, JSON.stringify(outcome));
  return outcome.error as { code: number; message: string };
};

/** The least an M4A needs to say it is `seconds` long. */
function m4a(seconds: number): Uint8Array {
  const box = (type: string, body: Uint8Array) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + body.length, 0);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, body]);
  };
  const mvhd = Buffer.alloc(100);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(seconds * 1000, 16);
  return box('moov', box('mvhd', mvhd));
}

function world(options: { folder?: boolean; convertFails?: boolean } = {}) {
  const registry = new Registry();
  const folder = freshDir('library');
  const saved: string[] = [];
  const library = new RecordingsLibrary({
    file: path.join(freshDir('state'), 'library.json'),
    ffmpeg: () => null,
    convert: async (_input, output) => {
      if (options.convertFails) {
        throw new Error('macOS couldn’t convert the recording.');
      }
      writeFileSync(output, m4a(2));
    },
  });
  const recordings = new Recordings(freshDir('takes'));
  addRecordingsLibraryMethods(registry, {
    library,
    recordings,
    saveFile: (file, info): SavedFile => {
      saved.push(file);
      return { kind: 'saved-file', token: `tok-${saved.length}`, ...info };
    },
    uid: 501,
    stat: (file) =>
      file === folder
        ? { isDirectory: () => true, uid: 501 }
        : file === '/someone/else'
          ? { isDirectory: () => true, uid: 0 }
          : file === '/a/file'
            ? { isDirectory: () => false, uid: 501 }
            : null,
  });
  if (options.folder !== false) library.setFolder(folder);
  return { registry, library, recordings, folder, saved };
}

describe('who may use the Recordings Library', () => {
  const calls: [string, unknown][] = [
    ['recordingsLibrary.state', {}],
    ['recordingsLibrary.setFolder', { folder: '/tmp' }],
    ['recordingsLibrary.setMicrophone', { microphone: null }],
    ['recordingsLibrary.list', {}],
    ['recordingsLibrary.file', { id: 'x' }],
    ['recordingsLibrary.waveform', { id: 'x', count: 10 }],
    ['recordingsLibrary.rename', { id: 'x', title: 'y' }],
    ['recordingsLibrary.trim', { id: 'x', start: 0, end: 1 }],
    ['recordingsLibrary.cutOut', { id: 'x', start: 0, end: 1 }],
    ['recordingsLibrary.split', { id: 'x', at: 1 }],
    ['recordingsLibrary.keep', { id: 'x' }],
    ['recordingsLibrary.transcribe', { id: 'x' }],
  ];

  test('every method is tried here', () => {
    const { library, recordings } = world();
    const names = recordingsLibraryMethods({
      library,
      recordings,
      saveFile: () => {
        throw new Error('unused');
      },
    }).map(({ name }) => name);
    assert.deepEqual(names.sort(), calls.map(([name]) => name).sort());
  });

  test('an AI app is refused each, before its params are read', async () => {
    const { registry } = world();
    for (const [name, params] of calls) {
      const error = refusal(await registry.call(name, grant, params));
      assert.equal(error.code, errorCodes.forbidden, name);
    }
  });

  test('a launcher on a connection of its own is refused too', async () => {
    const { registry } = world();
    const launcher = context({ kind: 'launcher' });
    for (const [name, params] of calls) {
      const outcome = await registry.call(name, launcher, params);
      assert.equal(refusal(outcome).code, errorCodes.forbidden, name);
    }
  });
});

describe('choosing the folder and the microphone', () => {
  test('the app chooses a folder of the person’s own', async () => {
    const { registry, folder } = world({ folder: false });
    assert.deepEqual(
      result<LibraryState>(
        await registry.call('recordingsLibrary.state', app, {}),
      ),
      { folder: null, microphone: null },
    );
    const state = result<LibraryState>(
      await registry.call('recordingsLibrary.setFolder', app, { folder }),
    );
    assert.equal(state.folder, folder);
  });

  test('a folder that isn’t there, isn’t one or is another’s is refused', async () => {
    const { registry, library } = world({ folder: false });
    for (const [folder, words] of [
      ['/gone', /no longer exists/],
      ['/a/file', /not a file/],
      ['/someone/else', /of your own/],
    ] as const) {
      const error = refusal(
        await registry.call('recordingsLibrary.setFolder', app, { folder }),
      );
      assert.match(error.message, words);
    }
    for (const folder of ['relative/folder', '', 7, null, 'x'.repeat(5000)]) {
      const error = refusal(
        await registry.call('recordingsLibrary.setFolder', app, { folder }),
      );
      assert.equal(error.code, errorCodes.badParams, String(folder));
    }
    assert.equal(library.state().folder, null);
  });

  test('the microphone is kept, and what isn’t one is refused', async () => {
    const { registry, library } = world();
    const microphone = { id: 'abc', label: 'USB Microphone' };
    result(
      await registry.call('recordingsLibrary.setMicrophone', app, {
        microphone,
      }),
    );
    assert.deepEqual(library.state().microphone, microphone);
    for (const bad of [
      { id: '', label: 'x' },
      { id: 7, label: 'x' },
      { id: 'a' },
      { id: 'a'.repeat(600), label: 'x' },
      'USB Microphone',
    ]) {
      const error = refusal(
        await registry.call('recordingsLibrary.setMicrophone', app, {
          microphone: bad,
        }),
      );
      assert.equal(error.code, errorCodes.badParams, JSON.stringify(bad));
    }
    assert.deepEqual(library.state().microphone, microphone);
    result(
      await registry.call('recordingsLibrary.setMicrophone', app, {
        microphone: null,
      }),
    );
    assert.equal(library.state().microphone, null);
  });
});

describe('what a caller sends is checked', () => {
  const id = '0f8fad5b-d9cb-469f-a165-70867728950e';

  test('bad params are refused as such', async () => {
    const { registry } = world();
    const bad: [string, unknown][] = [
      ['recordingsLibrary.state', { extra: 1 }],
      ['recordingsLibrary.list', { limit: 0 }],
      ['recordingsLibrary.list', { limit: 201 }],
      ['recordingsLibrary.list', { limit: 2.5 }],
      ['recordingsLibrary.list', { cursor: 7 }],
      ['recordingsLibrary.list', { cursor: 'x'.repeat(500) }],
      ['recordingsLibrary.list', { path: '/etc' }],
      ['recordingsLibrary.list', []],
      ['recordingsLibrary.file', {}],
      ['recordingsLibrary.file', { id: '../../etc/passwd' }],
      ['recordingsLibrary.file', { id, path: '/etc' }],
      ['recordingsLibrary.waveform', { id, count: 0 }],
      ['recordingsLibrary.waveform', { id, count: MAX_LIBRARY_PEAKS + 1 }],
      ['recordingsLibrary.rename', { id, title: 7 }],
      ['recordingsLibrary.rename', { id, title: 'x'.repeat(1000) }],
      ['recordingsLibrary.trim', { id, start: -1, end: 2 }],
      ['recordingsLibrary.trim', { id, start: 0, end: '2' }],
      ['recordingsLibrary.trim', { id, start: 0 }],
      ['recordingsLibrary.cutOut', { id, start: 0, end: Number.NaN }],
      ['recordingsLibrary.cutOut', { id, start: 0, end: 1e9 }],
      ['recordingsLibrary.split', { id }],
      ['recordingsLibrary.split', { id, at: null }],
      ['recordingsLibrary.keep', { id: 'take' }],
      ['recordingsLibrary.transcribe', { id: 12 }],
    ];
    for (const [name, params] of bad) {
      const error = refusal(await registry.call(name, app, params));
      assert.equal(
        error.code,
        errorCodes.badParams,
        `${name} ${JSON.stringify(params)}`,
      );
    }
  });

  test('an id that names nothing is refused, in words', async () => {
    const { registry } = world();
    for (const [name, params] of [
      ['recordingsLibrary.file', { id }],
      ['recordingsLibrary.rename', { id, title: 'New' }],
      ['recordingsLibrary.trim', { id, start: 0, end: 1 }],
      ['recordingsLibrary.split', { id, at: 1 }],
      ['recordingsLibrary.transcribe', { id }],
    ] as const) {
      const error = refusal(await registry.call(name, app, params));
      assert.match(error.message, /no longer there/, name);
    }
  });
});

describe('the list, a recording’s file and Transcribe', () => {
  test('a page is answered, and a recording is handed on by a token', async () => {
    const { registry, folder, saved } = world();
    writeFileSync(path.join(folder, 'Memo.m4a'), m4a(7));
    const page = result<LibraryPage>(
      await registry.call('recordingsLibrary.list', app, { limit: 10 }),
    );
    assert.equal(page.total, 1);
    const [memo] = page.recordings;
    assert.equal(memo.title, 'Memo');
    assert.equal(memo.duration, 7);

    const file = result<SavedFile>(
      await registry.call('recordingsLibrary.file', app, { id: memo.id }),
    );
    assert.equal(file.name, 'Memo.m4a');
    assert.equal(file.type, 'audio/mp4');
    assert.deepEqual(saved, [path.join(folder, 'Memo.m4a')]);
    // The page learns nothing of where it is.
    assert.equal(JSON.stringify([page, file]).includes(folder), false);
  });

  test('Transcribe names the tool and the recording', async () => {
    const { registry, folder } = world();
    writeFileSync(path.join(folder, 'Memo.m4a'), m4a(7));
    const [memo] = result<LibraryPage>(
      await registry.call('recordingsLibrary.list', app, {}),
    ).recordings;
    const request = result<TranscribeRequest>(
      await registry.call('recordingsLibrary.transcribe', app, {
        id: memo.id,
      }),
    );
    assert.equal(request.tool, 'transcribe');
    assert.equal(request.file.name, 'Memo.m4a');
  });

  test('a rename is answered with the recording as it is now', async () => {
    const { registry, folder } = world();
    writeFileSync(path.join(folder, 'Memo.m4a'), m4a(7));
    const [memo] = result<LibraryPage>(
      await registry.call('recordingsLibrary.list', app, {}),
    ).recordings;
    const renamed = result<LibraryRecording>(
      await registry.call('recordingsLibrary.rename', app, {
        id: memo.id,
        title: 'Shopping List',
      }),
    );
    assert.equal(renamed.title, 'Shopping List');
    assert.deepEqual(readdirSync(folder), ['Shopping List.m4a']);
  });

  test('an edit without FFmpeg says it isn’t installed', async () => {
    const { registry, folder } = world();
    writeFileSync(path.join(folder, 'Memo.m4a'), m4a(7));
    const [memo] = result<LibraryPage>(
      await registry.call('recordingsLibrary.list', app, {}),
    ).recordings;
    const error = refusal(
      await registry.call('recordingsLibrary.split', app, {
        id: memo.id,
        at: 3,
      }),
    );
    assert.match(error.message, /FFmpeg isn’t installed/);
  });
});

describe('keeping a take in the library', () => {
  /** Adds the recorder's own methods, and makes a take with sound in it. */
  async function recorded(made: ReturnType<typeof world>) {
    const { addRecordingMethods } =
      await import('../../../src/methods/recordings');
    addRecordingMethods(made.registry, {
      recordings: made.recordings,
      saveFile: () => {
        throw new Error('unused');
      },
    });
    const id = result<string>(
      await made.registry.call('recordings.begin', app, {
        type: 'audio/wav;rate=48000;channels=1',
      }),
    );
    result(
      await made.registry.call('recordings.append', app, {
        id,
        data: new Uint8Array(9600),
      }),
    );
    return id;
  }

  test('a take becomes a recording in the folder', async () => {
    const made = world();
    const id = await recorded(made);
    const kept = result<KeptTake>(
      await made.registry.call('recordingsLibrary.keep', app, { id }),
    );
    assert.equal(kept.kept, true);
    assert.ok(kept.kept && /^Recording \d{4}-/.test(kept.recording.title));
    assert.equal(readdirSync(made.folder).length, 1);
    // It is finished: it can't be kept a second time.
    refusal(await made.registry.call('recordingsLibrary.keep', app, { id }));
    assert.equal(readdirSync(made.folder).length, 1);
  });

  test('one that can’t be converted is handed back, not lost', async () => {
    const made = world({ convertFails: true });
    const id = await recorded(made);
    const kept = result<KeptTake>(
      await made.registry.call('recordingsLibrary.keep', app, { id }),
    );
    assert.equal(kept.kept, false);
    assert.ok(!kept.kept);
    assert.match(kept.problem, /convert/);
    assert.match(kept.take.name, /^Recording .*\.wav$/);
    assert.equal(made.saved.length, 1);
    assert.deepEqual(readdirSync(made.folder), []);
  });

  test('with no folder chosen the take is left as it was', async () => {
    const made = world({ folder: false });
    const id = await recorded(made);
    const error = refusal(
      await made.registry.call('recordingsLibrary.keep', app, { id }),
    );
    assert.match(error.message, /Choose a folder/);
    // Still the caller's to finish another way.
    result(
      await made.registry.call('recordings.append', app, {
        id,
        data: new Uint8Array(960),
      }),
    );
  });

  test('another page’s take is refused', async () => {
    const made = world();
    const id = await recorded(made);
    const other = { ...app, owner: ownerKey('c1', '2') };
    refusal(await made.registry.call('recordingsLibrary.keep', other, { id }));
    assert.deepEqual(readdirSync(made.folder), []);
  });
});
