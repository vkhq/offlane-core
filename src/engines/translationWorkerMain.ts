// SPDX-License-Identifier: GPL-3.0-or-later
//
// The translation worker: a utility process of its own that runs Mozilla's
// translation engine for main (see translation.ts), one request at a time,
// for as long as main keeps it. What it does with each request is in
// translationWorker.ts.
//
// Built as its own entry, translation-worker.cjs, beside main's (see
// webpack.main.config.ts). Imports no Electron value: `process.parentPort`
// is how a utility process talks to main; under plain Node, Node's own
// channel to its parent does the same.
import {
  TranslationService,
  type WorkerAnswer,
  isTranslateRequest,
} from './translationWorker';

type Channel = {
  send: (message: WorkerAnswer) => void;
  listen: (take: (raw: unknown) => void) => void;
};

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
const service = new TranslationService();
// One at a time, in the order sent: the engine does one thing at once.
let queue: Promise<unknown> = Promise.resolve();

way?.listen((raw) => {
  if (!isTranslateRequest(raw)) return;
  queue = queue
    .then(() => service.handle(raw))
    .then((answer) => way.send(answer))
    .catch(() => {
      // handle() never throws; a send to a main that has gone can.
    });
});
