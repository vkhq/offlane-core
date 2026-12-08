// SPDX-License-Identifier: GPL-3.0-or-later
// The tab in front in the browser in front, asked of the browser itself
// through AppleScript. macOS asks the person once for each browser whether
// Offlane may; so it is only asked when something the person ran needs it.
// No Electron import, so unit tests can load it.
import {
  type BrowserTab,
  browserFor,
  readTab,
} from '../../shared/launcher/browserTab';
import type { FrontApp } from '../native/launcher';
import { runAppleScript, runOsascript, type RunScript } from './applescript';

/** How long a browser may take, macOS's question to the person included:
 *  the first time, the script waits on their answer. */
const ASK_TIMEOUT_MS = 60_000;

export const NO_BROWSER = 'No browser is in front';

/** A tab; or, if macOS won't let Offlane ask that browser, its name. */
export type TabAnswer =
  | { kind: 'tab'; tab: BrowserTab }
  | { kind: 'refused'; browser: string };

export interface BrowserTabDeps {
  /** The app in front: the launcher's panel never takes that from it. */
  front: () => FrontApp | null;
  run?: RunScript;
  timeout?: number;
}

export class BrowserTabs {
  constructor(private readonly deps: BrowserTabDeps) {}

  /**
   * The tab in front, if a browser that can be asked is in front. Throws,
   * in plain words, when none is, when it has no page open, or when it
   * didn't answer.
   */
  async read(): Promise<TabAnswer> {
    let front: FrontApp | null = null;
    try {
      front = this.deps.front();
    } catch (error) {
      console.warn('[launcher] The app in front couldn’t be asked:', error);
    }
    const browser = browserFor(front?.bundleId);
    if (!browser) throw new Error(NO_BROWSER);
    const result = await runAppleScript(
      browser.script,
      this.deps.timeout ?? ASK_TIMEOUT_MS,
      this.deps.run ?? runOsascript,
    );
    if (result.kind === 'refused') {
      return { kind: 'refused', browser: browser.name };
    }
    if (result.kind === 'failed') {
      console.error(`[launcher] ${browser.name}: ${result.message}`);
      throw new Error(`${browser.name} didn’t answer`);
    }
    const tab = readTab(result.output);
    if (!tab) throw new Error(`${browser.name} has no page open`);
    return { kind: 'tab', tab };
  }
}

/** What to say when macOS won't let Offlane ask a browser. */
export const tabRefused = (browser: string) =>
  `Allow Offlane to control ${browser}`;
