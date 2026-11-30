// The second ↵ a destructive action needs. No Electron, Node or React
// imports, so the unit tests can load it.

/** How long the second ↵ may take. */
export const CONFIRM_MS = 2000;

/** Asks for everything twice: the same thing again within CONFIRM_MS. */
export class Confirm {
  private asked: { key: string; at: number } | null = null;

  constructor(private readonly now: () => number = Date.now) {}

  /** True when `key` was just asked for: go ahead. Otherwise it is noted,
   *  in place of anything asked before. */
  ask(key: string): boolean {
    const at = this.now();
    const again = this.asked?.key === key && at - this.asked.at <= CONFIRM_MS;
    this.asked = again ? null : { key, at };
    return again;
  }
}
