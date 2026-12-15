// SPDX-License-Identifier: GPL-3.0-or-later
// The thread the Offlane folder is written from (see ./writer.ts): it is
// handed the folder's path when it starts, and does one piece of work at a
// time as the core asks, answering each. It is built as its own entry,
// folder-writer.cjs, beside the core's (see scripts/build.ts).
//
// Every request is checked before it is acted on, though only the core
// sends them: a path outside `support` is refused by the disk's own checks
// all the same.
import { parentPort, workerData } from 'node:worker_threads';

import { isKind } from '../../shared/folder/kinds';
import { isPart } from '../../shared/folder/saving';
import { answer, CLOSE, folderOps, type WriterRequest } from './writer';

const port = parentPort;
const root: unknown = (workerData as { root?: unknown } | null)?.root;

/** Whether a message is a request this thread knows, with sound fields. */
function isRequest(value: unknown): value is WriterRequest {
  if (typeof value !== 'object' || value === null) return false;
  const request = value as Record<string, unknown>;
  if (!Number.isSafeInteger(request.id)) return false;
  switch (request.op) {
    case 'check':
      return true;
    case 'list':
      return isKind(request.kind);
    case 'tidy':
      return isPart(request.part);
    case 'load':
    case 'remove':
      return typeof request.relative === 'string';
    case 'save':
      return (
        typeof request.relative === 'string' && typeof request.text === 'string'
      );
    default:
      return false;
  }
}

if (port && typeof root === 'string') {
  const ops = folderOps(root);
  // One at a time, in the order sent, as the core waits for each.
  let queue: Promise<void> = Promise.resolve();
  port.on('message', (message: unknown) => {
    // Asked as the thread is ended: the files of writes still under way are
    // closed at once, not after them, as a write a disk holds may never end.
    if ((message as { op?: unknown } | null)?.op === CLOSE.op) {
      ops
        .close()
        .catch(() => {})
        .then(() => port.postMessage({ id: CLOSE.id, ok: true, value: null }));
      return;
    }
    if (!isRequest(message)) {
      const id = (message as { id?: unknown } | null)?.id;
      if (Number.isSafeInteger(id)) {
        port.postMessage({ id, ok: false, fault: 'failed' });
      }
      return;
    }
    queue = queue
      .then(() => answer(ops, message))
      .then((reply) => port.postMessage(reply))
      .catch(() => {
        port.postMessage({ id: message.id, ok: false, fault: 'failed' });
      });
  });
}
