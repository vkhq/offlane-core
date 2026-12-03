// The PDF worker: a utility process of its own, so a PDF that crashes the
// engine, or takes all its memory, takes only this process with it, never
// the app. Main starts it in one of two roles, named by its first argument:
// `job` runs one job and is ended after it (see pool.ts), and `reader`
// answers asks about open documents for as long as it is kept (see
// reader.ts). It loads the engine as it starts and tells main whether it can
// work; what it does with each message is in serve.ts.
//
// Built as its own entry, pdf-worker.cjs, beside main's (see
// webpack.main.config.ts). Imports no Electron value: `process.parentPort`
// is how a utility process talks to main. Under plain Node, as tests start
// it, the same messages go through Node's own channel to its parent.
import type { WorkerStarted } from '../messages';
import { loadEngine } from './engine';
import { type Send, serveJob, serveReader } from './serve';
import { warmUp } from './warm';

type Channel = { send: Send; listen: (take: (raw: unknown) => void) => void };

/** The way to main: Electron's port, or Node's channel, or none. */
function channel(): Channel | null {
  const port = process.parentPort;
  if (port) {
    return {
      send: (message) => port.postMessage(message),
      listen: (take) => port.on('message', (event) => take(event.data)),
    };
  }
  if (process.send) {
    const send = process.send.bind(process);
    return {
      send: (message) => send(message),
      listen: (take) => process.on('message', take),
    };
  }
  return null;
}

const way = channel();
const role = process.argv.includes('reader') ? 'reader' : 'job';
const started = performance.now();

if (way) {
  // Listening before the engine has loaded, so nothing sent early is lost;
  // the work waits for the engine itself.
  way.listen(role === 'reader' ? serveReader(way.send) : serveJob(way.send));
}

loadEngine()
  .then((engine) => {
    // A reader draws as soon as it is asked; a job's first draw, if any,
    // is a small part of its work.
    if (role === 'reader') warmUp(engine);
    // Once per process, so starting a worker can be seen in the log.
    console.log(
      `PDF engine loaded in ${Math.round(performance.now() - started)} ms.`,
    );
    way?.send({ type: 'ready' } satisfies WorkerStarted);
  })
  .catch((error: unknown) => {
    // Only the kind of failure: a loader's message can carry a path, with
    // the person's name in it.
    const kind =
      (error as { code?: unknown } | null)?.code ??
      (error instanceof Error ? error.name : 'unknown');
    console.error(`The PDF engine didn’t load (${String(kind)}).`);
    way?.send({
      type: 'unavailable',
      message: 'Offlane’s PDF engine couldn’t start.',
    } satisfies WorkerStarted);
  });
