// SPDX-License-Identifier: GPL-3.0-or-later
// Where downloads and stopped recordings are saved: never over a file that
// is there already, or that takes the name while they are under way. yt-dlp
// is a script that does what yt-dlp does with the folders it is given,
// replacing what is at the name as it moves the finished file.
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { Job, QualityPreset, Settings } from '../../shared/types';
import { DownloadManager } from '../../src/downloads/manager';
import { type MoveNew, placeUnder } from '../../src/downloads/place';
import { MARK } from '../../src/engine/args';
import { lookSaved } from '../../src/storage/savedFiles';
import { moveNew } from '../../src/tools/output';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'dl-places-')));
after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
const folder = () => {
  const dir = path.join(root, String((made += 1)));
  mkdirSync(dir);
  return dir;
};

/** What is in a folder, by name. */
const inside = (dir: string) =>
  Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map((name) => [name, readFileSync(path.join(dir, name), 'utf8')]),
  );

const failing = (code: string) => () =>
  Promise.reject(Object.assign(new Error(code), { code }));

/** As between two disks, where a file can't be linked or renamed. */
const acrossDrives: MoveNew = (from, to) => moveNew(from, to, failing('EXDEV'));

const NAME = 'Film [a].mp4';

interface Setup {
  out: string;
  workDir?: string;
  live?: boolean;
  /** Shell run while it downloads, with $home and $temp, its folders. */
  during?: string;
  /** Shell run right before it looks for the finished file. */
  before?: string;
  move?: MoveNew;
  /** How many run at once. */
  maxConcurrent?: number;
}

function managerAt(setup: Setup): DownloadManager {
  const { out, live, during = '', before = '', move } = setup;
  const maxConcurrent = setup.maxConcurrent ?? 4;
  const dir = folder();
  const ytdlp = path.join(dir, 'yt-dlp');
  writeFileSync(
    ytdlp,
    `#!/bin/sh
name='${NAME}'
for arg in "$@"; do
  if [ "$arg" = -J ]; then
    echo '{"id":"a","title":"Film","extractor_key":"Test","is_live":${live === true},"formats":[]}'
    exit 0
  fi
  if [ "$last" = -P ]; then
    case "$arg" in
      temp:*) temp="\${arg#temp:}" ;;
      subtitle:*) subs="\${arg#subtitle:}" ;;
      *) home="$arg" ;;
    esac
  fi
  if [ "$arg" = -x ]; then sound=1; fi
  last="$arg"
done
progress='${MARK.progress}{"fmt":"1","p":{"status":"downloading","downloaded_bytes":1}}'
echo '${MARK.formats}"1"'
echo "${MARK.name}\\"$home/$name\\""
sleep 0.2
${before}
file="$home/$name"
if [ -e "$file" ]; then
  echo "[download] $file has already been downloaded"
  printf ', details' >> "$file"
else
  printf film > "$temp/$name.part"
  echo "$progress"
  ${live ? 'for i in $(seq 100); do echo "$progress"; sleep 0.1; done; exit 1' : ''}
  sleep 0.1
  ${during}
  mv -f "$temp/$name.part" "$file"
fi
if [ "$sound" = 1 ]; then
  mv -f "$file" "$home/Film [a].m4a"
  file="$home/Film [a].m4a"
fi
echo "${MARK.file}\\"$file\\""
`,
  );
  chmodSync(ytdlp, 0o755);
  return new DownloadManager({
    getBinaries: () =>
      ({ ytdlp, ffmpegDir: null, ffmpeg: null, pathDirs: [] }) as never,
    getSettings: () =>
      ({ downloadDir: out, maxConcurrent, perSiteLimit: 4 }) as Settings,
    workDir: setup.workDir ?? folder(),
    ...(move && { move }),
  });
}

/** Resolves with a job once it is as `when` says. */
const jobWhen = (
  manager: DownloadManager,
  id: string,
  when: (job: Job) => boolean,
) =>
  new Promise<Job>((resolve) => {
    const now = manager.get(id);
    if (now && when(now)) return resolve({ ...now });
    const listener = (job: Job) => {
      if (job.id !== id || !when(job)) return;
      manager.off('job-updated', listener);
      resolve(job);
    };
    manager.on('job-updated', listener);
  });

const ended = (job: Job) =>
  ['completed', 'failed', 'canceled'].includes(job.status);

const download = (
  manager: DownloadManager,
  quality: QualityPreset = 'best',
) => {
  const [job] = manager.enqueue([
    { url: 'https://example.com/a', quality, subtitles: false },
  ]);
  return jobWhen(manager, job.id, ended);
};

/** Starts a live recording, and resolves once something is recorded. */
const record = async (manager: DownloadManager) => {
  const [job] = manager.enqueue([
    { url: 'https://example.com/live', quality: 'best', subtitles: false },
  ]);
  await jobWhen(manager, job.id, (one) => !!one.progress?.downloadedBytes);
  return job.id;
};

const stop = (manager: DownloadManager, id: string) => {
  manager.cancel(id);
  return jobWhen(manager, id, ended);
};

/** Pauses a recording, and resolves once its process has stopped. */
const pause = (manager: DownloadManager, id: string) => {
  manager.pause(id);
  return jobWhen(manager, id, (job) => job.status === 'paused');
};

/** Lets what a run still does after its last word come to its end. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 50));

const ways: [string, MoveNew | undefined][] = [
  ['on the same drive', undefined],
  ['across drives', acrossDrives],
];

for (const [where, move] of ways) {
  describe(`a download saved ${where}`, () => {
    test('has its own name with nothing in the way', async () => {
      const out = folder();
      const manager = managerAt({ out, move });
      const job = await download(manager);
      assert.equal(job.status, 'completed');
      assert.equal(job.outputPath, path.join(out, NAME));
      assert.deepEqual(inside(out), { [NAME]: 'film' });
      await manager.shutdown();
    });

    test('leaves a file that took its name meanwhile', async () => {
      const out = folder();
      const manager = managerAt({
        out,
        move,
        during: `printf theirs > '${path.join(out, NAME)}'`,
      });
      const job = await download(manager);
      const saved = path.join(out, 'Film [a] (2).mp4');
      assert.equal(job.outputPath, saved);
      assert.equal(job.fileSize, 4);
      assert.deepEqual(inside(out), {
        [NAME]: 'theirs',
        'Film [a] (2).mp4': 'film',
      });
      // What is noted as saved is the one really saved.
      const [record_] = manager.savedRecords();
      assert.deepEqual(record_.files, [saved]);
      assert.deepEqual(record_.prints, [lookSaved(saved)]);
      await manager.shutdown();
    });
  });

  describe(`a stopped recording saved ${where}`, () => {
    test('has its own name with nothing in the way', async () => {
      const out = folder();
      const workDir = folder();
      const manager = managerAt({ out, workDir, live: true, move });
      const job = await stop(manager, await record(manager));
      assert.equal(job.status, 'completed');
      assert.equal(job.outputPath, path.join(out, NAME));
      assert.deepEqual(inside(out), { [NAME]: 'film' });
      await manager.shutdown();
      assert.deepEqual(readdirSync(path.join(workDir, 'jobs')), []);
    });

    test('leaves a file that has its name', async () => {
      const out = folder();
      const manager = managerAt({ out, live: true, move });
      const id = await record(manager);
      writeFileSync(path.join(out, NAME), 'theirs');
      const job = await stop(manager, id);
      const saved = path.join(out, 'Film [a] (2).mp4');
      assert.equal(job.outputPath, saved);
      assert.deepEqual(inside(out), {
        [NAME]: 'theirs',
        'Film [a] (2).mp4': 'film',
      });
      const [record_] = manager.savedRecords();
      assert.deepEqual(record_.files, [saved]);
      assert.deepEqual(record_.prints, [lookSaved(saved)]);
      await manager.shutdown();
    });

    test('leaves another stopped at the same moment', async () => {
      const out = folder();
      const manager = managerAt({ out, live: true, move });
      const ids = await Promise.all([record(manager), record(manager)]);
      const jobs = await Promise.all(ids.map((id) => stop(manager, id)));
      assert.deepEqual(jobs.map((job) => job.outputPath).sort(), [
        path.join(out, 'Film [a] (2).mp4'),
        path.join(out, NAME),
      ]);
      assert.deepEqual(inside(out), {
        [NAME]: 'film',
        'Film [a] (2).mp4': 'film',
      });
      await manager.shutdown();
    });
  });

  test(`a file put there right before the move is left, ${where}`, async () => {
    const out = folder();
    const from = path.join(folder(), 'part');
    writeFileSync(from, 'film');
    let first = true;
    const placed = await placeUnder(from, out, NAME, async (source, to) => {
      if (first) writeFileSync(to, 'theirs');
      first = false;
      await (move ?? moveNew)(source, to);
    });
    assert.equal(placed, path.join(out, 'Film [a] (2).mp4'));
    assert.deepEqual(inside(out), {
      [NAME]: 'theirs',
      'Film [a] (2).mp4': 'film',
    });
    assert.equal(existsSync(from), false);
  });
}

describe('a download, with the save folder', () => {
  test('uses the finished file that is there already', async () => {
    const out = folder();
    writeFileSync(path.join(out, NAME), 'finished before');
    const manager = managerAt({ out });
    const job = await download(manager);
    assert.equal(job.outputPath, path.join(out, NAME));
    assert.deepEqual(inside(out), { [NAME]: 'finished before, details' });
    // It may be the person's own.
    assert.deepEqual(manager.savedRecords()[0].prints, [null]);
    await manager.shutdown();
  });

  test('leaves the subtitles there, and adds those that aren’t', async () => {
    const out = folder();
    writeFileSync(path.join(out, NAME), 'finished before');
    writeFileSync(path.join(out, 'Film [a].en.vtt'), 'theirs');
    const manager = managerAt({
      out,
      before: `if [ -n "$subs" ]; then
  printf words > "$subs/Film [a].en.vtt"
  printf palabras > "$subs/Film [a].es.vtt"
fi`,
    });
    await download(manager);
    assert.deepEqual(inside(out), {
      [NAME]: 'finished before, details',
      'Film [a].en.vtt': 'theirs',
      'Film [a].es.vtt': 'palabras',
    });
    await manager.shutdown();
  });

  test('is downloaded after all when the file there goes meanwhile', async () => {
    const out = folder();
    const file = path.join(out, NAME);
    writeFileSync(file, 'finished before');
    // Gone as yt-dlp looks for it, and another there as it has finished.
    const manager = managerAt({
      out,
      before: `if [ "$home" = '${out}' ]; then rm '${file}'; fi`,
      during: `printf theirs > '${file}'`,
    });
    const job = await download(manager);
    assert.equal(job.outputPath, path.join(out, 'Film [a] (2).mp4'));
    assert.deepEqual(inside(out), {
      [NAME]: 'theirs',
      'Film [a] (2).mp4': 'film',
    });
    await manager.shutdown();
  });

  test('of sound alone leaves the video and the sound there', async () => {
    const out = folder();
    writeFileSync(path.join(out, NAME), 'their video');
    writeFileSync(path.join(out, 'Film [a].m4a'), 'their sound');
    const manager = managerAt({ out });
    const job = await download(manager, 'audio');
    assert.equal(job.outputPath, path.join(out, 'Film [a] (2).m4a'));
    assert.deepEqual(inside(out), {
      [NAME]: 'their video',
      'Film [a].m4a': 'their sound',
      'Film [a] (2).m4a': 'film',
    });
    await manager.shutdown();
  });

  test('gives its subtitles the name it got itself', async () => {
    const out = folder();
    const manager = managerAt({
      out,
      during: `printf words > "$home/Film [a].en.vtt"
printf theirs > '${path.join(out, NAME)}'
printf theirs > '${path.join(out, 'Film [a].en.vtt')}'`,
    });
    await download(manager);
    assert.deepEqual(inside(out), {
      [NAME]: 'theirs',
      'Film [a].en.vtt': 'theirs',
      'Film [a] (2).mp4': 'film',
      'Film [a] (2).en.vtt': 'words',
    });
    await manager.shutdown();
  });

  test('with a file where its folder should be fails before downloading, naming no path', async () => {
    const out = path.join(folder(), 'file');
    writeFileSync(out, 'theirs');
    const manager = managerAt({ out });
    const job = await download(manager);
    assert.equal(job.status, 'failed');
    assert.equal(job.error?.category, 'permission');
    assert.ok(!JSON.stringify(job.error).includes(root));
    assert.equal(readFileSync(out, 'utf8'), 'theirs');
    await manager.shutdown();
  });

  test('is kept when it can’t be moved, and moved when tried again', async () => {
    const out = folder();
    let full = true;
    const manager = managerAt({
      out,
      move: (from, to) => (full ? failing('ENOSPC')() : moveNew(from, to)),
    });
    const job = await download(manager);
    assert.equal(job.status, 'failed');
    assert.equal(job.error?.category, 'disk_full');
    full = false;
    manager.retry(job.id);
    const again = await jobWhen(manager, job.id, ended);
    assert.equal(again.outputPath, path.join(out, NAME));
    await manager.shutdown();
  });
});

describe('stopping meanwhile', () => {
  test('a download cancelled as it is moved leaves nothing', async () => {
    const out = folder();
    let id = '';
    const manager = managerAt({
      out,
      move: async (from, to) => {
        manager.cancel(id);
        await moveNew(from, to);
      },
    });
    const done = download(manager);
    id = manager.list()[0].id;
    assert.equal((await done).status, 'canceled');
    assert.deepEqual(inside(out), {});
    await manager.shutdown();
  });

  test('one cancelled as its move fails is cancelled, not failed', async () => {
    const workDir = folder();
    let id = '';
    const manager = managerAt({
      out: folder(),
      workDir,
      move: () => {
        manager.cancel(id);
        return failing('ENOSPC')();
      },
    });
    const done = download(manager);
    id = manager.list()[0].id;
    assert.equal((await done).status, 'canceled');
    assert.deepEqual(readdirSync(path.join(workDir, 'jobs')), []);
    await manager.shutdown();
  });

  test('a recording paused right after it was stopped is still kept', async () => {
    const out = folder();
    const manager = managerAt({ out, live: true });
    const id = await record(manager);
    manager.cancel(id);
    manager.pause(id);
    const job = await jobWhen(manager, id, ended);
    assert.equal(job.outputPath, path.join(out, NAME));
    await manager.shutdown();
  });

  test('a recording stopped right before a quit is kept', async () => {
    const out = folder();
    const manager = managerAt({ out, live: true });
    const id = await record(manager);
    manager.cancel(id);
    await manager.shutdown();
    assert.equal(manager.get(id)?.status, 'completed');
    assert.deepEqual(inside(out), { [NAME]: 'film' });
  });

  test('a recording still stopping as Offlane ended is moved at the next start', async () => {
    const out = folder();
    const workDir = folder();
    const manager = managerAt({ out, workDir, live: true });
    const id = await record(manager);
    await manager.shutdown();
    // As the list is left by a quit that couldn't wait for it to stop.
    const list = path.join(workDir, 'jobs.json');
    const [kept] = JSON.parse(readFileSync(list, 'utf8')) as Job[];
    writeFileSync(
      list,
      JSON.stringify([{ ...kept, status: 'downloading', stopped: true }]),
    );
    const later = managerAt({ out, workDir, live: true });
    later.start();
    const job = await jobWhen(later, id, ended);
    assert.equal(job.outputPath, path.join(out, NAME));
    await later.shutdown();
  });
});

describe('a recording that can’t be moved', () => {
  test('stays, is said, and is only moved when tried again, even after a restart', async () => {
    const out = folder();
    const workDir = folder();
    const manager = managerAt({
      out,
      workDir,
      live: true,
      move: failing('EACCES'),
    });
    const id = await record(manager);
    const job = await stop(manager, id);
    assert.equal(job.status, 'failed');
    assert.equal(job.error?.category, 'permission');
    assert.ok(!('stopped' in job));
    assert.deepEqual(inside(out), {});
    const part = path.join(workDir, 'jobs', id, `${NAME}.part`);
    assert.equal(readFileSync(part, 'utf8'), 'film');
    await manager.shutdown();
    // Would write over it, were it recorded again.
    writeFileSync(part, 'film as recorded');

    const later = managerAt({ out, workDir, live: true });
    assert.ok(!('stopped' in later.list()[0]));
    later.retry(id);
    const moved = await jobWhen(later, id, ended);
    assert.equal(moved.outputPath, path.join(out, NAME));
    assert.deepEqual(inside(out), { [NAME]: 'film as recorded' });
    await later.shutdown();
  });
});

describe('a recording stopped while it is paused', () => {
  for (const [where, move] of ways) {
    test(`is saved ${where}, never over a file there`, async () => {
      const out = folder();
      const workDir = folder();
      const manager = managerAt({ out, workDir, live: true, move });
      const id = await record(manager);
      await pause(manager, id);
      await settled();
      writeFileSync(path.join(out, NAME), 'theirs');
      const job = await stop(manager, id);
      const saved = path.join(out, 'Film [a] (2).mp4');
      assert.equal(job.status, 'completed');
      assert.equal(job.outputPath, saved);
      assert.equal(job.fileSize, 4);
      assert.deepEqual(inside(out), {
        [NAME]: 'theirs',
        'Film [a] (2).mp4': 'film',
      });
      const [record_] = manager.savedRecords();
      assert.deepEqual(record_.files, [saved]);
      assert.deepEqual(record_.prints, [lookSaved(saved)]);
      await manager.shutdown();
      assert.deepEqual(readdirSync(path.join(workDir, 'jobs')), []);
    });
  }

  test('is saved when stopped the moment it has paused', async () => {
    const out = folder();
    const manager = managerAt({ out, live: true });
    const id = await record(manager);
    // Told of the pause while its run is still ending.
    manager.on('job-updated', (job) => {
      if (job.status === 'paused') manager.cancel(id);
    });
    manager.pause(id);
    const job = await jobWhen(manager, id, ended);
    assert.equal(job.status, 'completed');
    assert.deepEqual(inside(out), { [NAME]: 'film' });
    await manager.shutdown();
  });

  test('is saved after a restart', async () => {
    const out = folder();
    const workDir = folder();
    const manager = managerAt({ out, workDir, live: true });
    const id = await record(manager);
    await pause(manager, id);
    await manager.shutdown();

    const later = managerAt({ out, workDir, live: true });
    later.start();
    assert.equal(later.get(id)?.status, 'paused');
    const job = await stop(later, id);
    assert.equal(job.status, 'completed');
    assert.deepEqual(inside(out), { [NAME]: 'film' });
    await later.shutdown();
  });

  test('is saved at the next start when Offlane is quitting', async () => {
    const out = folder();
    const workDir = folder();
    const manager = managerAt({ out, workDir, live: true });
    const id = await record(manager);
    await pause(manager, id);
    await settled();
    const quit = manager.shutdown();
    manager.cancel(id);
    await quit;
    assert.deepEqual(inside(out), {});

    const later = managerAt({ out, workDir, live: true });
    later.start();
    const job = await jobWhen(later, id, ended);
    assert.equal(job.status, 'completed');
    assert.deepEqual(inside(out), { [NAME]: 'film' });
    await later.shutdown();
  });

  test('is saved once when stop is pressed twice', async () => {
    const out = folder();
    const manager = managerAt({ out, live: true });
    const id = await record(manager);
    await pause(manager, id);
    await settled();
    manager.cancel(id);
    const job = await stop(manager, id);
    assert.equal(job.status, 'completed');
    manager.cancel(id);
    await settled();
    assert.equal(manager.get(id)?.status, 'completed');
    assert.deepEqual(inside(out), { [NAME]: 'film' });
    await manager.shutdown();
  });

  test('is saved when stopped right after it is resumed', async () => {
    const out = folder();
    const manager = managerAt({ out, live: true });
    const id = await record(manager);
    await pause(manager, id);
    await settled();
    manager.resume(id);
    const job = await stop(manager, id);
    assert.equal(job.status, 'completed');
    assert.deepEqual(inside(out), { [NAME]: 'film' });
    await manager.shutdown();
  });

  test('is saved when stopped as it is looked up again after a restart', async () => {
    const out = folder();
    const workDir = folder();
    const manager = managerAt({ out, workDir, live: true });
    const id = await record(manager);
    await pause(manager, id);
    await manager.shutdown();

    const later = managerAt({ out, workDir, live: true });
    later.start();
    later.resume(id);
    await jobWhen(later, id, (one) => one.status === 'probing');
    const job = await stop(later, id);
    assert.equal(job.status, 'completed');
    assert.deepEqual(inside(out), { [NAME]: 'film' });
    await later.shutdown();
  });

  test('is saved while it is queued again, without waiting for its turn', async () => {
    const out = folder();
    const manager = managerAt({ out, live: true, maxConcurrent: 1 });
    const id = await record(manager);
    await pause(manager, id);
    await settled();
    const other = await record(manager);
    manager.resume(id);
    assert.equal(manager.get(id)?.status, 'queued');
    const job = await stop(manager, id);
    assert.equal(job.status, 'completed');
    assert.deepEqual(inside(out), { [NAME]: 'film' });
    assert.equal(manager.get(other)?.status, 'downloading');
    await manager.shutdown();
  });

  test('is kept when it can’t be moved, and moved when tried again', async () => {
    const out = folder();
    let full = true;
    const manager = managerAt({
      out,
      live: true,
      move: (from, to) => (full ? failing('ENOSPC')() : moveNew(from, to)),
    });
    const id = await record(manager);
    await pause(manager, id);
    await settled();
    const job = await stop(manager, id);
    assert.equal(job.status, 'failed');
    assert.equal(job.error?.category, 'disk_full');
    full = false;
    manager.retry(id);
    const again = await jobWhen(manager, id, ended);
    assert.equal(again.outputPath, path.join(out, NAME));
    await manager.shutdown();
  });

  test('is cancelled with nothing recorded, and can be recorded again', async () => {
    const out = folder();
    const workDir = folder();
    const manager = managerAt({ out, workDir, live: true });
    const id = await record(manager);
    await pause(manager, id);
    await settled();
    rmSync(path.join(workDir, 'jobs', id, `${NAME}.part`));
    // Pressed again as it ends, too.
    manager.on('job-updated', (job) => {
      if (job.status === 'canceled') setImmediate(() => manager.cancel(id));
    });
    const job = await stop(manager, id);
    assert.equal(job.status, 'canceled');
    assert.equal(job.outputPath, undefined);
    await settled();
    assert.deepEqual(inside(out), {});
    assert.deepEqual(readdirSync(path.join(workDir, 'jobs')), []);
    manager.retry(id);
    await jobWhen(manager, id, (one) => one.status === 'downloading');
    await manager.shutdown();
  });
});

describe('a recording stopped before anything came in', () => {
  for (const paused of [true, false]) {
    test(`is cancelled ${paused ? 'while paused' : 'as it runs'}, leaving no empty file`, async () => {
      const out = folder();
      const workDir = folder();
      // yt-dlp makes its file before the first piece of the stream is there.
      const manager = managerAt({
        out,
        workDir,
        live: true,
        before: ': > "$temp/$name.part"; sleep 5',
      });
      const [{ id }] = manager.enqueue([
        { url: 'https://example.com/live', quality: 'best', subtitles: false },
      ]);
      const part = path.join(workDir, 'jobs', id, `${NAME}.part`);
      while (!existsSync(part)) await settled();
      if (paused) {
        await pause(manager, id);
        await settled();
      }
      const job = await stop(manager, id);
      assert.equal(job.status, 'canceled');
      assert.equal(job.outputPath, undefined);
      assert.deepEqual(inside(out), {});
      await settled();
      assert.deepEqual(readdirSync(path.join(workDir, 'jobs')), []);
      await manager.shutdown();
    });
  }
});

describe('what is still cleaned away', () => {
  test('a paused recording, when all paused downloads are cleared', async () => {
    const out = folder();
    const workDir = folder();
    const manager = managerAt({ out, workDir, live: true });
    const id = await record(manager);
    await pause(manager, id);
    await settled();
    await manager.discardUnfinished();
    assert.equal(manager.get(id)?.status, 'canceled');
    assert.deepEqual(inside(out), {});
    assert.deepEqual(readdirSync(path.join(workDir, 'jobs')), []);
    await manager.shutdown();
  });

  test('one stopped as it is being cleared, which can be recorded again', async () => {
    const out = folder();
    const manager = managerAt({ out, live: true });
    const id = await record(manager);
    await pause(manager, id);
    await settled();
    const said: string[] = [];
    manager.on('job-updated', (job) => said.push(job.status));
    const cleared = manager.discardUnfinished();
    manager.cancel(id);
    await cleared;
    await settled();
    assert.deepEqual(said, ['canceled']);
    assert.deepEqual(inside(out), {});
    manager.retry(id);
    await jobWhen(manager, id, (one) => one.status === 'downloading');
    await manager.shutdown();
  });

  for (const way of ['cleared', 'cancelled']) {
    test(`one tried again as it is being ${way}, which can still be stopped`, async () => {
      const out = folder();
      let full = true;
      const manager = managerAt({
        out,
        move: (from, to) => (full ? failing('ENOSPC')() : moveNew(from, to)),
      });
      const { id, status } = await download(manager);
      assert.equal(status, 'failed');
      await settled();
      full = false;
      const said: string[] = [];
      manager.on('job-updated', (job) => said.push(job.status));
      const cleared =
        way === 'cleared' ? manager.discardUnfinished() : manager.cancel(id);
      manager.retry(id);
      await cleared;
      await settled();
      assert.ok(!said.includes('canceled'));
      assert.equal((await stop(manager, id)).status, 'canceled');
      await settled();
      assert.deepEqual(inside(out), {});
      await manager.shutdown();
    });
  }

  test('an ordinary download cancelled while it is paused', async () => {
    const out = folder();
    const workDir = folder();
    // Its progress is said again, as the first may be too soon to be told.
    const manager = managerAt({
      out,
      workDir,
      during: 'sleep 0.3; echo "$progress"; sleep 5',
    });
    const [{ id }] = manager.enqueue([
      { url: 'https://example.com/a', quality: 'best', subtitles: false },
    ]);
    await jobWhen(manager, id, (one) => !!one.progress?.downloadedBytes);
    await pause(manager, id);
    await settled();
    const part = path.join(workDir, 'jobs', id, `${NAME}.part`);
    assert.equal(readFileSync(part, 'utf8'), 'film');
    // Said only once no files are left.
    const said = new Promise<Job>((resolve) => {
      manager.once('job-updated', resolve);
    });
    manager.cancel(id);
    assert.equal((await said).status, 'canceled');
    assert.deepEqual(inside(out), {});
    assert.deepEqual(readdirSync(path.join(workDir, 'jobs')), []);
    await manager.shutdown();
  });
});
