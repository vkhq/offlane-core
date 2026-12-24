// SPDX-License-Identifier: GPL-3.0-or-later
// A file that is in the save folder as a download starts is the person's: it
// is never written into, whatever is downloaded. yt-dlp is a script that
// does what yt-dlp does with a file it finds under the name, which is to use
// it and write the video's details into it.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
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
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { DownloadRequest, Job, Settings } from '../../shared/types';
import { DownloadManager } from '../../src/downloads/manager';
import { shownName } from '../../src/downloads/place';
import { MARK } from '../../src/engine/args';
import { clip, ffprobe, noFfmpeg, probe } from '../fixtures/media';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'dl-own-')));
after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
const folder = () => {
  const dir = path.join(root, String((made += 1)));
  mkdirSync(dir);
  return dir;
};

const NAME = 'Film [a].mp4';
const numbered = (n: number) => `Film [a] (${n}).mp4`;

/** All that must stay as it was of a person's file. */
const lookOf = (file: string) => {
  const { size, mtimeMs, ctimeMs, birthtimeMs, ino, mode } = statSync(file);
  const sum = createHash('sha256').update(readFileSync(file)).digest('hex');
  return { size, mtimeMs, ctimeMs, birthtimeMs, ino, mode, sum };
};

interface Setup {
  out: string;
  workDir?: string;
  /** Shell run in place of making the file, with $home, $name and $format. */
  make?: string;
  live?: boolean;
  settings?: Partial<Settings>;
  /** The site's name for the video. */
  id?: string;
  /** What yt-dlp names it; NAME if not given. */
  name?: string;
}

/** A manager, and how often its yt-dlp has made a file. */
function managerAt(setup: Setup) {
  const dir = folder();
  const ytdlp = path.join(dir, 'yt-dlp');
  const runs = path.join(dir, 'runs');
  writeFileSync(runs, '');
  const id = setup.id ?? 'a';
  writeFileSync(
    ytdlp,
    `#!/bin/sh
name='${setup.name ?? NAME}'
for arg in "$@"; do
  if [ "$arg" = -J ]; then
    echo '{"id":"${id}","title":"Film","extractor_key":"Test","webpage_url":"https://example.com/${id}","is_live":${setup.live === true},"formats":[]}'
    exit 0
  fi
  if [ "$last" = -P ]; then
    case "$arg" in
      temp:*) temp="\${arg#temp:}" ;;
      *) home="$arg" ;;
    esac
  fi
  if [ "$last" = -f ]; then format="$arg"; fi
  if [ "$arg" = -x ]; then sound=1; fi
  last="$arg"
done
echo "${MARK.formats}\\"$format\\""
echo "${MARK.name}\\"$home/$name\\""
sleep 0.2
file="$home/$name"
if [ ! -e "$file" ]; then
  echo made >> '${runs}'
  ${setup.make ?? `printf 'film as %s' "$format" > "$temp/$name.part"`}
  mv -f "$temp/$name.part" "$file"
fi
printf ', details' >> "$file"
if [ "$sound" = 1 ]; then
  mv -f "$file" "$home/Film [a].m4a"
  file="$home/Film [a].m4a"
fi
echo "${MARK.file}\\"$file\\""
`,
  );
  chmodSync(ytdlp, 0o755);
  const manager = new DownloadManager({
    getBinaries: () =>
      ({
        ytdlp,
        ffmpegDir: ffprobe && path.dirname(ffprobe),
        ffmpeg: null,
        pathDirs: [],
      }) as never,
    getSettings: () =>
      ({
        downloadDir: setup.out,
        maxConcurrent: 4,
        perSiteLimit: 4,
        ...setup.settings,
      }) as Settings,
    workDir: setup.workDir ?? folder(),
  });
  return {
    manager,
    runs: () => readFileSync(runs, 'utf8').split('\n').length - 1,
  };
}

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

const download = async (
  manager: DownloadManager,
  request: Partial<DownloadRequest> = {},
) => {
  const [job] = manager.enqueue([
    {
      url: 'https://example.com/a',
      quality: 'best',
      subtitles: false,
      ...request,
    },
  ]);
  const last = await jobWhen(manager, job.id, ended);
  assert.equal(last.status, 'completed', last.error?.raw ?? '');
  return last;
};

describe('a person’s file on the download’s name', () => {
  const ways: [string, Partial<DownloadRequest>, string][] = [
    ['a video', {}, numbered(2)],
    ['one with subtitles', { subtitles: true }, numbered(2)],
    ['sound alone', { quality: 'audio' }, 'Film [a].m4a'],
  ];
  for (const [what, request, saved] of ways) {
    test(`is never written to by ${what}`, async () => {
      const out = folder();
      const theirs = path.join(out, NAME);
      writeFileSync(theirs, 'their own film');
      utimesSync(theirs, 1_600_000_000, 1_600_000_000);
      const before = lookOf(theirs);
      const { manager, runs } = managerAt({ out });
      const job = await download(manager, request);
      assert.deepEqual(lookOf(theirs), before);
      assert.equal(job.outputPath, path.join(out, saved));
      assert.match(
        readFileSync(job.outputPath!, 'utf8'),
        /^film as .*details$/,
      );
      assert.equal(runs(), 1);
      await manager.shutdown();
    });
  }

  test(
    'nor is a real film, where the download is really made',
    {
      skip: noFfmpeg ?? false,
    },
    async () => {
      const out = folder();
      const theirs = path.join(out, NAME);
      copyFileSync(clip({ seconds: 1, size: [160, 120] }), theirs);
      const before = lookOf(theirs);
      const site = clip({ seconds: 1, size: [320, 240] });
      const { manager } = managerAt({
        out,
        make: `cp '${site}' "$temp/$name.part"`,
      });
      const job = await download(manager);
      assert.deepEqual(lookOf(theirs), before);
      assert.equal(job.outputPath, path.join(out, numbered(2)));
      assert.equal(probe(job.outputPath!).video?.width, 320);
      await manager.shutdown();
    },
  );

  test('is left by a playlist’s downloads, one after another', async () => {
    const out = folder();
    const theirs = path.join(out, NAME);
    writeFileSync(theirs, 'their own film');
    const before = lookOf(theirs);
    const { manager } = managerAt({ out });
    const jobs = manager.enqueue(
      ['best', '720'].map((quality) => ({
        url: 'https://example.com/a',
        quality: quality as DownloadRequest['quality'],
        subtitles: false,
      })),
    );
    await Promise.all(jobs.map(({ id }) => jobWhen(manager, id, ended)));
    assert.deepEqual(lookOf(theirs), before);
    assert.deepEqual(readdirSync(out).sort(), [numbered(2), numbered(3), NAME]);
    await manager.shutdown();
  });

  test('is left by a download that was paused and goes on', async () => {
    const out = folder();
    const workDir = folder();
    const theirs = path.join(out, NAME);
    // Its partial file is gone on with, as yt-dlp does.
    const make = `if [ -e "$temp/$name.part" ]; then printf ' two' >> "$temp/$name.part"
else
  printf one > "$temp/$name.part"
  sleep 5
fi`;
    const first = managerAt({ out, workDir, make }).manager;
    const [{ id }] = first.enqueue([
      { url: 'https://example.com/a', quality: 'best', subtitles: false },
    ]);
    const part = path.join(workDir, 'jobs', id, `${NAME}.part`);
    while (!existsSync(part) || statSync(part).size === 0) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await first.shutdown();
    writeFileSync(theirs, 'their own film');
    const before = lookOf(theirs);
    const later = managerAt({ out, workDir, make }).manager;
    later.start();
    const job = await jobWhen(later, id, ended);
    assert.deepEqual(lookOf(theirs), before);
    assert.equal(job.outputPath, path.join(out, numbered(2)));
    assert.equal(readFileSync(job.outputPath!, 'utf8'), 'one two, details');
    await later.shutdown();
  });

  test('is never said to be the download when its streams weren’t merged', async () => {
    const out = folder();
    const theirs = path.join(out, NAME);
    writeFileSync(theirs, 'their own film');
    const before = lookOf(theirs);
    const { manager } = managerAt({
      out,
      make: `printf 'the picture' > "$home/Film [a].f1.mp4"
printf sound > "$home/Film [a].f2.m4a"
echo "${MARK.file}\\"$file\\""
exit 0`,
    });
    const job = await download(manager);
    assert.deepEqual(lookOf(theirs), before);
    assert.equal(job.outputPath, path.join(out, 'Film [a].f1.mp4'));
    assert.equal(readdirSync(out).length, 3);
    await manager.shutdown();
  });
});

describe('a name that starts with a dot', () => {
  test('is saved without it, and so are its subtitles', async () => {
    const out = folder();
    const theirs = path.join(out, 'm3u8 list [a].mp4');
    writeFileSync(theirs, 'their own film');
    const { manager } = managerAt({
      out,
      name: '..m3u8 list [a].mp4',
      make: `printf film > "$temp/$name.part"
printf words > "$home/..m3u8 list [a].en.vtt"`,
    });
    const job = await download(manager);
    assert.equal(job.outputPath, path.join(out, 'm3u8 list [a] (2).mp4'));
    assert.deepEqual(readdirSync(out).sort(), [
      'm3u8 list [a] (2).en.vtt',
      'm3u8 list [a] (2).mp4',
      'm3u8 list [a].mp4',
    ]);
    // It is still known as the same when asked for again.
    const again = await download(manager);
    assert.equal(again.outputPath, job.outputPath);
    await manager.shutdown();
  });

  test('is lost by streams that weren’t merged too', async () => {
    const out = folder();
    const { manager } = managerAt({
      out,
      name: '.film [a].mp4',
      make: `printf 'the picture' > "$home/.film [a].f1.mp4"
printf sound > "$home/.film [a].f2.m4a"
echo "${MARK.file}\\"$file\\""
exit 0`,
    });
    await download(manager);
    assert.deepEqual(readdirSync(out).sort(), [
      'film [a].f1.mp4',
      'film [a].f2.m4a',
    ]);
    await manager.shutdown();
  });

  test('is Untitled where only dots were left of its title', () => {
    for (const [name, shown] of [
      ['Film [a].mp4', 'Film [a].mp4'],
      ['.m3u8 list [a].mp4', 'm3u8 list [a].mp4'],
      ['. .hidden [a].mp4', 'hidden [a].mp4'],
      ['.[Live] show [a].mp4', '[Live] show [a].mp4'],
      ['... [a].mp4', 'Untitled [a].mp4'],
      ['... [a].f1.mp4', 'Untitled [a].f1.mp4'],
      ['...', 'Untitled'],
    ]) {
      assert.equal(shownName(name), shown);
    }
  });
});

describe('the same video again', () => {
  test('isn’t made twice, also after a restart, and its file is untouched', async () => {
    const out = folder();
    const workDir = folder();
    const first = managerAt({ out, workDir });
    const { outputPath } = await download(first.manager);
    const before = lookOf(outputPath!);
    const again = await download(first.manager);
    assert.equal(again.outputPath, outputPath);
    assert.equal(first.runs(), 1);
    await first.manager.shutdown();

    const later = managerAt({ out, workDir });
    // The page is never told what it is known by.
    assert.ok(!('made' in later.manager.list()[0]));
    const third = await download(later.manager);
    assert.equal(third.outputPath, outputPath);
    assert.equal(third.fileSize, before.size);
    assert.equal(later.runs(), 0);
    assert.deepEqual(lookOf(outputPath!), before);
    assert.deepEqual(readdirSync(out), [NAME]);
    // Known still, once the first is off the list.
    for (const { id } of later.manager.list().slice(0, 2)) {
      later.manager.remove(id);
    }
    await download(later.manager);
    assert.equal(later.runs(), 0);
    await later.manager.shutdown();
  });

  test('is made at each quality asked for', async () => {
    const out = folder();
    const { manager, runs } = managerAt({ out });
    await download(manager, { quality: '360' });
    const better = await download(manager, { quality: '1080' });
    assert.equal(better.outputPath, path.join(out, numbered(2)));
    assert.match(readFileSync(better.outputPath!, 'utf8'), /1080/);
    // Each is known by its own file from then on.
    const worse = await download(manager, { quality: '360' });
    assert.equal(worse.outputPath, path.join(out, NAME));
    assert.equal(runs(), 2);
    await manager.shutdown();
  });

  const changes: [string, (file: string) => void][] = [
    ['was edited', (file) => appendFileSync(file, ', edited')],
    [
      'was replaced by one as large and as old',
      (file) => {
        const { size, mtimeMs } = statSync(file);
        writeFileSync(`${file}.new`, 'x'.repeat(size));
        utimesSync(`${file}.new`, mtimeMs / 1000, mtimeMs / 1000);
        renameSync(`${file}.new`, file);
      },
    ],
  ];
  for (const [what, change] of changes) {
    test(`is made again when its file ${what}`, async () => {
      const out = folder();
      const { manager, runs } = managerAt({ out });
      const { outputPath } = await download(manager);
      change(outputPath!);
      const before = lookOf(outputPath!);
      const again = await download(manager);
      assert.equal(again.outputPath, path.join(out, numbered(2)));
      assert.deepEqual(lookOf(outputPath!), before);
      assert.equal(runs(), 2);
      await manager.shutdown();
    });
  }

  test('is made again when its file is gone', async () => {
    const out = folder();
    const { manager, runs } = managerAt({ out });
    const { outputPath } = await download(manager);
    rmSync(outputPath!);
    await download(manager);
    assert.deepEqual(readdirSync(out), [NAME]);
    assert.equal(runs(), 2);
    await manager.shutdown();
  });

  test('is made for another video of the same name', async () => {
    const out = folder();
    const workDir = folder();
    const first = managerAt({ out, workDir });
    await download(first.manager);
    await first.manager.shutdown();
    const other = managerAt({ out, workDir, id: 'b' });
    const job = await download(other.manager);
    assert.equal(job.outputPath, path.join(out, numbered(2)));
    await other.manager.shutdown();
  });

  test('is still known where the save folder’s move put it', async () => {
    const from = folder();
    const to = folder();
    const workDir = folder();
    const first = managerAt({ out: from, workDir });
    const { outputPath } = await download(first.manager);
    renameSync(outputPath!, path.join(to, NAME));
    first.manager.followFolder(from, to);
    await first.manager.shutdown();
    const later = managerAt({ out: to, workDir });
    const job = await download(later.manager);
    assert.equal(job.outputPath, path.join(to, NAME));
    assert.equal(later.runs(), 0);
    await later.manager.shutdown();
  });

  test('is made after all when its file goes just as it is found', async () => {
    const out = folder();
    const { manager, runs } = managerAt({ out });
    const { outputPath } = await download(manager);
    const [{ id }] = manager.enqueue([
      { url: 'https://example.com/a', quality: 'best', subtitles: false },
    ]);
    // Right after yt-dlp has said the name, while it is being stopped.
    const inner = manager as unknown as {
      savedAlready: (job: Job, key: string | null) => Job | undefined;
    };
    const real = inner.savedAlready.bind(manager);
    inner.savedAlready = (job, key) => {
      const found = real(job, key);
      if (found) rmSync(outputPath!);
      return found;
    };
    const job = await jobWhen(manager, id, ended);
    assert.equal(job.status, 'completed');
    assert.ok(existsSync(job.outputPath!));
    assert.equal(runs(), 2);
    await manager.shutdown();
  });
});
