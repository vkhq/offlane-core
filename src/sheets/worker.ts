// SPDX-License-Identifier: GPL-3.0-or-later
// The spreadsheet worker: a utility process of its own, started for one
// conversion and ended after it (see run.ts), so a workbook that takes all
// its memory, or never ends, takes only this process with it. Everything it
// does is in work.ts. It checks the job it is given and answers only for
// it.
//
// Built as its own entry, sheet-worker.cjs, beside the core's (see
// scripts/build.ts), so the converter is loaded here and never in the core.
// Imports no Electron value: `process.parentPort` is how a utility process
// talks to the core; under plain Node, as tests start it, Node's own channel
// to its parent does the same.
import { type FromSheetWorker, checkToWorker } from './messages';
import { SheetError, convertSheets } from './work';

type Channel = {
  send: (message: FromSheetWorker) => void;
  listen: (take: (raw: unknown) => void) => void;
};

/** The way to the core: Electron's port, or Node's channel, or none. */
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

/** Said for anything that went wrong that isn't the file's own doing in
 *  words already: never the converter's own message, which may hold a
 *  path. */
const FAILED = 'This spreadsheet couldn’t be converted.';

const way = channel();
/** It runs one job in its life. */
let busy = false;

way?.listen((raw) => {
  const message = checkToWorker(raw);
  if (!message) {
    const id = (raw as { id?: unknown } | null)?.id;
    if (typeof id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(id)) {
      way.send({ type: 'failed', id, message: FAILED });
    }
    return;
  }
  if (busy) return;
  busy = true;
  const { id, job } = message;
  convertSheets(job)
    .then((result) => way.send({ type: 'done', id, result }))
    .catch((error: unknown) =>
      way.send({
        type: 'failed',
        id,
        message: error instanceof SheetError ? error.message : FAILED,
      }),
    )
    .catch(() => {
      // A send to a core that has gone: nothing is left to tell.
    });
});
