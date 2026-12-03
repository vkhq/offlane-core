// The image worker: a utility process of its own, so a picture that crashes
// libvips, or takes all its memory, takes only this process with it, never
// the app. Main starts it on first use (see pool.ts) and sends one job at a
// time; everything it does is in work.ts. It checks every message, and
// answers only for the job it was given.
//
// Built as its own entry, image-worker.cjs, beside main's (see
// webpack.main.config.ts). Imports no Electron value: `process.parentPort`
// is how a utility process talks to main.
import sharp from 'sharp';

import { checkToWorker, type FromWorker } from './messages';
import { sipsImage } from './os-image';
import { plainError, processImage } from './work';

// Nothing is kept between pictures (each is read once), and two threads a
// picture leave the rest of the Mac free while a batch runs.
sharp.cache(false);
sharp.concurrency(2);

const port = process.parentPort;
const os = sipsImage();
/** The job under way, so stopping this process stops what it started. */
let current: AbortController | null = null;

// Main stops a worker to cancel its job. sips runs in a process group of
// its own, which would outlive this one, so it is stopped first.
process.on('SIGTERM', () => {
  current?.abort();
  process.exit(0);
});

const send = (message: FromWorker) => port.postMessage(message);

port.on('message', (event) => {
  const message = checkToWorker(event.data);
  if (!message) {
    // A job it won't run is answered at once, if it can be told which.
    const id = (event.data as { id?: unknown } | null)?.id;
    if (typeof id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(id)) {
      send({ type: 'failed', id, message: 'Offlane can’t work on this file.' });
    }
    return;
  }
  // Main sends one job at a time.
  if (current) return;
  const controller = new AbortController();
  current = controller;
  const { id, job } = message;
  processImage(job, {
    os,
    signal: controller.signal,
    progress: (percent) =>
      send({
        type: 'progress',
        id,
        percent: Math.min(100, Math.max(0, percent)),
      }),
  })
    .then((result) => send({ type: 'done', id, result }))
    .catch((error: unknown) =>
      send({ type: 'failed', id, message: plainError(error) }),
    )
    .finally(() => {
      current = null;
    });
});
