// SPDX-License-Identifier: GPL-3.0-or-later
// The file index's own process: a utility process the core starts once the
// person has asked for the index, which walks their folders, watches them
// and writes the index (./serve.ts), so that none of it ever slows the core.
// Activity Monitor shows it as "Offlane File Index".
//
// It runs at the lowest CPU priority, so a walk yields to the person's work
// as well as to the core. Told to end by a signal (the core stopping, or
// ending it after it stopped answering), it notes where a look is first,
// and ends within a second either way.
//
// Built as its own entry, file-index-worker.cjs, beside the core's (see
// scripts/build.ts). Imports no Electron value: `process.parentPort` is how
// a utility process talks to the core; under plain Node, as in tests, Node's
// own channel to its parent does the same.
import os from 'node:os';

import { type IndexChannel, serveIndex } from './serve';

/** The most it waits, once told to end, for the index to be closed. */
const END_WITHIN_MS = 1_000;

/** The way to the core: Electron's port, or Node's channel, or none. */
function channel(): IndexChannel | null {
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
      send: (message) => void send(message),
      listen: (take) => process.on('message', take),
    };
  }
  return null;
}

try {
  // The lowest priority there is: the walk takes only what is left over.
  os.setPriority(19);
} catch (error) {
  console.warn('[file index] Its priority couldn’t be lowered:', error);
}

const way = channel();
if (!way) {
  console.error('[file index] It was started with no way to the core.');
  process.exit(1);
}

const served = serveIndex(way, { exit: (code) => process.exit(code) });

/** Ends once the index is closed, or after END_WITHIN_MS whatever. */
const end = () => {
  setTimeout(() => process.exit(0), END_WITHIN_MS).unref();
  served
    .shutdown()
    .catch(() => {})
    .finally(() => process.exit(0));
};

process.on('SIGTERM', end);
process.on('SIGINT', end);
// The core went without a word: nothing is left to keep the index for.
process.on('disconnect', end);
