import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, test } from 'node:test';

import { stoppable } from '../../main/utilityWorker';

/** A process as Electron's is: stopping it before it starts does nothing. */
class FakeProcess extends EventEmitter {
  pid?: number;
  sent: unknown[] = [];
  postMessage(message: unknown) {
    this.sent.push(message);
  }
  kill() {
    if (this.pid === undefined) return false;
    this.pid = undefined;
    this.emit('exit', 0);
    return true;
  }
  start() {
    this.pid = 7;
    this.emit('spawn');
  }
}

describe('a worker that can be stopped at any moment', () => {
  test('stopped before it starts, it ends as soon as it has', () => {
    const child = new FakeProcess();
    const worker = stoppable(child);
    let ended = 0;
    worker.on('exit', () => void (ended += 1));
    worker.kill();
    assert.equal(ended, 0);
    child.start();
    assert.equal(ended, 1);
    assert.equal(child.pid, undefined);
  });

  test('stopped once running, it ends at once', () => {
    const child = new FakeProcess();
    const worker = stoppable(child);
    child.start();
    assert.equal(child.pid, 7);
    assert.equal(worker.kill(), true);
    assert.equal(child.pid, undefined);
  });

  test('left alone, it goes on running and takes messages', () => {
    const child = new FakeProcess();
    const worker = stoppable(child);
    worker.postMessage({ hello: true });
    child.start();
    assert.equal(child.pid, 7);
    assert.deepEqual(child.sent, [{ hello: true }]);
  });
});
