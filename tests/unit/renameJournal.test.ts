// Batch Rename's job on real files: renamed as the list showed or not at
// all, never over another file, and renamed back by Undo as far as can be.
import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import { isJournal, renameAll } from '../../src/tools/journal';
import { OfflaneFolderInUse } from '../../src/folder/inUse';
import { LEFT_ALONE, type ToolHandler, ToolQueue } from '../../src/tools/queue';
import { renameInfo, stampOf } from '../../src/tools/renameInfo';
import { addAnswer, nothingKnown, renameFiles } from '../../shared/rename/info';
import { orderFiles } from '../../shared/rename/order';
import { planRenames } from '../../shared/rename/problems';
import { shownFiles } from '../../shared/rename/run';
import { type ListShown, parseValues, type ToolJob } from '../../shared/tools';
import handler from '../../tools/files/batch-rename/handler';
import {
  options,
  renameOrder,
  renameSettings,
  type RenameValues,
} from '../../tools/files/batch-rename/options';
import { freshDir, renameFolder } from '../fixtures/texts';

/** The values the page would run with: its defaults, with `raw` over them. */
const valuesOf = (raw: Record<string, unknown>) =>
  parseValues(options, raw) as RenameValues;

/** What the page's list shows for `paths` with `values`, worked out as the
 *  list does from what main tells it. */
async function pageShows(
  paths: string[],
  values: RenameValues,
): Promise<ListShown> {
  const ids = paths.map((_, at) => `id-${at}`);
  const known = addAnswer(nothingKnown, ids, await renameInfo(paths));
  const seen = new Map<string, string>();
  const files = renameFiles(
    paths.map((file, at) => ({ id: ids[at], name: path.basename(file) })),
    known,
    seen,
  );
  const rows = planRenames(
    orderFiles(files, renameOrder(values)),
    renameSettings(values),
    known.folders,
  );
  return {
    locale: Intl.DateTimeFormat().resolvedOptions().locale,
    files: shownFiles(ids, rows, seen),
  };
}

const queueFor = (file?: string) =>
  new ToolQueue({
    handlers: new Map([['batch-rename', handler as unknown as ToolHandler]]),
    getFfmpeg: () => null,
    getOutputDir: () => freshDir('out'),
    ...(file && { file }),
  });

/** Runs Batch Rename as its page does, and waits for it to end. */
async function rename(
  tools: ToolQueue,
  paths: string[],
  values: RenameValues,
  shown?: ListShown,
): Promise<ToolJob> {
  const [job] = tools.run('batch-rename', {
    files: paths,
    links: [],
    values,
    ...(shown && { shown }),
  });
  return ended(tools, job.id);
}

function ended(tools: ToolQueue, id: string): Promise<ToolJob> {
  return new Promise((resolve) => {
    const check = () => {
      const job = tools.list().find((one) => one.id === id);
      if (job && ['done', 'failed', 'cancelled'].includes(job.status)) {
        tools.off('job-updated', check);
        resolve(job);
      }
    };
    tools.on('job-updated', check);
    check();
  });
}

const names = (dir: string) => readdirSync(dir).sort();

/** A folder holding a file for each name, each holding its own name. */
function folderWith(...files: string[]): { dir: string; paths: string[] } {
  const dir = freshDir('rename-run');
  for (const name of files) writeFileSync(path.join(dir, name), name);
  return { dir, paths: files.map((name) => path.join(dir, name)) };
}

const addText = (text: string) =>
  valuesOf({ mode: 'Add Text', addText: text, addWhere: 'After Name' });

describe('Batch Rename renames as the list showed', () => {
  test('every name, and Undo puts them all back', async () => {
    const { dir, paths } = folderWith('a.txt', 'b.txt', 'c.txt');
    const values = addText(' old');
    const tools = queueFor();
    const job = await rename(
      tools,
      paths,
      values,
      await pageShows(paths, values),
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(job.renamed, 3);
    assert.equal(job.canUndo, true);
    assert.deepEqual(job.outputs, []);
    assert.deepEqual(names(dir), ['a old.txt', 'b old.txt', 'c old.txt']);
    assert.equal(readFileSync(path.join(dir, 'b old.txt'), 'utf8'), 'b.txt');
    // Show in Finder shows the files where they are now.
    assert.deepEqual(tools.shownFiles(job.id), [
      path.join(dir, 'a old.txt'),
      path.join(dir, 'b old.txt'),
      path.join(dir, 'c old.txt'),
    ]);

    assert.equal(tools.undo(job.id), 'Renamed back 3 files.');
    assert.deepEqual(names(dir), ['a.txt', 'b.txt', 'c.txt']);
    const after = tools.list().find((one) => one.id === job.id);
    assert.equal(after?.canUndo, false);
    assert.equal(after?.note, 'Renamed back 3 files.');
    assert.deepEqual(tools.shownFiles(job.id), paths);
  });

  test('Undo twice, however quick, does it once', async () => {
    const { dir, paths } = folderWith('a.txt');
    const values = addText('-1');
    const tools = queueFor();
    const job = await rename(
      tools,
      paths,
      values,
      await pageShows(paths, values),
    );
    assert.equal(tools.undo(job.id), 'Renamed back 1 file.');
    // Renamed again by hand to the run's name: Undo leaves it be now.
    renameSync(path.join(dir, 'a.txt'), path.join(dir, 'a-1.txt'));
    assert.equal(tools.undo(job.id), 'Nothing to undo.');
    assert.deepEqual(names(dir), ['a-1.txt']);
    assert.equal(tools.undo('no-such-run'), 'Nothing to undo.');
  });

  test('names that are hard to keep, and back again', async () => {
    const { dir, files } = renameFolder();
    const paths = files.map((name) => path.join(dir, name));
    const values = valuesOf({
      mode: 'Add Text',
      addText: ' (1)',
      addWhere: 'Before Name',
    });
    const shown = await pageShows(paths, values);
    const tools = queueFor();
    const job = await rename(tools, paths, values, shown);
    assert.equal(job.status, 'done', job.error ?? '');
    // Each file is the one its row said, holding its old name.
    for (const [at, file] of shown.files.entries()) {
      const now = file.name ?? path.basename(paths[at]);
      assert.equal(readFileSync(path.join(dir, now), 'utf8'), files[at]);
    }
    assert.match(tools.undo(job.id), /^Renamed back \d+ files\.$/);
    assert.deepEqual(names(dir), [...files].sort());
  });

  test('two files swap names', async () => {
    // In As Added order, numbered: the second becomes File1, the first
    // File2, each name the other's.
    const { dir, paths } = folderWith('File2.txt', 'File1.txt');
    const values = valuesOf({
      mode: 'Format',
      format: 'Name and Index',
      name: 'File',
      where: 'After Name',
      startAt: 1,
    });
    const tools = queueFor();
    const job = await rename(
      tools,
      paths,
      values,
      await pageShows(paths, values),
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(
      readFileSync(path.join(dir, 'File1.txt'), 'utf8'),
      'File2.txt',
    );
    assert.equal(
      readFileSync(path.join(dir, 'File2.txt'), 'utf8'),
      'File1.txt',
    );
    assert.equal(tools.undo(job.id), 'Renamed back 2 files.');
    assert.equal(
      readFileSync(path.join(dir, 'File1.txt'), 'utf8'),
      'File1.txt',
    );
  });

  test('a change of case alone', async () => {
    const { dir, paths } = folderWith('photo.jpg');
    const values = valuesOf({ mode: 'Replace Text', case: 'UPPERCASE' });
    const tools = queueFor();
    const job = await rename(
      tools,
      paths,
      values,
      await pageShows(paths, values),
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(names(dir), ['PHOTO.jpg']);
    assert.equal(tools.undo(job.id), 'Renamed back 1 file.');
    assert.deepEqual(names(dir), ['photo.jpg']);
  });

  test('a folder and a link are renamed themselves', async () => {
    const dir = freshDir('rename-kinds');
    mkdirSync(path.join(dir, 'Photos'));
    writeFileSync(path.join(dir, 'Photos', 'inside.txt'), 'x');
    writeFileSync(path.join(dir, 'target.txt'), 'target');
    symlinkSync('target.txt', path.join(dir, 'shortcut'));
    const paths = [path.join(dir, 'Photos'), path.join(dir, 'shortcut')];
    const values = addText(' 2024');
    const tools = queueFor();
    const job = await rename(
      tools,
      paths,
      values,
      await pageShows(paths, values),
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(names(dir), [
      'Photos 2024',
      'shortcut 2024',
      'target.txt',
    ]);
    assert.deepEqual(readdirSync(path.join(dir, 'Photos 2024')), [
      'inside.txt',
    ]);
    assert.ok(lstatSync(path.join(dir, 'shortcut 2024')).isSymbolicLink());
    assert.equal(readlinkSync(path.join(dir, 'shortcut 2024')), 'target.txt');
    assert.equal(tools.undo(job.id), 'Renamed back 2 files.');
    assert.deepEqual(names(dir), ['Photos', 'shortcut', 'target.txt']);
  });

  test('rows left out stay as they are, and are counted', async () => {
    const { dir, paths } = folderWith('a.txt', 'b.txt', 'a-x.txt');
    // a.txt would become a-x.txt, which is there and not in the list.
    const listed = paths.slice(0, 2);
    const values = addText('-x');
    const shown = await pageShows(listed, values);
    assert.deepEqual(
      shown.files.map((file) => file.name),
      [null, 'b-x.txt'],
    );
    const tools = queueFor();
    const job = await rename(tools, listed, values, shown);
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(job.renamed, 1);
    assert.equal(job.note, '1 left as it was');
    assert.deepEqual(names(dir), ['a-x.txt', 'a.txt', 'b-x.txt']);
  });
});

describe('Batch Rename changes nothing it wasn’t shown', () => {
  test('a file swapped for another between the list and the run', async () => {
    const { dir, paths } = folderWith('a.txt', 'b.txt');
    const values = addText(' new');
    const shown = await pageShows(paths, values);
    // Another file put in b.txt's place, of the same size.
    rmSync(paths[1]);
    writeFileSync(paths[1], 'B.TXT');
    const job = await rename(queueFor(), paths, values, shown);
    assert.equal(job.status, 'failed');
    assert.match(
      job.error ?? '',
      /^b\.txt can’t become b new\.txt: moved or changed since it was added\. Nothing was renamed\.$/,
    );
    assert.deepEqual(names(dir), ['a.txt', 'b.txt']);
  });

  test('a name taken between the list and the run', async () => {
    const { dir, paths } = folderWith('a.txt', 'b.txt');
    const values = addText(' new');
    const shown = await pageShows(paths, values);
    writeFileSync(path.join(dir, 'b new.txt'), 'someone else’s');
    const job = await rename(queueFor(), paths, values, shown);
    assert.equal(job.status, 'failed');
    assert.equal(
      job.error,
      'b.txt can’t become b new.txt: a file with this name is already there. Nothing was renamed.',
    );
    assert.deepEqual(names(dir), ['a.txt', 'b new.txt', 'b.txt']);
    assert.equal(
      readFileSync(path.join(dir, 'b new.txt'), 'utf8'),
      'someone else’s',
    );
  });

  test('other values than the list showed', async () => {
    const { dir, paths } = folderWith('a.txt');
    const shown = await pageShows(paths, addText(' one'));
    const job = await rename(queueFor(), paths, addText(' two'), shown);
    assert.equal(job.status, 'failed');
    assert.match(job.error ?? '', /changed after they were shown/);
    assert.deepEqual(names(dir), ['a.txt']);
  });

  test('never without what the list showed: not from elsewhere', async () => {
    const { dir, paths } = folderWith('a.txt');
    const job = await rename(queueFor(), paths, addText(' x'));
    assert.equal(job.status, 'failed');
    assert.match(job.error ?? '', /runs from its own page/);
    assert.deepEqual(names(dir), ['a.txt']);
  });

  test('a file inside a folder renamed too', async () => {
    const dir = freshDir('rename-nested');
    mkdirSync(path.join(dir, 'Photos'));
    writeFileSync(path.join(dir, 'Photos', 'a.jpg'), 'a');
    const paths = [path.join(dir, 'Photos'), path.join(dir, 'Photos', 'a.jpg')];
    const values = addText(' x');
    const job = await rename(
      queueFor(),
      paths,
      values,
      await pageShows(paths, values),
    );
    assert.equal(job.status, 'failed');
    assert.match(
      job.error ?? '',
      /^a\.jpg is inside Photos, which is renamed too/,
    );
    assert.deepEqual(names(dir), ['Photos']);
  });
});

describe('renaming all or none', () => {
  const signal = new AbortController().signal;

  const stepsFor = async (paths: string[], tos: string[]) => {
    const info = await renameInfo(paths);
    return paths.map((file, at) => ({
      path: file,
      to: tos[at],
      stamp: info.files[at]!.stamp,
    }));
  };

  test('a name taken mid-run: everything done is put back', async () => {
    const { dir, paths } = folderWith('a.txt', 'b.txt', 'c.txt');
    const steps = await stepsFor(paths, ['A1.txt', 'B1.txt', 'C1.txt']);
    // Taken after the check, as by another app: the disk refuses it.
    writeFileSync(path.join(dir, 'C1.txt'), 'theirs');
    await assert.rejects(renameAll(steps, { signal, tag: 't1', stampOf }), {
      message:
        'Couldn’t rename c.txt: a file named C1.txt is already there. Nothing was renamed.',
    });
    assert.deepEqual(names(dir), ['C1.txt', 'a.txt', 'b.txt', 'c.txt']);
    assert.equal(readFileSync(path.join(dir, 'C1.txt'), 'utf8'), 'theirs');
    assert.equal(readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'a.txt');
  });

  test('cancelled part way: everything done is put back', async () => {
    const files = Array.from({ length: 40 }, (_, at) => `f${at}.txt`);
    const { dir, paths } = folderWith(...files);
    const steps = await stepsFor(
      paths,
      files.map((name) => `new ${name}`),
    );
    const stop = new AbortController();
    await assert.rejects(
      renameAll(steps, {
        signal: stop.signal,
        tag: 't2',
        stampOf,
        // At 32 of 80 steps: some files are at their temporary names.
        progress: (percent) => percent > 0 && stop.abort(),
      }),
      { message: 'Cancelled' },
    );
    assert.deepEqual(names(dir), [...files].sort());
  });

  test('a journal of each file’s folder, names and inode', async () => {
    const { dir, paths } = folderWith('a.txt');
    const inode = String(lstatSync(paths[0], { bigint: true }).ino);
    const journal = await renameAll(await stepsFor(paths, ['b.txt']), {
      signal,
      tag: 't3',
      stampOf,
    });
    assert.deepEqual(
      journal.map(({ folder, from, to, ino }) => ({
        folder,
        from,
        to,
        ino,
      })),
      [{ folder: dir, from: 'a.txt', to: 'b.txt', ino: inode }],
    );
    assert.ok(isJournal(journal));
    for (const bad of [
      [],
      [{ ...journal[0], to: '../x' }],
      [{ ...journal[0], folder: 'relative' }],
      [{ ...journal[0], ino: 'x' }],
      [{ ...journal[0], born: undefined }],
      'x',
    ]) {
      assert.equal(isJournal(bad), false, JSON.stringify(bad));
    }
  });

  test('a name with a line break is renamed, and its journal kept whole', async () => {
    const { dir, paths } = folderWith('Holiday\nphoto.jpg', 'tab\there.txt');
    const journal = await renameAll(
      await stepsFor(paths, ['Holiday photo.jpg', 'tab here.txt']),
      { signal, tag: 't4', stampOf },
    );
    assert.deepEqual(names(dir), ['Holiday photo.jpg', 'tab here.txt']);
    // Kept as JSON, read back as it was written.
    const kept = JSON.parse(JSON.stringify(journal));
    assert.ok(isJournal(kept));
    assert.deepEqual(
      kept.map((entry: { from: string }) => entry.from),
      ['Holiday\nphoto.jpg', 'tab\there.txt'],
    );
  });
});

describe('Undo renames back only what is as it was left', () => {
  test('one moved away since is left, and said', async () => {
    const { dir, paths } = folderWith('a.txt', 'b.txt', 'c.txt');
    const values = addText(' new');
    const tools = queueFor();
    const job = await rename(
      tools,
      paths,
      values,
      await pageShows(paths, values),
    );
    mkdirSync(path.join(dir, 'Elsewhere'));
    renameSync(
      path.join(dir, 'b new.txt'),
      path.join(dir, 'Elsewhere', 'b new.txt'),
    );
    assert.equal(
      tools.undo(job.id),
      'Renamed back 2 of 3 files. Left b new.txt: moved or changed since.',
    );
    assert.deepEqual(names(dir), ['Elsewhere', 'a.txt', 'c.txt']);
  });

  test('one put in its place since is left alone', async () => {
    const { dir, paths } = folderWith('a.txt');
    const values = addText(' new');
    const tools = queueFor();
    const job = await rename(
      tools,
      paths,
      values,
      await pageShows(paths, values),
    );
    rmSync(path.join(dir, 'a new.txt'));
    writeFileSync(path.join(dir, 'a new.txt'), 'another');
    assert.match(tools.undo(job.id), /Left a new\.txt: moved or changed/);
    assert.deepEqual(names(dir), ['a new.txt']);
  });

  test('one whose old name another file has now keeps its new one', async () => {
    const { dir, paths } = folderWith('a.txt', 'b.txt');
    const values = addText(' new');
    const tools = queueFor();
    const job = await rename(
      tools,
      paths,
      values,
      await pageShows(paths, values),
    );
    writeFileSync(path.join(dir, 'a.txt'), 'new one');
    assert.equal(
      tools.undo(job.id),
      'Renamed back 1 of 2 files. Left a new.txt: another file has its old name now.',
    );
    assert.deepEqual(names(dir), ['a new.txt', 'a.txt', 'b.txt']);
    assert.equal(readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'new one');
    assert.equal(readFileSync(path.join(dir, 'a new.txt'), 'utf8'), 'a.txt');
  });

  test('kept across a restart, and not if its journal is spoilt', async () => {
    const { dir, paths } = folderWith('a.txt');
    const kept = path.join(freshDir('kept'), 'jobs.json');
    const values = addText(' new');
    const first = queueFor(kept);
    const job = await rename(
      first,
      paths,
      values,
      await pageShows(paths, values),
    );

    const again = queueFor(kept);
    assert.equal(again.list().find((one) => one.id === job.id)?.canUndo, true);
    assert.equal(again.undo(job.id), 'Renamed back 1 file.');
    assert.deepEqual(names(dir), ['a.txt']);
    // Undone, and kept so.
    assert.equal(queueFor(kept).undo(job.id), 'Nothing to undo.');

    const saved = JSON.parse(readFileSync(kept, 'utf8'));
    saved[0].journal.undone = false;
    saved[0].journal.entries[0].to = '../a.txt';
    writeFileSync(kept, JSON.stringify(saved));
    const spoilt = queueFor(kept);
    assert.equal(spoilt.list()[0].canUndo, false);
    assert.equal(spoilt.undo(job.id), 'Nothing to undo.');
    assert.ok(existsSync(path.join(dir, 'a.txt')));
  });
});

describe('Batch Rename leaves the Offlane folder alone', () => {
  test('its support folder, its parts and the folder itself are refused', async () => {
    const root = path.join(freshDir('offlane'), 'Offlane');
    const support = path.join(root, 'support');
    const data = path.join(root, 'data');
    mkdirSync(path.join(support, 'scripts'), { recursive: true });
    mkdirSync(data, { recursive: true });
    const script = path.join(support, 'scripts', 'hello.sh');
    const result = path.join(data, 'clip.txt');
    writeFileSync(script, 'echo');
    writeFileSync(result, 'clip');
    const inUse = new OfflaneFolderInUse();
    await inUse.use(root, async () => {});
    const tools = new ToolQueue({
      handlers: new Map([['batch-rename', handler as unknown as ToolHandler]]),
      getFfmpeg: () => null,
      getOutputDir: () => freshDir('out'),
      leftAlone: inUse.leftAlone,
    });
    const values = addText(' old');
    for (const paths of [
      [script],
      [support],
      [root],
      [data],
      [result, script],
    ]) {
      assert.throws(
        () => tools.run('batch-rename', { files: paths, links: [], values }),
        { message: LEFT_ALONE },
        paths.join(),
      );
    }
    assert.deepEqual(names(path.join(support, 'scripts')), ['hello.sh']);
    // A result in its data folder is the person's, and is renamed.
    const job = await rename(
      tools,
      [result],
      values,
      await pageShows([result], values),
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(names(data), ['clip old.txt']);
  });
});
