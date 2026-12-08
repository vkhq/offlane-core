// SPDX-License-Identifier: GPL-3.0-or-later
// A ring of the latest readings: it holds at most so many, and the oldest
// goes as a new one comes once it is full, so what is kept never grows. Pure:
// no Electron, Node or React.

export class Ring<T> {
  readonly #items: (T | undefined)[];
  /** Where the next goes. */
  #next = 0;
  #size = 0;

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error('A ring holds at least one');
    }
    this.#items = Array.from<T | undefined>({ length: capacity });
  }

  get size(): number {
    return this.#size;
  }

  /** Adds one, letting go of the oldest if the ring is full. */
  push(item: T): void {
    this.#items[this.#next] = item;
    this.#next = (this.#next + 1) % this.capacity;
    this.#size = Math.min(this.capacity, this.#size + 1);
  }

  /** The latest, or undefined while there are none. */
  latest(): T | undefined {
    if (this.#size === 0) return undefined;
    return this.#items[(this.#next - 1 + this.capacity) % this.capacity];
  }

  /** Every one held, the oldest first. */
  toArray(): T[] {
    const out: T[] = [];
    const start = (this.#next - this.#size + this.capacity) % this.capacity;
    for (let n = 0; n < this.#size; n++) {
      out.push(this.#items[(start + n) % this.capacity] as T);
    }
    return out;
  }

  /** Lets go of the oldest while `old` says they are; returns how many. */
  dropWhile(old: (item: T) => boolean): number {
    let dropped = 0;
    const start = (this.#next - this.#size + this.capacity) % this.capacity;
    while (this.#size > 0) {
      const at = (start + dropped) % this.capacity;
      if (!old(this.#items[at] as T)) break;
      this.#items[at] = undefined;
      this.#size--;
      dropped++;
    }
    return dropped;
  }

  /** Lets go of every one. */
  clear(): void {
    this.#items.fill(undefined);
    this.#next = 0;
    this.#size = 0;
  }
}
