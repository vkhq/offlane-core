// SPDX-License-Identifier: GPL-3.0-or-later
// What this Mac can do, asked of the helper once at start and again when
// the app is come back to after a while, and kept here: the one owner of
// it. Pages and the launcher are given reasons and lists made from it (see
// shared/helper/reasons.ts), never the answer itself. With no way to ask
// (no helper), or no answer in time, it is "unknown", so a page never says
// "Checking…" for ever. No Electron import: tests drive it with a fake.

import type { Capabilities } from '../../shared/helper/protocol';
import type { MacState, SettingsAction } from '../../shared/helper/reasons';

/** How long the helper has to answer before the Mac counts as unknown. */
export const ASK_TIMEOUT_MS = 30_000;

/** How old an answer may be before coming back to the app asks again. */
export const STALE_AFTER_MS = 60 * 60 * 1000;

/** How soon after an answer a page's Try Again may ask once more: a page
 *  can't keep the helper starting over and over. */
export const RECHECK_GAP_MS = 2_000;

/** The longest list of languages kept from an answer. */
const MAX_LANGUAGES = 500;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A list of language codes, or null if it isn't one. */
function codes(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > MAX_LANGUAGES) return null;
  const list = value.filter(
    (code): code is string =>
      typeof code === 'string' && /^[A-Za-z0-9-]{1,35}$/.test(code),
  );
  return list.length === value.length ? [...new Set(list)] : null;
}

const AVAILABILITY = new Set([
  'available',
  'not-enabled',
  'not-eligible',
  'not-ready',
  'unsupported-os',
]);

/**
 * The helper's answer to `capabilities` as main keeps it, or null if it
 * isn't one: whatever comes from another process is checked here, so a
 * page is never shown a list or words made from something else.
 */
export function checkCapabilities(value: unknown): Capabilities | null {
  if (!isRecord(value)) return null;
  const { macos, text, subject, speech, translation, model } = value;
  if (typeof macos !== 'string' || !/^\d{1,4}(\.\d{1,4}){0,3}$/.test(macos)) {
    return null;
  }
  if (
    !isRecord(text) ||
    !isRecord(subject) ||
    !isRecord(speech) ||
    !isRecord(translation) ||
    !isRecord(model)
  ) {
    return null;
  }
  const flags = [text, subject, speech, translation].map(
    (area) => area.available,
  );
  if (flags.some((flag) => typeof flag !== 'boolean')) return null;
  const textLanguages = codes(text.languages);
  const speechLanguages = codes(speech.languages);
  const installed = codes(speech.installed);
  const translationLanguages = codes(translation.languages);
  if (!textLanguages || !speechLanguages || !installed) return null;
  if (!translationLanguages) return null;
  if (
    typeof model.availability !== 'string' ||
    !AVAILABILITY.has(model.availability)
  ) {
    return null;
  }
  const { contextSize } = model;
  if (
    contextSize !== null &&
    !(Number.isInteger(contextSize) && (contextSize as number) > 0)
  ) {
    return null;
  }
  return {
    macos,
    text: { available: text.available as boolean, languages: textLanguages },
    subject: { available: subject.available as boolean },
    speech: {
      available: speech.available as boolean,
      languages: speechLanguages,
      // Only those it can do count as downloaded.
      installed: installed.filter((code) => speechLanguages.includes(code)),
    },
    translation: {
      available: translation.available as boolean,
      languages: translationLanguages,
    },
    model: {
      availability: model.availability as Capabilities['model']['availability'],
      contextSize: contextSize as number | null,
    },
  };
}

export class MacCapabilities {
  private state: MacState = { status: 'checking' };
  /** When the last answer, or the lack of one, came. */
  private settledAt = 0;
  /** Counts asks, so an answer to one overtaken by another is dropped. */
  private asked = 0;
  /** An ask is waiting for its answer. */
  private asking = false;

  constructor(
    private readonly deps: {
      /** Asks the helper; null where there is no helper to ask. */
      ask: ((signal: AbortSignal) => Promise<unknown>) | null;
      /** Told each time the state changes. */
      onChange?: (state: MacState) => void;
      timeoutMs?: number;
      now?: () => number;
    },
  ) {}

  /** What is known of this Mac now. */
  current(): MacState {
    return this.state;
  }

  /** Asks the Mac again, unless it is being asked already. */
  refresh(): void {
    if (this.asking) return;
    this.ask().catch((error: unknown) =>
      console.error('[helper] asking what this Mac can do failed:', error),
    );
  }

  /** Asks again for a page's Try Again: as `refresh`, but not again
   *  within moments of the last answer. */
  recheck(): void {
    const now = this.deps.now?.() ?? Date.now();
    if (this.asked > 0 && now - this.settledAt < RECHECK_GAP_MS) return;
    this.refresh();
  }

  /** Asks again if the last answer is old: for when the app is come back
   *  to, as a Mac's settings may have changed meanwhile. */
  refreshIfStale(): void {
    const now = this.deps.now?.() ?? Date.now();
    if (this.asked === 0 || now - this.settledAt >= STALE_AFTER_MS) {
      this.refresh();
    }
  }

  private set(state: MacState) {
    this.state = state;
    // Telling a window that has closed may throw: what is known stands.
    try {
      this.deps.onChange?.(state);
    } catch (error) {
      console.error(
        '[helper] telling the page what this Mac can do failed:',
        error,
      );
    }
  }

  private async ask(): Promise<void> {
    const id = ++this.asked;
    const { ask } = this.deps;
    if (!ask) {
      this.settle(id, { status: 'unknown' });
      return;
    }
    // Checking again keeps what was known on show until the answer, so a
    // page doesn't flicker to "Checking…" each time the app is come back
    // to; only the first ask, or one after nothing was learnt, shows it.
    if (this.state.status !== 'known') this.set({ status: 'checking' });
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.deps.timeoutMs ?? ASK_TIMEOUT_MS,
    );
    let answer: unknown;
    this.asking = true;
    try {
      answer = await Promise.race([
        ask(controller.signal),
        new Promise((_, reject) => {
          controller.signal.addEventListener('abort', () =>
            reject(new Error('No answer in time.')),
          );
        }),
      ]);
    } catch {
      answer = null;
    } finally {
      this.asking = false;
      clearTimeout(timer);
      controller.abort();
    }
    const capabilities = checkCapabilities(answer);
    this.settle(
      id,
      capabilities ? { status: 'known', capabilities } : { status: 'unknown' },
    );
  }

  private settle(id: number, state: MacState) {
    if (id !== this.asked) return;
    this.settledAt = this.deps.now?.() ?? Date.now();
    this.set(state);
  }
}

/** The panes of System Settings a reason's button opens, by action: fixed
 *  here, so a page can only name one, never give a URL. */
export const SETTINGS_URLS = {
  'software-update':
    'x-apple.systempreferences:com.apple.Software-Update-Settings.extension',
  'intelligence-settings':
    'x-apple.systempreferences:com.apple.Siri-Settings.extension',
  'translation-settings':
    'x-apple.systempreferences:com.apple.Localization-Settings.extension',
} as const satisfies Record<SettingsAction, string>;
