// SPDX-License-Identifier: GPL-3.0-or-later
// Diagnostics and feedback as methods. A diagnostics file holds the core's
// and the app's logs, so both need `core.control`, which only Offlane's own
// app may hold: no AI app can have one made or an email opened. Neither
// answers a path: the file's name is enough for a page to say what Finder
// is showing. What a caller sends is untrusted and checked here first.
//
// No Electron import.
import {
  type Feedback,
  feedbackParams,
} from '../../shared/diagnostics/feedback';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { Diagnostics } from '../diagnostics';
import { none } from './toolkits';

export type DiagnosticsMethodsDeps = {
  diagnostics: Pick<Diagnostics, 'send' | 'feedback'>;
};

export function diagnosticsMethods(
  deps: DiagnosticsMethodsDeps,
): Method<unknown, unknown>[] {
  const { diagnostics } = deps;
  /** One file at a time: a second press while the first is being made
   *  gets the same file, not another. */
  let making: Promise<{ name: string }> | null = null;
  return [
    // Send Diagnostics: makes the file and shows it in Finder.
    defineMethod<void, { name: string }>({
      name: 'diagnostics.send',
      scope: 'core.control',
      params: none,
      run: () => {
        making ??= diagnostics.send().finally(() => {
          making = null;
        });
        return making;
      },
    }),
    // Send Feedback: opens the email, written; with `diagnostics`, makes
    // the file to attach first. `name` is that file's, or null.
    defineMethod<Feedback, { name: string | null }>({
      name: 'feedback.send',
      scope: 'core.control',
      params: feedbackParams,
      run: (_ctx, feedback) => diagnostics.feedback(feedback),
    }),
  ] as Method<unknown, unknown>[];
}

/** Adds the diagnostics and feedback methods to the table. */
export function addDiagnosticsMethods(
  registry: Registry,
  deps: DiagnosticsMethodsDeps,
): void {
  for (const method of diagnosticsMethods(deps)) registry.add(method);
}
