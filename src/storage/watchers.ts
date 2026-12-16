// SPDX-License-Identifier: GPL-3.0-or-later
// Those told when a kept file changes, such as the part that saves it to
// the Offlane folder. One that throws is its own problem: the change is kept
// all the same, and the others are still told. No Electron import.

export class Watchers {
  readonly #listeners = new Set<() => void>();

  /** Calls `listener` at each change; gives what stops it. */
  add(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Tells each listener of a change. */
  tell(): void {
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch {
        // As above.
      }
    }
  }
}
