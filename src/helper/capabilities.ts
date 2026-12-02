// What this Mac can do with its own frameworks, asked of the helper once
// and kept: at start, and again when the app is brought back after a while,
// as a language may have been added or Apple Intelligence turned on in the
// meantime. Asking twice at once asks once.
//
// A Mac with no helper, or one too old for any of it, is known to do
// nothing: that is an answer, not a failure. A helper that fails leaves the
// last answer in place, or, with none, says so, so that nothing waits on it
// for ever.
//
// No Electron import: how the helper is asked is passed in.
import type { Capabilities } from '../../shared/helper/protocol';
import { HelperError, type HelperRun, runHelper } from './run';

/** Where the answer stands. */
export type CapabilitiesState =
  | { status: 'unknown' }
  | { status: 'checking' }
  | { status: 'known'; value: Capabilities; askedAt: number }
  | { status: 'failed' };

/** Half an hour: how old an answer may be before bringing the app back
 *  asks again. */
export const STALE_AFTER_MS = 30 * 60_000;

/** What a Mac the helper can't run on can do: nothing. */
export function nothingAvailable(macos = ''): Capabilities {
  return {
    macos,
    text: { available: false, languages: [] },
    subject: { available: false },
    speech: { available: false, languages: [], installed: [] },
    translation: { available: false, languages: [] },
    model: { availability: 'unsupported-os', contextSize: null },
  };
}

export type CapabilitiesDeps = {
  run?: HelperRun;
  now?: () => number;
  staleAfterMs?: number;
};

export class HelperCapabilities {
  private state: CapabilitiesState = { status: 'unknown' };
  /** The answer being waited for, shared by everyone who asks meanwhile. */
  private asking: Promise<Capabilities | null> | null = null;
  private listeners = new Set<(state: CapabilitiesState) => void>();

  constructor(private deps: CapabilitiesDeps = {}) {}

  private now() {
    return (this.deps.now ?? Date.now)();
  }

  /** Where the answer stands now. */
  get current(): CapabilitiesState {
    return this.state;
  }

  /** What this Mac can do, if known. */
  get value(): Capabilities | null {
    return this.state.status === 'known' ? this.state.value : null;
  }

  /** Calls `listener` each time the answer changes; gives back how to
   *  stop. */
  onChange(listener: (state: CapabilitiesState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private set(state: CapabilitiesState) {
    this.state = state;
    for (const listener of this.listeners) {
      try {
        listener(state);
      } catch {
        // A listener's mistake doesn't stop the others hearing.
      }
    }
  }

  /** Asks the helper again, unless it is being asked already. Never
   *  rejects. */
  refresh(): Promise<Capabilities | null> {
    if (this.asking) return this.asking;
    const before = this.state;
    if (before.status !== 'known') this.set({ status: 'checking' });
    const run = this.deps.run ?? runHelper;
    this.asking = run('capabilities', {})
      .then(
        (value) => value,
        (error: unknown) =>
          error instanceof HelperError && error.code === 'unsupported-os'
            ? nothingAvailable()
            : null,
      )
      .then((value) => {
        this.asking = null;
        if (value) {
          this.set({ status: 'known', value, askedAt: this.now() });
        } else if (before.status === 'known') {
          // Kept: what this Mac could do a while ago is a better guess
          // than nothing.
          this.set(before);
        } else {
          this.set({ status: 'failed' });
        }
        return this.value;
      });
    return this.asking;
  }

  /** Asks again only if the answer is missing or old: when the app is
   *  brought back. */
  refreshIfStale(): Promise<Capabilities | null> {
    const { state } = this;
    const stale = this.deps.staleAfterMs ?? STALE_AFTER_MS;
    if (state.status === 'known' && this.now() - state.askedAt < stale) {
      return Promise.resolve(state.value);
    }
    return this.refresh();
  }
}

let shared: HelperCapabilities | null = null;

/** The app's one record of what this Mac can do. */
export function helperCapabilities(): HelperCapabilities {
  shared ??= new HelperCapabilities();
  return shared;
}
