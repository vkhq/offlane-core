// SPDX-License-Identifier: GPL-3.0-or-later
// A process running one part of the core until a test kills it outright,
// saying how far it got on each line of its output (see harness.ts). Each
// scenario is the part of the core that writes what a test then reads back:
// a core running tools, the download list, a toolkit install, History, the
// grants, or a core taking its socket alongside others.
//
//   node --import tsx tests/crash/child.ts <scenario> '<json args>'

import path from 'node:path';

import { setDemo } from '../../src/engine/demo';
import { DownloadManager } from '../../src/downloads/manager';
import { GrantStore } from '../../src/grants/store';
import { serveCore } from '../../src/serve';
import { defaultSettings } from '../../src/storage/settings';
import { SessionStore } from '../../src/storage/sessions';
import type { ReleaseOverlay } from '../../src/toolkits/catalog';
import { Toolkits } from '../../src/toolkits/service';
import { ToolkitStore } from '../../src/toolkits/store';
import {
  composeAt,
  type Place,
  runTool,
  say,
  statusOf,
  until,
} from './harness';

const [scenario = '', raw = '{}'] = process.argv.slice(2);
const args = JSON.parse(raw) as Record<string, unknown>;

/** A core running `toolId` on the file, after one quick run is done. */
async function running(toolId: string) {
  const place = args.place as Place;
  const { core, work } = composeAt(place);
  core.start();
  const quick = runTool(core, place, 'quick');
  await until(() => statusOf(core, quick.id) === 'done');
  say('done', { id: quick.id, outputs: core.local.tools.outputsOf(quick.id) });
  let id = '';
  work.onHalf = (file) => say('half', { file, id });
  id = runTool(core, place, toolId).id;
}

/** A download of a demo link, saying when it has started downloading. */
function download() {
  setDemo(true);
  const workDir = String(args.workDir);
  const manager = new DownloadManager({
    getBinaries: () => ({
      ytdlp: path.join(workDir, 'no-yt-dlp'),
      ffmpegDir: null,
      ffmpeg: null,
      pathDirs: [],
    }),
    getSettings: () => defaultSettings(String(args.saveDir)),
    workDir,
  });
  manager.on('job-updated', (job) => {
    if (job.status === 'downloading') say('downloading', { id: job.id });
  });
  manager.start();
  const [job] = manager.enqueue([
    { url: 'https://demo.test/video', quality: 'best', subtitles: false },
  ]);
  say('queued', { id: job.id });
}

/** A toolkit installing from the test's server, which holds the download
 *  half sent. */
function toolkit() {
  const toolkits = new Toolkits({
    store: new ToolkitStore(String(args.root)),
    target: 'test-target',
    overlays: [args.overlay as ReleaseOverlay],
  });
  say('installing');
  toolkits.install('media', 'gpl').then(
    () => say('installed'),
    (error: unknown) => say('failed', { message: String(error) }),
  );
}

/** History saved again and again, each save said once it returned. */
function history() {
  const store = new SessionStore(String(args.file));
  const state = JSON.stringify({ words: 'x'.repeat(20_000) });
  let n = 0;
  const next = () => {
    n += 1;
    store.save({
      id: `session-${n}`,
      toolId: 'transcribe',
      title: `Talk ${n}`,
      summary: 'A talk',
      meta: {},
      state,
    });
    say('saved', { n });
    setImmediate(next);
  };
  next();
}

/** Connected apps added again and again, each said once it returned. */
function grants() {
  const store = new GrantStore({
    file: String(args.file),
    knownTool: () => true,
    sweepMs: 0,
  });
  let n = 0;
  const next = () => {
    n += 1;
    const made = store.create(
      store.parseDraft({
        name: `App ${n}`,
        tools: ['transcribe'],
        folders: [String(args.folder)],
      }),
    );
    say('created', { n, id: made.grant.id });
    setImmediate(next);
  };
  next();
}

/** A core taking its socket, as each of two apps starting together starts
 *  one: the one that gets it serves until killed; any other is told and
 *  stops as the core's process does when it can't start. */
async function serve() {
  const place = args.place as Place;
  // All put together at the same moment, however long each took to load.
  await new Promise((resolve) =>
    setTimeout(resolve, Number(args.startAt ?? 0) - Date.now()),
  );
  const { core } = composeAt(place);
  const uid = process.getuid?.() ?? 0;
  try {
    const serving = await serveCore({
      core,
      userData: place.userData,
      packaged: false,
      version: '1.0.0',
      keychain: {
        encrypt: () => {
          throw new Error('Not part of this test.');
        },
        decrypt: () => {
          throw new Error('Not part of this test.');
        },
      },
      log: () => {},
      onLost: () => say('lost'),
      tmpdir: String(args.tmpdir),
      verifyPeer: () => ({ uid, pid: 1, code: 'unknown' }),
    });
    core.start();
    say('serving', { file: serving.file });
  } catch (error) {
    await core.shutdown();
    say('refused', { message: (error as Error).message });
    process.exit(0);
  }
}

const scenarios: Record<string, () => unknown> = {
  run: () => running('half'),
  pages: () => running('pages'),
  download,
  toolkit,
  history,
  grants,
  serve,
};

// Lives until killed, as a core does, whatever its work is waiting on.
setInterval(() => {}, 60_000);

const chosen = scenarios[scenario];
if (!chosen) {
  process.stderr.write(`No scenario "${scenario}".\n`);
  process.exit(2);
}
Promise.resolve()
  .then(chosen)
  .catch((error: unknown) => {
    process.stderr.write(`${(error as Error)?.stack ?? String(error)}\n`);
    process.exit(1);
  });
