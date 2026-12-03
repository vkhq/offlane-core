// A worker process and a clock that PDF worker tests drive by hand.
import { EventEmitter } from 'node:events';

import type { WorkerHandle } from '../../../src/pdf/pool';

/** A worker that does what the test tells it, and remembers what it got. */
export class FakeWorker extends EventEmitter {
  got: Record<string, unknown>[] = [];
  killed = false;
  postMessage(message: unknown) {
    // A copy, as a message between processes is.
    this.got.push(structuredClone(message) as Record<string, unknown>);
  }
  kill() {
    this.killed = true;
    // Electron's process reports its end a moment later.
    queueMicrotask(() => this.emit('exit', 15));
    return true;
  }
  say(message: unknown) {
    this.emit('message', message);
  }
  crash() {
    this.emit('exit', 139);
  }
  get last() {
    return this.got.at(-1)! as { type: string; id: string } & Record<
      string,
      unknown
    >;
  }
}

/** Starts fake workers, keeping each. */
export function fakeForks() {
  const workers: FakeWorker[] = [];
  return {
    workers,
    fork: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker as unknown as WorkerHandle;
    },
  };
}

/** A clock the test moves by hand. */
export function fakeClock() {
  let now = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  let next = 1;
  return {
    now: () => now,
    setTimer: (run: () => void, ms: number) => {
      const id = next++;
      timers.set(id, { at: now + ms, run });
      return id;
    },
    clearTimer: (id: unknown) => void timers.delete(id as number),
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of timers) {
        if (timer.at <= now) {
          timers.delete(id);
          timer.run();
        }
      }
    },
  };
}

/** Lets promises that are ready settle. */
export const tick = () => new Promise((resolve) => setImmediate(resolve));
