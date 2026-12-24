// SPDX-License-Identifier: GPL-3.0-or-later
// A live recording that is paused and resumed keeps all it recorded: joined
// into one file, or each piece on its own. yt-dlp is a script that records
// real pieces, one each time it runs, and writes over its .part file as
// yt-dlp does with a stream.
import assert from 'node:assert/strict';
import {
  appendFileSync,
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
import { after, before, describe, test } from 'node:test';

import type { Job, Settings } from '../../shared/types';
import { DownloadManager } from '../../src/downloads/manager';
import type { MoveNew } from '../../src/downloads/place';
import { MARK } from '../../src/engine/args';
import { downloadNote } from '../../src/lifecycle';
import { lookSaved } from '../../src/storage/savedFiles';
import { moveNew } from '../../src/tools/output';
import { ffmpeg, noFfmpeg, probe } from '../fixtures/media';
import { piece, pictures } from '../fixtures/recorded';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'dl-resumed-')));
after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
const folder = () => {
  const dir = path.join(root, String((made += 1)));
  mkdirSync(dir);
  return dir;
};

const NAME = 'Film [a].mp4';
const numbered = (n: number) => `Film [a] (${n}).mp4`;

interface Setup {
  /** What each run records, in turn. */
  pieces: string[];
  /** The runs, counted from 1, that finish their file when stopped. */
  finishes?: number[];
  /** What a run does once the pieces are all recorded: "ends" is a stream
   *  that is over, as the site then says; "gone" one it no longer has. */
  after?: 'ends' | 'gone';
  /** The last run ends on its own, as its stream does. */
  lastEnds?: boolean;
  move?: MoveNew;
  noFfmpeg?: boolean;
  /** What yt-dlp names it; NAME if not given. */
  name?: string;
  /** How many run at once. */
  maxConcurrent?: number;
}

/** One recording's place: its yt-dlp, folders and managers. */
function placeFor(setup: Setup) {
  const dir = folder();
  const out = folder();
  const workDir = folder();
  const count = path.join(dir, 'count');
  writeFileSync(count, '');
  setup.pieces.forEach((file, at) =>
    writeFileSync(path.join(dir, `piece-${at + 1}`), readFileSync(file)),
  );
  const ytdlp = path.join(dir, 'yt-dlp');
  const over = setup.pieces.length;
  writeFileSync(
    ytdlp,
    `#!/bin/sh
name='${setup.name ?? NAME}'
ran=$(wc -l < '${count}')
for arg in "$@"; do
  if [ "$arg" = -J ]; then
    live=true
    if [ "$ran" -ge ${over} ]; then
      :
      ${setup.after === 'gone' ? "echo 'ERROR: [test] a: This live event has ended.' >&2; exit 1" : ''}
      ${setup.after === 'ends' ? 'live=false' : ''}
    fi
    echo '{"id":"a","title":"Film","extractor_key":"Test","is_live":'$live',"formats":[]}'
    exit 0
  fi
  if [ "$last" = -P ]; then
    case "$arg" in
      temp:*) temp="\${arg#temp:}" ;;
      *) home="$arg" ;;
    esac
  fi
  last="$arg"
done
if [ "$ran" -ge ${over} ]; then
  echo 'ERROR: ffmpeg exited with code 8' >&2
  exit 1
fi
echo >> '${count}'
ran=$((ran + 1))
file="$home/$name"
done_() {
  mv -f "$temp/$name.part" "$file"
  echo "${MARK.file}\\"$file\\""
  exit 0
}
echo '${MARK.formats}"1"'
echo "${MARK.name}\\"$file\\""
cat '${dir}/piece-'$ran > "$temp/$name.part"
case ' ${(setup.finishes ?? []).join(' ')} ' in
  *" $ran "*) trap done_ INT ;;
esac
echo '${MARK.progress}{"fmt":"1","p":{"status":"downloading","downloaded_bytes":1}}'
${setup.lastEnds ? `if [ "$ran" = ${over} ]; then done_; fi` : ''}
for i in $(seq 200); do
  if [ -e '${dir}/fail' ]; then exit 1; fi
  sleep 0.05
done
exit 1
`,
  );
  chmodSync(ytdlp, 0o755);
  const manager = (changes: Partial<Setup> = {}) => {
    const { move, noFfmpeg: without } = { ...setup, ...changes };
    return new DownloadManager({
      getBinaries: () =>
        ({
          ytdlp,
          ffmpegDir: without || !ffmpeg ? null : path.dirname(ffmpeg),
          ffmpeg: null,
          pathDirs: [],
        }) as never,
      getSettings: () =>
        ({
          downloadDir: out,
          maxConcurrent: setup.maxConcurrent ?? 4,
          perSiteLimit: 4,
        }) as Settings,
      workDir,
      ...(move && { move }),
    });
  };
  /** How many runs have begun to record. */
  const ran = () => readFileSync(count, 'utf8').length;
  /** Ends the run under way as yt-dlp's own failure would. */
  const failNow = () => writeFileSync(path.join(dir, 'fail'), '');
  return { out, workDir, manager, ran, failNow };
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
const settled = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms));

type Place = ReturnType<typeof placeFor>;

/** Resolves once run `n` has its piece. */
const recorded = async (
  { ran }: Place,
  manager: DownloadManager,
  id: string,
  n: number,
) => {
  const by = Date.now() + 20_000;
  while (ran() < n) {
    assert.ok(Date.now() < by, `run ${n} never began`);
    await settled(10);
  }
  await jobWhen(manager, id, (job) => job.status === 'downloading');
  await settled(150);
};

const pause = async (manager: DownloadManager, id: string) => {
  manager.pause(id);
  await jobWhen(manager, id, (job) => job.status === 'paused');
  await settled();
};

/** Starts a recording, and pauses and resumes it until run `runs` has its
 *  piece. Its first is run `first` of the place. */
const record = async (
  place: Place,
  manager: DownloadManager,
  runs: number,
  first = 1,
) => {
  const [{ id }] = manager.enqueue([
    { url: 'https://example.com/live', quality: 'best', subtitles: false },
  ]);
  await recorded(place, manager, id, first);
  for (let n = 2; n <= runs; n += 1) {
    await pause(manager, id);
    manager.resume(id);
    await recorded(place, manager, id, n);
  }
  return id;
};

/** The next time a job that has failed says it has failed again. */
const jobAgain = (manager: DownloadManager, id: string) =>
  new Promise<Job>((resolve, reject) => {
    const late = setTimeout(() => reject(new Error('never said')), 20_000);
    const listener = (job: Job) => {
      if (job.id !== id || job.status !== 'failed') return;
      clearTimeout(late);
      manager.off('job-updated', listener);
      resolve(job);
    };
    manager.on('job-updated', listener);
  });

/** Resolves as a job leaves the list, with what `look` says right then. */
const removed = <T>(manager: DownloadManager, id: string, look: () => T) =>
  new Promise<T>((resolve, reject) => {
    const late = setTimeout(() => reject(new Error('never went')), 20_000);
    manager.on('job-removed', (gone) => {
      if (gone !== id) return;
      clearTimeout(late);
      resolve(look());
    });
  });

const stop = (manager: DownloadManager, id: string) => {
  manager.cancel(id);
  return jobWhen(manager, id, ended);
};

const same = (file: string, other: string) =>
  assert.ok(readFileSync(file).equals(readFileSync(other)), `${file} is whole`);

describe('a recording paused and resumed', { skip: noFfmpeg ?? false }, () => {
  let one = '';
  let two = '';
  let three = '';
  let wide = '';
  before(() => {
    one = piece(2, { from: 1000 });
    two = piece(1, { from: 1300 });
    three = piece(3, { from: 40 });
    wide = piece(1, { size: [320, 240] });
  });

  /** One file in the save folder, with all of every piece. */
  const joined = (place: Place, job: Job, pieces: string[]) => {
    assert.equal(job.status, 'completed', job.error?.raw ?? '');
    assert.equal(job.outputPath, path.join(place.out, NAME));
    assert.deepEqual(readdirSync(place.out), [NAME]);
    assert.equal(job.note, undefined);
    const seconds = pieces.reduce((sum, file) => sum + probe(file).seconds, 0);
    assert.ok(Math.abs(probe(job.outputPath!).seconds - seconds) < 0.3);
    assert.equal(
      pictures(job.outputPath!),
      pieces.reduce((sum, file) => sum + pictures(file), 0),
    );
  };

  /** Every piece on its own in the save folder, as it was recorded. */
  const apart = (place: Place, job: Job, pieces: string[]) => {
    assert.equal(job.status, 'completed', job.error?.raw ?? '');
    assert.equal(readdirSync(place.out).length, pieces.length);
    pieces.forEach((file, at) =>
      same(path.join(place.out, at ? numbered(at + 1) : NAME), file),
    );
    assert.equal(
      job.note,
      `Saved as ${pieces.length} files, as its pieces couldn’t be joined into one.`,
    );
  };

  const cleaned = async (place: Place, manager: DownloadManager) => {
    await settled();
    assert.deepEqual(readdirSync(path.join(place.workDir, 'jobs')), []);
    await manager.shutdown();
  };

  for (const [what, finishes] of [
    ['as it was left', []],
    ['the first finished by yt-dlp', [1]],
    ['all finished by yt-dlp', [1, 2]],
  ] as const) {
    test(`is joined, ${what}`, async () => {
      const place = placeFor({ pieces: [one, two], finishes: [...finishes] });
      const manager = place.manager();
      const id = await record(place, manager, 2);
      joined(place, await stop(manager, id), [one, two]);
      const [saved] = manager.savedRecords();
      assert.deepEqual(saved.prints, [lookSaved(path.join(place.out, NAME))]);
      await cleaned(place, manager);
    });
  }

  test('is joined from three pieces', async () => {
    const place = placeFor({ pieces: [one, two, three] });
    const manager = place.manager();
    const id = await record(place, manager, 3);
    joined(place, await stop(manager, id), [one, two, three]);
    await cleaned(place, manager);
  });

  test('is joined when it is stopped while paused again', async () => {
    const place = placeFor({ pieces: [one, two] });
    const manager = place.manager();
    const id = await record(place, manager, 2);
    await pause(manager, id);
    joined(place, await stop(manager, id), [one, two]);
    await cleaned(place, manager);
  });

  test('is joined when the stream ends by itself', async () => {
    const place = placeFor({ pieces: [one, two], lastEnds: true });
    const manager = place.manager();
    const [{ id }] = manager.enqueue([
      { url: 'https://example.com/live', quality: 'best', subtitles: false },
    ]);
    await recorded(place, manager, id, 1);
    await pause(manager, id);
    manager.resume(id);
    joined(place, await jobWhen(manager, id, ended), [one, two]);
    await cleaned(place, manager);
  });

  test('is joined after Offlane was quit in between', async () => {
    const place = placeFor({ pieces: [one, two, three] });
    const first = place.manager();
    const id = await record(place, first, 1);
    await pause(first, id);
    await first.shutdown();

    const second = place.manager();
    second.start();
    second.resume(id);
    await recorded(place, second, id, 2);
    // Quit as it records: it goes on by itself.
    await second.shutdown();

    const third = place.manager();
    third.start();
    await recorded(place, third, id, 3);
    joined(place, await stop(third, id), [one, two, three]);
    await cleaned(place, third);
  });

  test('is joined after a crash, with what 1.71.1 had left', async () => {
    const place = placeFor({ pieces: [three] });
    const id = '00000000-0000-4000-8000-000000000001';
    const dir = path.join(place.workDir, 'jobs', id);
    mkdirSync(path.join(dir, 'done'), { recursive: true });
    writeFileSync(path.join(dir, 'done', NAME), readFileSync(one));
    await settled();
    writeFileSync(path.join(dir, `${NAME}.part`), readFileSync(two));
    writeFileSync(
      path.join(place.workDir, 'jobs.json'),
      JSON.stringify([
        {
          id,
          url: 'https://example.com/live',
          status: 'downloading',
          quality: 'best',
          subtitles: false,
          outputDir: place.out,
          createdAt: 1,
          updatedAt: 1,
          attempts: 1,
          isLive: true,
        },
      ]),
    );
    const manager = place.manager();
    manager.start();
    await recorded(place, manager, id, 1);
    joined(place, await stop(manager, id), [one, two, three]);
    await cleaned(place, manager);
  });

  test('saves every piece where the size changed, never over a file', async () => {
    const place = placeFor({ pieces: [one, wide, two] });
    const manager = place.manager();
    const id = await record(place, manager, 3);
    const job = await stop(manager, id);
    apart(place, job, [one, wide, two]);
    assert.equal(job.outputPath, path.join(place.out, NAME));
    // Each is known as Offlane's, after a restart too.
    const files = [NAME, numbered(2), numbered(3)].map((name) =>
      path.join(place.out, name),
    );
    const known = (one_: DownloadManager) => {
      const [saved] = one_.savedRecords();
      assert.deepEqual(saved.files, files);
      assert.deepEqual(saved.prints, files.map(lookSaved));
    };
    known(manager);
    await cleaned(place, manager);
    const later = place.manager();
    known(later);
    assert.ok(!('placed' in later.list()[0]));
    assert.equal(later.list()[0].note, job.note);
    await later.shutdown();
    // The person hears of it as the recording ends.
    assert.ok(downloadNote(job)?.body.includes('3 files'));
  });

  test('saves every piece without FFmpeg', async () => {
    const place = placeFor({ pieces: [one, two], noFfmpeg: true });
    const manager = place.manager();
    const id = await record(place, manager, 2);
    apart(place, await stop(manager, id), [one, two]);
    await cleaned(place, manager);
  });

  test('saves a broken piece too', async () => {
    const broken = path.join(folder(), 'broken');
    writeFileSync(broken, Buffer.alloc(5000, 7));
    const place = placeFor({ pieces: [one, broken, two] });
    const manager = place.manager();
    const id = await record(place, manager, 3);
    apart(place, await stop(manager, id), [one, broken, two]);
    await cleaned(place, manager);
  });

  test('leaves out only a piece with nothing in it', async () => {
    const empty = path.join(folder(), 'empty');
    writeFileSync(empty, readFileSync(one).subarray(0, 3 * 188));
    const place = placeFor({ pieces: [one, empty, two] });
    const manager = place.manager();
    const id = await record(place, manager, 3);
    joined(place, await stop(manager, id), [one, two]);
    await cleaned(place, manager);
  });

  for (const then of ['ends', 'gone'] as const) {
    for (const restarted of [true, false]) {
      test(`is saved when its stream ${then === 'ends' ? 'is over' : 'is gone'} as it is resumed${restarted ? ' after a restart' : ''}`, async () => {
        const place = placeFor({ pieces: [one, two], after: then });
        let manager = place.manager();
        const id = await record(place, manager, 2);
        await pause(manager, id);
        if (restarted) {
          await manager.shutdown();
          manager = place.manager();
          manager.start();
        }
        manager.resume(id);
        joined(place, await jobWhen(manager, id, ended), [one, two]);
        await cleaned(place, manager);
      });
    }
  }

  test('keeps every piece when it can’t be saved, and saves it when tried again', async () => {
    let full = true;
    const failing: MoveNew = (from, to) =>
      full
        ? Promise.reject(Object.assign(new Error('full'), { code: 'ENOSPC' }))
        : moveNew(from, to);
    const place = placeFor({ pieces: [one, two], move: failing });
    const manager = place.manager();
    const id = await record(place, manager, 2);
    const job = await stop(manager, id);
    assert.equal(job.status, 'failed');
    assert.equal(job.error?.category, 'disk_full');
    assert.match(job.error!.message, /What was recorded is kept/);
    const dir = path.join(place.workDir, 'jobs', id);
    same(path.join(dir, `${NAME}.part`), one);
    same(path.join(dir, 'run-2', `${NAME}.part`), two);
    assert.deepEqual(readdirSync(place.out), []);
    full = false;
    manager.retry(id);
    joined(place, await jobWhen(manager, id, ended), [one, two]);
    await cleaned(place, manager);
  });

  test('goes on from the piece that couldn’t be saved, after a restart too', async () => {
    let moves = 0;
    const place = placeFor({
      pieces: [one, wide, two],
      move: (from, to) =>
        (moves += 1) > 1
          ? Promise.reject(Object.assign(new Error('full'), { code: 'ENOSPC' }))
          : moveNew(from, to),
    });
    const manager = place.manager();
    const id = await record(place, manager, 3);
    assert.equal((await stop(manager, id)).status, 'failed');
    assert.deepEqual(readdirSync(place.out), [NAME]);
    await manager.shutdown();
    const later = place.manager({ move: moveNew });
    later.start();
    later.retry(id);
    apart(place, await jobWhen(later, id, ended), [one, wide, two]);
    await cleaned(place, later);
  });

  test('isn’t saved twice when Offlane ended right after it was', async () => {
    const place = placeFor({ pieces: [one, two] });
    const manager = place.manager();
    const id = await record(place, manager, 2);
    await pause(manager, id);
    const dir = path.join(place.workDir, 'jobs', id);
    const kept = [`${NAME}.part`, `run-2/${NAME}.part`].map(
      (name) => [name, readFileSync(path.join(dir, name))] as const,
    );
    // The list as it was when the file was there and the pieces still were.
    const list = path.join(place.workDir, 'jobs.json');
    let left = '';
    const listener = () => {
      const now = existsSync(list) ? readFileSync(list, 'utf8') : '';
      if (now.includes('"whole"')) left ||= now;
    };
    manager.on('job-updated', listener);
    await stop(manager, id);
    await manager.shutdown();
    assert.ok(left.includes('"stopped"'));
    writeFileSync(list, left);
    for (const [name, bytes] of kept) {
      mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      writeFileSync(path.join(dir, name), bytes);
    }
    const later = place.manager();
    later.start();
    joined(place, await jobWhen(later, id, ended), [one, two]);
    await cleaned(place, later);
  });

  test('stopped right before a quit is joined at the next start', async () => {
    const place = placeFor({ pieces: [one, two] });
    const manager = place.manager();
    const id = await record(place, manager, 2);
    manager.cancel(id);
    await manager.shutdown();
    assert.equal(manager.get(id)?.status, 'queued');
    assert.deepEqual(readdirSync(place.out), []);
    const later = place.manager();
    later.start();
    joined(place, await jobWhen(later, id, ended), [one, two]);
    await cleaned(place, later);
  });

  test('taken off the list is still saved when unfinished downloads are cleared', async () => {
    const place = placeFor({ pieces: [one, two] });
    const manager = place.manager();
    const id = await record(place, manager, 2);
    manager.remove(id);
    // Again and again, as it stops, joins the pieces and saves them.
    const by = Date.now() + 20_000;
    while (existsSync(path.join(place.workDir, 'jobs', id))) {
      assert.ok(Date.now() < by, 'it never ended');
      await manager.discardUnfinished();
      await settled(5);
    }
    assert.deepEqual(readdirSync(place.out), [NAME]);
    assert.equal(
      pictures(path.join(place.out, NAME)),
      pictures(one) + pictures(two),
    );
    await cleaned(place, manager);
  });

  const ways: [string, (manager: DownloadManager, id: string) => void][] = [
    ['is cancelled', (manager, id) => manager.cancel(id)],
    ['is taken off the list', (manager, id) => manager.remove(id)],
    ['goes as the list is cleared', (manager) => manager.clearFinished()],
  ];
  for (const [what, act] of ways) {
    test(`that couldn’t be saved is saved when it ${what}, or else stays`, async () => {
      let full = true;
      const place = placeFor({
        pieces: [one, two],
        move: (from, to) =>
          full
            ? Promise.reject(
                Object.assign(new Error('full'), { code: 'ENOSPC' }),
              )
            : moveNew(from, to),
      });
      const manager = place.manager();
      const id = await record(place, manager, 2);
      assert.equal((await stop(manager, id)).status, 'failed');
      await settled();

      // Still no room: it is there, and says so.
      const said = jobAgain(manager, id);
      act(manager, id);
      assert.match((await said).error!.message, /What was recorded is kept/);
      assert.equal(manager.get(id)?.status, 'failed');
      const dir = path.join(place.workDir, 'jobs', id);
      same(path.join(dir, `${NAME}.part`), one);
      same(path.join(dir, 'run-2', `${NAME}.part`), two);
      await settled();

      full = false;
      act(manager, id);
      const by = Date.now() + 20_000;
      while (existsSync(dir)) {
        assert.ok(Date.now() < by, 'it was never saved');
        await settled(10);
      }
      assert.deepEqual(readdirSync(place.out), [NAME]);
      assert.equal(
        pictures(path.join(place.out, NAME)),
        pictures(one) + pictures(two),
      );
      await settled();
      // Cancelling leaves it on the list, as finished; the others don't.
      assert.equal(
        manager.get(id)?.status,
        what === 'is cancelled' ? 'completed' : undefined,
      );
      await cleaned(place, manager);
    });
  }

  const states: [
    string,
    (place: Place, manager: DownloadManager, id: string) => Promise<unknown>,
  ][] = [
    ['records', async () => {}],
    ['is paused', (_, manager, id) => pause(manager, id)],
    [
      'waits for its turn',
      async (place, manager, id) => {
        await pause(manager, id);
        await record(place, manager, 1, 3);
        manager.resume(id);
        assert.equal(manager.get(id)?.status, 'queued');
      },
    ],
    [
      'has failed',
      async (place, manager, id) => {
        place.failNow();
        await jobWhen(manager, id, (job) => job.status === 'failed');
        await settled();
      },
    ],
  ];
  for (const [state, reach] of states) {
    test(`taken off the list while it ${state} goes once it is saved`, async () => {
      const place = placeFor({ pieces: [one, two, three], maxConcurrent: 1 });
      const manager = place.manager();
      const id = await record(place, manager, 2);
      await reach(place, manager, id);
      const gone = removed(manager, id, () => readdirSync(place.out));
      manager.remove(id);
      // Pressed again, it is still saved once.
      manager.remove(id);
      assert.ok(manager.get(id), 'it stays until it is saved');
      assert.deepEqual(await gone, [NAME]);
      assert.equal(manager.get(id), undefined);
      const saved = path.join(place.out, NAME);
      assert.equal(pictures(saved), pictures(one) + pictures(two));
      await settled();
      assert.ok(!existsSync(path.join(place.workDir, 'jobs', id)));
      await manager.shutdown();
      const later = place.manager();
      assert.equal(later.get(id), undefined);
      await later.shutdown();
    });
  }

  test('taken off the list with nothing recorded just goes', async () => {
    const empty = path.join(folder(), 'empty');
    writeFileSync(empty, '');
    const place = placeFor({ pieces: [empty] });
    const manager = place.manager();
    const id = await record(place, manager, 1);
    await pause(manager, id);
    const gone = removed(manager, id, () => readdirSync(place.out));
    manager.remove(id);
    assert.deepEqual(await gone, []);
    await cleaned(place, manager);
  });

  test('has no hidden name, joined or in pieces', async () => {
    const pieces = [
      { of: [one, two], names: ['m3u8 live [a].mp4'] },
      {
        of: [one, wide],
        names: ['m3u8 live [a] (2).mp4', 'm3u8 live [a].mp4'],
      },
    ];
    for (const { of, names } of pieces) {
      const place = placeFor({ pieces: of, name: '.m3u8 live [a].mp4' });
      const manager = place.manager();
      const id = await record(place, manager, 2);
      const job = await stop(manager, id);
      assert.equal(job.status, 'completed');
      assert.deepEqual(readdirSync(place.out).sort(), names);
      await cleaned(place, manager);
    }
  });

  test('taken off the list with some pieces saved goes on from those', async () => {
    let moves = 0;
    const place = placeFor({
      pieces: [one, wide, two],
      move: (from, to) =>
        (moves += 1) === 2 || moves === 3
          ? Promise.reject(Object.assign(new Error('full'), { code: 'ENOSPC' }))
          : moveNew(from, to),
    });
    const manager = place.manager();
    const id = await record(place, manager, 3);
    assert.equal((await stop(manager, id)).status, 'failed');
    await settled();
    const said = jobAgain(manager, id);
    manager.remove(id);
    assert.equal((await said).status, 'failed');
    await settled();
    manager.retry(id);
    apart(place, await jobWhen(manager, id, ended), [one, wide, two]);
    await cleaned(place, manager);
  });

  test('keeps the subtitles it came with beside it', async () => {
    const place = placeFor({ pieces: [one, two] });
    const manager = place.manager();
    const id = await record(place, manager, 2);
    const dir = path.join(place.workDir, 'jobs', id);
    writeFileSync(path.join(dir, 'run-2', 'done', 'Film [a].en.vtt'), 'words');
    writeFileSync(path.join(place.out, NAME), 'theirs');
    const job = await stop(manager, id);
    assert.equal(job.outputPath, path.join(place.out, numbered(2)));
    assert.deepEqual(readdirSync(place.out).sort(), [
      'Film [a] (2).en.vtt',
      numbered(2),
      NAME,
    ]);
    assert.equal(
      readFileSync(path.join(place.out, 'Film [a] (2).en.vtt'), 'utf8'),
      'words',
    );
    await cleaned(place, manager);
  });

  for (const paused of [false, true]) {
    test(`taken off the list right before a quit${paused ? ', while paused,' : ''} is saved at the next start, and goes`, async () => {
      const place = placeFor({ pieces: [one, two] });
      const manager = place.manager();
      const id = await record(place, manager, 2);
      if (paused) await pause(manager, id);
      manager.remove(id);
      await manager.shutdown();
      assert.deepEqual(readdirSync(place.out), []);
      const later = place.manager();
      assert.ok(!('leaving' in later.list()[0]));
      const gone = removed(later, id, () => readdirSync(place.out));
      later.start();
      assert.deepEqual(await gone, [NAME]);
      assert.equal(
        pictures(path.join(place.out, NAME)),
        pictures(one) + pictures(two),
      );
      await cleaned(place, later);
    });
  }

  test('loses no picture when a piece ends in the middle of a packet', async () => {
    const place = placeFor({ pieces: [one, two] });
    const manager = place.manager();
    const id = await record(place, manager, 2);
    appendFileSync(
      path.join(place.workDir, 'jobs', id, `${NAME}.part`),
      Buffer.alloc(10),
    );
    const job = await stop(manager, id);
    assert.equal(job.status, 'completed');
    // Joined or not, no picture is lost.
    const all = readdirSync(place.out).reduce(
      (sum, name) => sum + pictures(path.join(place.out, name)),
      0,
    );
    assert.equal(all, pictures(one) + pictures(two));
    await cleaned(place, manager);
  });
});
