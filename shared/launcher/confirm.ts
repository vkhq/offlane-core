// The second ↵ a destructive action needs, and a heavy run. No Electron,
// Node or React imports, so the unit tests can load it.
import { sizeText } from './held';

/** How long the second ↵ may take, unless the person chose longer. */
export const CONFIRM_MS = 2000;

/** The times the person may choose, in Settings › Launcher. */
export const CONFIRM_TIMES = [2000, 5000] as const;

/** How long it may take now: one setting for the process it is in. */
let confirmMs: number = CONFIRM_MS;

/** How long the second ↵ may take now. */
export const confirmTime = () => confirmMs;

/** Takes the person's choice; anything but one of CONFIRM_TIMES is not. */
export function setConfirmTime(ms: unknown): void {
  if ((CONFIRM_TIMES as readonly unknown[]).includes(ms)) {
    confirmMs = ms as number;
  }
}

/** Asks for everything twice: the same thing again within confirmTime. */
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
      this.asked?.key === key && this.now() - this.asked.at <= confirmTime();
    if (again) this.asked = null;
    return again;
  }

  /** Notes that `key` was asked for, in place of anything before. */
  note(key: string): void {
    this.asked = { key, at: this.now() };
  }
}

/** A run of more files than this asks first. */
export const HEAVY_FILES = 20;

/** And one of more bytes than this, all together: 10 GB. */
export const HEAVY_BYTES = 10_000_000_000;

/** Whether a run is heavy enough to ask first: one stray ↵ should never
 *  start an hour of work. */
export const isHeavy = (count: number, bytes: number) =>
  count > HEAVY_FILES || bytes > HEAVY_BYTES;

/** What is asked: "Compress 34 videos, 18 GB? ↵ again". */
export const heavyQuestion = (what: string, bytes: number) =>
  `${what}, ${sizeText(bytes)}? ↵ again`;
