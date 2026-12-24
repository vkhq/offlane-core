// SPDX-License-Identifier: GPL-3.0-or-later
// What downloads and tools saved, known by what each file is: a person's own
// file under the same name is never taken for one, not by the launcher's
// recent results and above all not by Settings › Storage, which moves what
// was saved to the Trash. On real files, in a folder made for the test.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../src/api/method';
import { composeCore } from '../../src/compose';
import { DownloadManager } from '../../src/downloads/manager';
import type { CoreElectron, CoreFork } from '../../src/electron/types';
import { MARK } from '../../src/engine/args';
import { Outputs } from '../../src/launcher/providers/outputs';
import {
  lookSaved,
  readSavedPrint,
  SavedFiles,
  type SavedPrint,
  type SavedRecord,
  stillSaved,
} from '../../src/storage/savedFiles';
import { placeFile } from '../../src/tools/output';
import { type ToolHandler, ToolQueue } from '../../src/tools/queue';
import { bundledTools } from '../../src/tools/registry';
import { localOwner } from '../../shared/core/owner';
import { scopesFor } from '../../shared/core/principal';
import type { StorageReport } from '../../shared/storage';
import { defineOptions } from '../../shared/tools';
import type { Job, Settings } from '../../shared/types';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'saved-files-')));
after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
const folder = () => {
  const dir = path.join(root, String((made += 1)));
  mkdirSync(dir);
  return dir;
};

/** Long enough for a file made next to have a time of its own. */
const aMoment = () => new Promise((resolve) => setTimeout(resolve, 30));

/** Puts another file where one was, as a person does: that one deleted, and
 *  theirs copied there. */
const replace = async (file: string, body: string) => {
  rmSync(file);
  await aMoment();
  writeFileSync(file, body);
};

const handler: ToolHandler = {
  options: defineOptions({}),
  run: async ({ inputs, outputPath }) => {
    for (const input of inputs) {
      writeFileSync(outputPath('-rotated', 'png'), readFileSync(input));
    }
  },
};

const queueAt = (file: string, out: string, combines = false) =>
  new ToolQueue({
    handlers: new Map([['rotate', { ...handler, combines }]]),
    getFfmpeg: () => null,
    getOutputDir: () => out,
    file,
  });

/** Runs the tool on files with these contents, by name, and waits. */
const runOn = async (queue: ToolQueue, files: Record<string, string>) => {
  const dir = folder();
  const paths = Object.entries(files).map(([name, body]) => {
    const file = path.join(dir, name);
    writeFileSync(file, body);
    return file;
  });
  const jobs = queue.run('rotate', { files: paths, links: [], values: {} });
  for (let tries = 0; tries < 500; tries += 1) {
    if (jobs.every(({ id }) => queue.outputsOf(id).length > 0)) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const outputs = jobs.flatMap(({ id }) => queue.outputsOf(id));
  assert.equal(outputs.length, paths.length);
  return outputs;
};

const savedBy = (...from: { savedRecords(): SavedRecord[] }[]) =>
  new SavedFiles(() => from.flatMap((one) => one.savedRecords()));

describe('whether a file is still the one saved', () => {
  const was: SavedPrint = {
    size: 10,
    mtimeMs: 5_000.25,
    ino: 1,
    file: true,
    born: 4_000,
  };
  const { born: _born, ...timeless } = was;

  test('it is while its size and time are, whatever its number', () => {
    assert.ok(stillSaved(was, was));
    assert.ok(stillSaved(was, { ...was, ino: 9, born: 7_777 }));
    // A disk that keeps times to two seconds gave a closer one at first.
    assert.ok(stillSaved(was, { ...was, ino: 9, born: 1, mtimeMs: 4_000 }));
    assert.ok(!stillSaved(was, { ...was, ino: 9, born: 1, mtimeMs: 5_100.5 }));
  });

  test('edited, it is by when it was made', () => {
    const edited = { ...was, size: 11, mtimeMs: 9_000 };
    assert.ok(stillSaved(was, edited));
    // An app that saves by replacing the file keeps when it was made.
    assert.ok(stillSaved(was, { ...edited, ino: 9 }));
    // Given an older date, macOS says it was made then.
    const dated = { ...edited, mtimeMs: 1_000.4, born: 1_000 };
    assert.ok(stillSaved(was, dated));
    assert.ok(stillSaved(was, { ...dated, mtimeMs: 9_500 }));
    assert.ok(!stillSaved(was, { ...dated, ino: 9 }));
    // Its number given to another file since.
    assert.ok(!stillSaved(was, { ...edited, born: 8_000 }));
  });

  test('on a disk that doesn’t keep that, by its number', () => {
    const edited = { ...timeless, size: 11, mtimeMs: 9_000 };
    assert.ok(stillSaved(timeless, edited));
    assert.ok(stillSaved(was, edited));
    assert.ok(!stillSaved(timeless, { ...edited, ino: 9 }));
  });

  test('a link or a folder never is, and only a whole print reads back', () => {
    assert.ok(!stillSaved(was, { ...was, file: false }));
    assert.deepEqual(readSavedPrint(JSON.parse(JSON.stringify(was))), was);
    assert.deepEqual(readSavedPrint({ ...was, born: 'x' }), timeless);
    for (const bad of [null, 1, 'x', [], {}, { ...was, ino: '1' }]) {
      assert.equal(readSavedPrint(bad), null);
    }
  });
});

describe('what tools saved', () => {
  test('is told from another file of its name, after a restart too', async () => {
    const out = folder();
    const file = path.join(out, 'kept', 'jobs.json');
    const queue = queueAt(file, out);
    const [pond, lake] = await runOn(queue, {
      'pond.png': 'pond',
      'lake.png': 'lake',
    });
    await replace(pond, 'their own picture');
    // Edited where it is: still what was saved, and no longer untouched.
    writeFileSync(lake, 'lake, edited');
    for (const one of [queue, queueAt(file, out)]) {
      const saved = savedBy(one);
      assert.deepEqual(saved.there(), [lake]);
      assert.deepEqual(saved.untouched(), []);
      const known = saved.known();
      assert.equal(known(pond, lookSaved(pond)!), false);
      assert.equal(known(lake, lookSaved(lake)!), true);
      assert.equal(known(path.join(out, 'x'), lookSaved(lake)!), false);
      // Nothing of it is in what a page is told.
      assert.ok(!JSON.stringify(one.list()).includes('mtimeMs'));
    }
  });

  test('a name saved to again is known by the newer file', async () => {
    const out = folder();
    const queue = queueAt(path.join(out, 'kept', 'jobs.json'), out);
    const [first] = await runOn(queue, { 'pond.png': 'pond' });
    rmSync(first);
    await aMoment();
    const [second] = await runOn(queue, { 'pond.png': 'pond' });
    assert.equal(second, first);
    assert.deepEqual(savedBy(queue).untouched(), [first]);
  });

  test('a print that doesn’t read back leaves the file out of the Trash', async () => {
    const out = folder();
    const file = path.join(out, 'kept', 'jobs.json');
    const [pond] = await runOn(queueAt(file, out), { 'pond.png': 'pond' });
    const runs = JSON.parse(readFileSync(file, 'utf8'));
    for (const prints of [null, 'x', [], [{ size: 4 }]]) {
      writeFileSync(file, JSON.stringify([{ ...runs[0], prints }]));
      const saved = savedBy(queueAt(file, out));
      assert.deepEqual(saved.untouched(), []);
      assert.ok(saved.known()(pond, lookSaved(pond)!));
    }
  });
});

describe('what a run that fails had made', () => {
  test('is deleted, but not an older file put under its name meanwhile', async () => {
    const out = folder();
    const mine = path.join(folder(), 'mine.png');
    writeFileSync(mine, 'their own');
    utimesSync(mine, 1_000, 1_000);
    const made: string[] = [];
    const queue = new ToolQueue({
      handlers: new Map([
        [
          'rotate',
          {
            options: defineOptions({}),
            run: async ({ outputPath }) => {
              for (const suffix of ['-1', '-2']) {
                const file = outputPath(suffix, 'png');
                writeFileSync(file, 'made');
                made.push(file);
              }
              // Moved over the first, which keeps its time.
              renameSync(mine, made[0]);
              throw new Error('It couldn’t go on.');
            },
          } satisfies ToolHandler,
        ],
      ]),
      getFfmpeg: () => null,
      getOutputDir: () => out,
    });
    const input = path.join(folder(), 'a.png');
    writeFileSync(input, 'a');
    const failed = new Promise<void>((resolve) =>
      queue.on('job-updated', ({ status }) => {
        if (status === 'failed') resolve();
      }),
    );
    queue.run('rotate', { files: [input], links: [], values: {} });
    await failed;
    assert.equal(readFileSync(made[0], 'utf8'), 'their own');
    assert.ok(!existsSync(made[1]));
  });
});

describe('what a run made well before it was named', () => {
  test('is deleted too when the run then fails', async () => {
    const out = folder();
    const work = folder();
    const queue = new ToolQueue({
      handlers: new Map([
        [
          'rotate',
          {
            options: defineOptions({}),
            run: async ({ outputPath }) => {
              const made = path.join(work, 'page.png');
              writeFileSync(made, 'made');
              // As one made while many others still were.
              utimesSync(made, 1_000, 1_000);
              const file = outputPath('-1', 'png');
              await placeFile(made, file);
              assert.ok(existsSync(file));
              throw new Error('It couldn’t go on.');
            },
          } satisfies ToolHandler,
        ],
      ]),
      getFfmpeg: () => null,
      getOutputDir: () => out,
    });
    const input = path.join(folder(), 'a.png');
    writeFileSync(input, 'a');
    const failed = new Promise<string | undefined>((resolve) =>
      queue.on('job-updated', ({ status, error }) => {
        if (status === 'failed') resolve(error);
      }),
    );
    queue.run('rotate', { files: [input], links: [], values: {} });
    assert.equal(await failed, 'It couldn’t go on.');
    assert.deepEqual(readdirSync(out), []);
  });
});

describe('records from before files were noted', () => {
  const since = Date.now();
  /** A record with only its paths, asked for a minute before its files. */
  const old = (
    files: string[],
    more: Partial<SavedRecord> = {},
  ): SavedRecord => ({ files, since: since - 60_000, ...more });

  test('pass over any file there for rules, and are listed as before', () => {
    const file = path.join(folder(), 'a.png');
    writeFileSync(file, 'any');
    const saved = new SavedFiles(() => [old([file], { size: 1 })]);
    assert.ok(saved.known()(file, lookSaved(file)!));
    assert.deepEqual(saved.there(), [file]);
  });

  test('give the Trash only files whose size and times fit the run', () => {
    const file = path.join(folder(), 'a.png');
    writeFileSync(file, 'four');
    const sure = (more: Partial<SavedRecord>) =>
      new SavedFiles(() => [old([file], more)]).untouched().length;
    assert.equal(sure({ size: 4 }), 1);
    assert.equal(sure({ size: 4, until: Date.now() }), 1);
    // Of another size, or one it doesn't say.
    assert.equal(sure({ size: 5 }), 0);
    assert.equal(sure({}), 0);
    // Made or changed after the run ended, or made before it began.
    assert.equal(sure({ size: 4, until: since - 30_000 }), 0);
    // Long after it, whether the record says it changed since or doesn't.
    const longAgo = { size: 4, since: since - 3_600_000 };
    assert.equal(sure(longAgo), 0);
    assert.equal(sure({ ...longAgo, until: Date.now() }), 0);
    assert.equal(sure({ size: 4, since: Date.now() + 60_000 }), 0);
    // A person's own, older than the run, as a copy keeps its time.
    utimesSync(file, 1_000, 1_000);
    assert.equal(sure({ size: 4 }), 0);
  });

  test('of several files all go, or none where one of them doesn’t fit', async () => {
    const dir = folder();
    const files = ['a.png', 'b.png'].map((name) => path.join(dir, name));
    for (const file of files) writeFileSync(file, 'four');
    const saved = new SavedFiles(() => [old(files, { size: 8 })]);
    writeFileSync(files[1], 'longer');
    assert.deepEqual(await saved.moveToTrash(async () => assert.fail()), []);
    writeFileSync(files[1], 'four');
    assert.equal(saved.untouched().length, 2);
    const trash = async (file: string) => rmSync(file);
    assert.deepEqual(await saved.moveToTrash(trash), files);
  });
});

test('a file replaced between listing and moving is left', async () => {
  const out = folder();
  const queue = queueAt(path.join(out, 'kept', 'jobs.json'), out);
  const files = await runOn(queue, {
    'a.png': 'a',
    'b.png': 'b',
    'c.png': 'c',
    'd.png': 'd',
  });
  const [, b, c] = files;
  const old: SavedRecord = {
    files: [path.join(out, 'old.png')],
    since: Date.now(),
    size: 3,
  };
  writeFileSync(old.files[0], 'old');
  const saved = savedBy(queue, { savedRecords: () => [old] });
  assert.equal(saved.untouched().length, 5);
  const gone: string[] = [];
  const moved = await saved.moveToTrash(async (file) => {
    // As the first goes, the person puts their own in the place of others.
    if (gone.length === 0) {
      await replace(b, 'theirs');
      rmSync(c);
      symlinkSync(b, c);
      // The old record's too, as large as it was.
      await replace(old.files[0], 'own');
    }
    gone.push(file);
    rmSync(file);
  });
  assert.deepEqual(moved, [files[0], files[3]]);
  assert.deepEqual(gone, moved);
  assert.equal(readFileSync(b, 'utf8'), 'theirs');
  assert.equal(readFileSync(old.files[0], 'utf8'), 'own');
});

test('a result another file has replaced isn’t among the recent ones', async () => {
  const out = folder();
  const queue = queueAt(path.join(out, 'kept', 'jobs.json'), out);
  const [pond] = await runOn(queue, { 'pond.png': 'p', 'lake.png': 'l' });
  const saved = savedBy(queue);
  const outputs = new Outputs(() => saved.there(), out);
  const names = () => outputs.search('').map(({ title }) => title);
  assert.deepEqual(names().toSorted(), [
    'lake-rotated.png',
    'pond-rotated.png',
  ]);
  await replace(pond, 'their own picture');
  outputs.refresh();
  assert.deepEqual(names(), ['lake-rotated.png']);
});

describe('what downloads saved', () => {
  /** A manager whose yt-dlp is a script: it finds any link, then does
   *  `save` and names `file` as what it saved. */
  const managerAt = (workDir: string, file = '', save = '') => {
    const ytdlp = path.join(folder(), 'yt-dlp');
    writeFileSync(
      ytdlp,
      `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = -J ]; then
    echo '{"id":"a","title":"Film","extractor_key":"Test","formats":[]}'
    exit 0
  fi
done
${save}
echo '${MARK.file}${JSON.stringify(file)}'
`,
    );
    chmodSync(ytdlp, 0o755);
    return new DownloadManager({
      getBinaries: () =>
        ({ ytdlp, ffmpegDir: null, ffmpeg: null, pathDirs: [] }) as never,
      getSettings: () =>
        ({
          downloadDir: path.dirname(file),
          maxConcurrent: 1,
          perSiteLimit: 1,
        }) as Settings,
      workDir,
    });
  };
  const download = async (manager: DownloadManager) => {
    const told: Job[] = [];
    const done = new Promise<void>((resolve, reject) => {
      manager.on('job-updated', (job) => {
        told.push(job);
        if (job.status === 'completed') resolve();
        if (job.status === 'failed') reject(new Error(job.error?.raw));
      });
    });
    manager.enqueue([
      { url: 'https://example.com/a', quality: 'best' } as never,
    ]);
    await done;
    return told;
  };

  test('is noted as it finishes, kept, and never told to a page', async () => {
    const out = folder();
    const workDir = folder();
    const file = path.join(out, 'Film.mp4');
    // Given its site's older time, as some downloads are.
    const manager = managerAt(
      workDir,
      file,
      `printf film > '${file}'; touch -t 202001010000 '${file}'`,
    );
    const told = await download(manager);
    assert.ok(!JSON.stringify([told, manager.list()]).includes('mtimeMs'));
    await manager.shutdown();
    const again = managerAt(workDir);
    assert.deepEqual(savedBy(again).untouched(), [file]);
    assert.ok(!('print' in again.list()[0]));
    await replace(file, 'theirs');
    assert.deepEqual(savedBy(again).untouched(), []);
    assert.deepEqual(savedBy(again).there(), []);
    await again.shutdown();
  });

  test('a file that was there already is never sure to be Offlane’s', async () => {
    const out = folder();
    const file = path.join(out, 'Film.mp4');
    writeFileSync(file, 'their own film');
    // Longer ago than a disk's times can be out by.
    await new Promise((resolve) => setTimeout(resolve, 2_200));
    const manager = managerAt(folder(), file);
    await download(manager);
    const saved = savedBy(manager);
    assert.deepEqual(saved.untouched(), []);
    assert.ok(saved.known()(file, lookSaved(file)!));
    await manager.shutdown();
  });

  test('nor is one yt-dlp found there and wrote details into', async () => {
    const file = path.join(folder(), 'Film.mp4');
    const said = (found: string) =>
      `echo '[download] ${found} has already been downloaded'`;
    const manager = managerAt(
      folder(),
      file,
      `${said(file)}; printf details >> '${file}'`,
    );
    writeFileSync(file, 'their own film');
    await download(manager);
    assert.deepEqual(savedBy(manager).untouched(), []);
    assert.ok(savedBy(manager).known()(file, lookSaved(file)!));
    await manager.shutdown();
    // A part of it finished before, in the job's own folder, is no matter.
    const workDir = folder();
    const resumed = managerAt(
      workDir,
      `${file}.mkv`,
      `for dir in '${workDir}'/jobs/*; do
  echo "[download] $dir/Film.f137.mp4 has already been downloaded"
done
printf film > '${file}.mkv'`,
    );
    await download(resumed);
    assert.deepEqual(savedBy(resumed).untouched(), [`${file}.mkv`]);
    await resumed.shutdown();
  });

  test('an edited one the move copied is known only by where it is', async () => {
    const from = folder();
    const to = folder();
    const file = path.join(from, 'Film.mp4');
    const manager = managerAt(folder(), file, `printf film > '${file}'`);
    await download(manager);
    writeFileSync(file, 'film, edited');
    await aMoment();
    const copy = path.join(to, 'Film.mp4');
    copyFileSync(file, copy);
    manager.followFolder(from, to);
    assert.deepEqual(savedBy(manager).untouched(), []);
    assert.ok(savedBy(manager).known()(copy, lookSaved(copy)!));
    await manager.shutdown();
  });

  test('is known where the save folder’s move copied it', async () => {
    const from = folder();
    const to = folder();
    const file = path.join(from, 'Film.mp4');
    const manager = managerAt(folder(), file, `printf film > '${file}'`);
    await download(manager);
    await aMoment();
    const copy = path.join(to, 'Film.mp4');
    copyFileSync(file, copy);
    manager.followFolder(from, to);
    assert.deepEqual(savedBy(manager).untouched(), [copy]);
    // A file of another size there is not that copy.
    const later = path.join(folder(), 'Film.mp4');
    writeFileSync(later, 'theirs');
    manager.followFolder(to, path.dirname(later));
    assert.deepEqual(savedBy(manager).untouched(), []);
    await manager.shutdown();
  });
});

describe('the core’s Trash', () => {
  const unused = () => {
    throw new Error('Not part of this test.');
  };

  /** The core on these folders, whose Trash notes what it is given, then
   *  deletes it. */
  const coreAt = ({
    home,
    out,
    userData,
    trashed,
  }: {
    home: string;
    out: string;
    userData: string;
    trashed: string[];
  }) => {
    const electron: CoreElectron = {
      app: {
        version: () => '1.2.3',
        home,
        downloads: out,
        logs: path.join(home, 'logs'),
        appPath: home,
        resourcesPath: home,
        locale: () => 'en-GB',
        preferredLanguages: () => ['en-GB'],
        systemVersion: () => '15.4.1',
        appForLink: unused,
        quit: () => {},
      },
      keychain: {
        available: async () => false,
        encrypt: unused,
        decrypt: unused,
      },
      fork: unused as unknown as CoreFork,
      shell: {
        trashItem: async (file: string) => {
          trashed.push(file);
          rmSync(file);
        },
      } as CoreElectron['shell'],
      notifier: {} as CoreElectron['notifier'],
      clipboard: {} as CoreElectron['clipboard'],
      images: {} as CoreElectron['images'],
      onWake: () => {},
    };
    return composeCore({
      dataRoot: userData,
      isPackaged: false,
      target: 'darwin-arm64',
      electron,
      tools: bundledTools(),
      launcher: false,
      pageOpen: () => true,
      tempDir: home,
      feed: null,
      env: {},
    });
  };

  test('counts and moves to the Trash only what is surely as it was saved', async () => {
    const home = folder();
    const out = path.join(home, 'Downloads');
    mkdirSync(out);
    const userData = path.join(home, 'userData');
    const runsFile = path.join(userData, 'tools', 'jobs.json');
    const queue = queueAt(runsFile, out);
    const [kept, replaced, edited, resaved, before, beforeOther] = await runOn(
      queue,
      {
        'kept.png': 'kept',
        'replaced.png': 'replaced',
        'edited.png': 'edited',
        'resaved.png': 'resaved',
        'before.png': 'before',
        'before other.png': 'other',
      },
    );
    // The last two runs as they were kept before files were noted.
    const runs = JSON.parse(readFileSync(runsFile, 'utf8')) as {
      outputs: string[];
      prints?: unknown;
    }[];
    for (const run of runs) {
      if ([before, beforeOther].includes(run.outputs[0])) delete run.prints;
    }
    writeFileSync(runsFile, JSON.stringify(runs));
    // Two downloads from before: one as it was, one replaced since.
    const films = ['Film.mp4', 'Other Film.mp4'].map((name) =>
      path.join(out, name),
    );
    for (const film of films) writeFileSync(film, 'film');
    mkdirSync(path.join(userData, 'downloads'), { recursive: true });
    writeFileSync(
      path.join(userData, 'downloads', 'jobs.json'),
      JSON.stringify(
        films.map((outputPath, at) => ({
          id: `film-${at}`,
          url: 'https://example.com/a',
          status: 'completed',
          quality: 'best',
          subtitles: false,
          outputDir: out,
          createdAt: Date.now() - 1_000,
          updatedAt: Date.now(),
          attempts: 1,
          outputPath,
          fileSize: 4,
          aspect: 1,
        })),
      ),
    );

    await replace(replaced, 'their own picture');
    writeFileSync(edited, 'edited since');
    // As an app that saves by putting a new file in the place of the old.
    writeFileSync(`${resaved}.new`, 'saved over');
    renameSync(`${resaved}.new`, resaved);
    await replace(beforeOther, 'their own, too');
    await replace(films[1], 'their own film');

    const trashed: string[] = [];
    const core = coreAt({ home, out, userData, trashed });
    try {
      const app: CallContext = {
        principal: { kind: 'app' },
        scopes: scopesFor({ kind: 'app' }, []),
        owner: localOwner(1),
        signal: new AbortController().signal,
        audit: () => {},
      };
      const call = async <T>(name: string, params: unknown = {}) => {
        const outcome = await core.registry.call(name, app, params);
        assert.ok('result' in outcome, JSON.stringify(outcome));
        return outcome.result as T;
      };
      const counted = async () => {
        const { items } = await call<StorageReport>('storage.report');
        return items.find(({ id }) => id === 'saved-files')!;
      };
      const item = await counted();
      const { size, files } = item;
      assert.deepEqual({ size, files }, { size: 4 + 6 + 4, files: 3 });
      assert.match(item.clear?.confirm ?? '', /^3 files the app saved/);

      await call('storage.clear', { id: 'saved-files' });
      assert.deepEqual(trashed.toSorted(), [before, films[0], kept].toSorted());
      for (const file of [replaced, edited, resaved, beforeOther, films[1]]) {
        assert.ok(existsSync(file), file);
      }
      // Nothing is left to offer.
      assert.equal((await counted()).clear, null);
      const listed = JSON.stringify(await call('jobs.list'));
      assert.ok(!listed.includes('mtimeMs'));
    } finally {
      await core.shutdown();
    }
    // Only the download that went is off its list.
    const left = JSON.parse(
      readFileSync(path.join(userData, 'downloads', 'jobs.json'), 'utf8'),
    ) as Job[];
    assert.deepEqual(
      left.map(({ id }) => id),
      ['film-1'],
    );
  });

  test('Move to Trash on a result leaves another file under its name', async () => {
    const home = folder();
    const out = path.join(home, 'Downloads');
    mkdirSync(out);
    const userData = path.join(home, 'userData');
    const runsFile = path.join(userData, 'tools', 'jobs.json');
    const [kept, replaced] = await runOn(queueAt(runsFile, out), {
      'kept.png': 'kept',
      'replaced.png': 'replaced',
    });
    const runs = JSON.parse(readFileSync(runsFile, 'utf8')) as {
      job: { id: string };
      outputs: string[];
    }[];
    const runOf = (file: string) =>
      runs.find(({ outputs }) => outputs[0] === file)!.job.id;
    const films = ['Film.mp4', 'Other Film.mp4'].map((name) => ({
      id: randomUUID(),
      file: path.join(out, name),
    }));
    for (const { file } of films) writeFileSync(file, 'film');
    mkdirSync(path.join(userData, 'downloads'), { recursive: true });
    const jobsFile = path.join(userData, 'downloads', 'jobs.json');
    // Both asked for and finished at one moment, as from one list.
    const at = Date.now();
    writeFileSync(
      jobsFile,
      JSON.stringify(
        films.map(({ id, file }) => ({
          id,
          url: 'https://example.com/a',
          status: 'completed',
          quality: 'best',
          subtitles: false,
          outputDir: out,
          createdAt: at,
          updatedAt: at,
          attempts: 1,
          outputPath: file,
          fileSize: 4,
          aspect: 1,
          print: lookSaved(file),
        })),
      ),
    );
    await replace(replaced, 'their own picture');
    await replace(films[1].file, 'their own film');

    const trashed: string[] = [];
    const core = coreAt({ home, out, userData, trashed });
    try {
      const app: CallContext = {
        principal: { kind: 'app' },
        scopes: scopesFor({ kind: 'app' }, []),
        owner: localOwner(1),
        signal: new AbortController().signal,
        audit: () => {},
      };
      const trash = async (source: string, id: string) => {
        const outcome = await core.registry.call('results.trash', app, {
          source,
          id,
        });
        return 'result' in outcome ? outcome.result : outcome.error.message;
      };
      const changed =
        'This file has changed since Offlane saved it, so it was left where it is.';
      assert.equal(await trash('tool', runOf(kept)), true);
      assert.equal(await trash('tool', runOf(replaced)), changed);
      assert.equal(await trash('download', films[0].id), true);
      assert.equal(await trash('download', films[1].id), changed);
      assert.deepEqual(trashed, [kept, films[0].file]);
      assert.equal(readFileSync(replaced, 'utf8'), 'their own picture');
      assert.equal(readFileSync(films[1].file, 'utf8'), 'their own film');
    } finally {
      await core.shutdown();
    }
    // Nothing of any of them is left, so all are off their lists.
    assert.deepEqual(JSON.parse(readFileSync(jobsFile, 'utf8')), []);
    assert.deepEqual(JSON.parse(readFileSync(runsFile, 'utf8')), []);
  });
});
