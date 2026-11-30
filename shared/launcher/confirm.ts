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
    if (this.again(key)) return true;
    this.note(key);
    return false;
  }

  /** Whether `key` was just asked for, which then counts no more. */
  again(key: string): boolean {
    const again =
      this.asked?.key === key && this.now() - this.asked.at <= CONFIRM_MS;
    if (again) this.asked = null;
    return again;
  }

  /** Notes that `key` was asked for, in place of anything before. */
  note(key: string): void {
    this.asked = { key, at: this.now() };
  }
}
