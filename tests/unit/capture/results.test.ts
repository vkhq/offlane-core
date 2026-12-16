// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CaptureRecord } from '../../../shared/capture/types';
import { APP_COMMANDS } from '../../../shared/launcher/commands';
import {
  quicklinkLibrary,
  SAVE_FOLDER,
} from '../../../shared/launcher/quicklinks-library';
import { defineOptions, type ToolJob } from '../../../shared/tools';
import { CaptureStore } from '../../../src/capture/store';
import {
  CLEARED_NOTE,
  inFolder,
  outputFolder,
  SAVE_FOLDER_NAME,
  savedWithNote,
  SPLIT_NOTE,
  UNWRITABLE_NOTE,
} from '../../../src/tools/outputFolder';
import { writeOutput } from '../../../src/tools/output';
import { ToolQueue, type ToolHandler } from '../../../src/tools/queue';

// The temporary folder is reached through a link on a Mac.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'capture-results-')));
after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
/** A data folder of its own, with its captures folder and a save folder. */
function folders() {
  const dir = path.join(root, `data-${made++}`);
  const captures = path.join(dir, 'captures');
  const save = path.join(dir, 'Saved');
  mkdirSync(save, { recursive: true });
  return { dir, captures, save, store: new CaptureStore(captures) };
}

const PICTURE_ID = '00000000-0000-4000-8000-000000000001';
const RECORDING_ID = '00000000-0000-4000-8000-000000000002';

/** Keeps a capture of `kind` in the store, its file written, and gives the
 *  path a tool is run on: its named link, as the launcher sends it on. */
async function keep(
  store: CaptureStore,
  kind: 'picture' | 'recording',
): Promise<string> {
  const id = kind === 'picture' ? PICTURE_ID : RECORDING_ID;
  const file = kind === 'picture' ? `${id}.png` : `${id}.mov`;
  writeFileSync(path.join(await store.folder(), file), kind);
  const record: CaptureRecord = {
    id,
    kind,
    width: 10,
    height: 10,
    scale: 1,
    at: new Date(2026, 11, 13, 14, 5, 32).getTime(),
    file,
    ...(kind === 'recording' && { seconds: 3 }),
  };
  await store.add(record);
  const named = await store.namedPathOf(id);
  assert.ok(named);
  return named;
}

describe('where a result of a capture is saved', () => {
  const facts = (input: string, saveDir: string, captures: string) => ({
    inputs: [input],
    isFile: () => true,
    saveDir,
    temporary: () => false,
    cleared: inFolder(captures),
    writable: () => true,
    real: (dir: string) => realpathSync(dir),
  });

  for (const kind of ['picture', 'recording'] as const) {
    test(`a ${kind}'s, beside it, goes to the save folder with a word`, async () => {
      const { captures, save, store } = folders();
      const input = await keep(store, kind);
      assert.deepEqual(
        outputFolder({ ...facts(input, save, captures), place: 'beside' }),
        { dir: save, note: CLEARED_NOTE, why: 'cleared' },
      );
      // In the save folder anyway: nothing to say.
      assert.deepEqual(
        outputFolder({ ...facts(input, save, captures), place: 'folder' }),
        { dir: save, why: 'setting' },
      );
    });
  }

  test('an ordinary file’s is still saved beside it', () => {
    const { dir, captures, save } = folders();
    const elsewhere = path.join(dir, 'Documents');
    mkdirSync(elsewhere);
    const input = path.join(elsewhere, 'photo.png');
    writeFileSync(input, 'photo');
    assert.deepEqual(
      outputFolder({ ...facts(input, save, captures), place: 'beside' }),
      { dir: elsewhere },
    );
  });

  test('a capture with another file is not saved beside either', async () => {
    const { dir, captures, save, store } = folders();
    const capture = await keep(store, 'picture');
    const input = path.join(dir, 'photo.png');
    writeFileSync(input, 'photo');
    assert.deepEqual(
      outputFolder({
        ...facts(input, save, captures),
        inputs: [input, capture],
        place: 'beside',
      }),
      { dir: save, note: CLEARED_NOTE, why: 'cleared' },
    );
  });

  test('the captures folder is known through a link, either way', () => {
    const { dir, captures } = folders();
    const inside = path.join(captures, 'named', 'one');
    mkdirSync(inside, { recursive: true });
    const link = path.join(dir, 'link');
    symlinkSync(dir, link);
    // The folder named by its link, and a folder reached through one.
    assert.equal(inFolder(path.join(link, 'captures'))(inside), true);
    assert.equal(
      inFolder(captures)(path.join(link, 'captures', 'named')),
      true,
    );
    // A folder beside it, whose name merely starts the same.
    const beside = path.join(dir, 'captures-not');
    mkdirSync(beside);
    assert.equal(inFolder(captures)(beside), false);
    assert.equal(inFolder(captures)(dir), false);
    // Not there yet: only the path as given can be compared.
    assert.equal(inFolder(path.join(dir, 'none'))(beside), false);
    assert.equal(
      inFolder(path.join(dir, 'none'))(path.join(dir, 'none', 'a')),
      true,
    );
  });
});

describe('a tool run on a capture, with results saved beside', () => {
  const settled = (queue: ToolQueue, id: string) =>
    new Promise<ToolJob>((resolve) => {
      const check = (job: ToolJob) => {
        if (job.id === id && !['queued', 'running'].includes(job.status)) {
          queue.off('job-updated', check);
          resolve(job);
        }
      };
      queue.on('job-updated', check);
    });

  /** Runs a tool that copies its file, saving beside it where it can. */
  async function runOn(input: string, save: string, captures: string) {
    const handler: ToolHandler = {
      options: defineOptions({}),
      run: async (context) => {
        await writeOutput(context, '-copy', 'bin', async (work) => {
          const file = path.join(work, 'out.bin');
          writeFileSync(file, readFileSync(context.input));
          return { file, ext: 'bin' };
        });
      },
    };
    const queue = new ToolQueue({
      handlers: new Map([['copy', handler]]),
      getFfmpeg: () => null,
      getOutputDir: () => save,
      savePlace: () => 'beside',
      cleared: inFolder(captures),
    });
    const [job] = queue.run('copy', { files: [input], links: [], values: {} });
    const done = await settled(queue, job.id);
    assert.equal(done.status, 'done', done.error ?? '');
    return { done, outputs: queue.outputsOf(job.id) };
  }

  for (const kind of ['picture', 'recording'] as const) {
    test(`a ${kind}'s result is kept once it is deleted, and says where it is`, async () => {
      const { captures, save, store } = folders();
      const input = await keep(store, kind);
      const { done, outputs } = await runOn(input, save, captures);
      assert.equal(outputs.length, 1);
      assert.equal(path.dirname(outputs[0]), save);
      // Said once.
      assert.equal(done.note, CLEARED_NOTE);
      // Nothing was left in the captures folder for it.
      assert.deepEqual(readdirSync(path.dirname(input)), [
        path.basename(input),
      ]);
      // Deleted, and swept as it would be after seven days: the result
      // stays.
      const id = kind === 'picture' ? PICTURE_ID : RECORDING_ID;
      assert.equal(await store.remove(id), true);
      await store.sweep(Date.now(), new Set());
      assert.equal(readFileSync(outputs[0], 'utf8'), kind);
    });
  }

  test('an ordinary file’s result is saved beside it, without a word', async () => {
    const { dir, captures, save } = folders();
    const elsewhere = path.join(dir, 'Documents');
    mkdirSync(elsewhere);
    const input = path.join(elsewhere, 'notes.txt');
    writeFileSync(input, 'notes');
    const { done, outputs } = await runOn(input, save, captures);
    assert.deepEqual(outputs, [path.join(elsewhere, 'notes-copy.bin')]);
    assert.equal(done.note, undefined);
    assert.deepEqual(readdirSync(save), []);
  });
});

describe('what a result moved to the save folder says', () => {
  test('the launcher calls the folder by the same name', () => {
    const show = APP_COMMANDS.find(
      ({ id }) => id === 'command:show-save-folder',
    );
    assert.equal(show?.title, 'Show Download Folder');
    const link = quicklinkLibrary.find(({ id }) => id === SAVE_FOLDER);
    assert.equal(link?.name, 'Offlane Download Folder');
  });

  test('the folder by the name Settings shows it under', () => {
    assert.equal(SAVE_FOLDER_NAME, 'Download Folder');
    for (const note of [CLEARED_NOTE, SPLIT_NOTE, UNWRITABLE_NOTE]) {
      assert.ok(note.startsWith('Saved in the Download Folder, '), note);
    }
    assert.equal(
      CLEARED_NOTE,
      'Saved in the Download Folder, so it isn’t deleted with the original.',
    );
  });
});

describe('what was saved and why there, said together', () => {
  test('one sentence instead of two', () => {
    assert.equal(
      savedWithNote('Saved as Capture.png (18 KB)', CLEARED_NOTE),
      'Saved as Capture.png (18 KB) in the Download Folder, so it isn’t deleted with the original.',
    );
  });

  test('first, ahead of anything else the note says', () => {
    assert.equal(
      savedWithNote(
        'Saved as a.png',
        `1 file failed. b.png: Not a picture. ${SPLIT_NOTE}`,
      ),
      'Saved as a.png in the Download Folder, as its files are in different folders. 1 file failed. b.png: Not a picture.',
    );
    assert.equal(
      savedWithNote('Saved as a.png', `${UNWRITABLE_NOTE} Saved as PNG.`),
      'Saved as a.png in the Download Folder, as Offlane can’t save beside the original. Saved as PNG.',
    );
  });

  test('without such a note, as it was', () => {
    assert.equal(savedWithNote('Saved as a.png'), 'Saved as a.png.');
    assert.equal(
      savedWithNote('Saved as a.png', 'It had no sound.'),
      'Saved as a.png. It had no sound.',
    );
  });
});
