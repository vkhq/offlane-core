// The row whose first press of something asked twice is waiting, for as long
// as the second press counts: after that it says nothing more, as the next
// press asks again.
import { confirmTime } from '../../../shared/launcher/confirm';

/** Runs `fn` once after `ms`, until what it answers is called. */
export type After = (fn: () => void, ms: number) => () => void;

const after: After = (fn, ms) => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

export class Asked {
  private now: { id: string; question: string } | null = null;
  private cancel: () => void = () => undefined;

  constructor(private readonly later: After = after) {}

  /** Notes what a row asked. `lapsed` is called once the second press would
   *  no longer count, unless it is forgotten or another asks first. */
  note(id: string, question: string, lapsed: () => void): void {
    this.forget();
    this.now = { id, question };
    this.cancel = this.later(() => {
      this.now = null;
      lapsed();
    }, confirmTime());
  }

  /** What a row is asking now. */
  of(id: string): string | undefined {
    return this.now?.id === id ? this.now.question : undefined;
  }

  /** Forgets what was asked, or only what `id` asked. */
  forget(id?: string): void {
    if (id !== undefined && this.now?.id !== id) return;
    this.cancel();
    this.now = null;
  }
}
