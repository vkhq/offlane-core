// SPDX-License-Identifier: GPL-3.0-or-later
// What the core sees for itself and counts, once the person shares usage
// data: that it started, that a tool's run ended, and that a toolkit was
// installed, removed or updated. Each is made here from the few facts it
// may hold, so the places that see them (the tool queue, the toolkits'
// methods, the core's start) hand over only those and nothing of the work:
// no file, no link, no error's words, no option's value, and nothing of
// who an AI app is.
//
// What is made here still goes through the catalogue's check like any
// other event, so a mistake here drops an event, never sends more. No
// Electron import.
import type { PrincipalKind } from '../../shared/core/principal';
import type { ToolkitStatus } from '../../shared/toolkits';
import { durationBucket } from '../../shared/usage/buckets';
import type { UsageParams } from '../../shared/usage/catalogue';
import type { RunEnded } from '../tools/queue';
import type { UsageService } from './index';

/** How a run, an install or a removal ended. */
export type Outcome = 'done' | 'failed' | 'cancelled';

/**
 * Where a run was started from, as far as the queue can tell: an AI app,
 * the launcher, or the main window. An AI app's run says only that it was
 * one; its grant and its name are never looked at here.
 *
 * The launcher's runs are the core's own, whichever launcher is used and
 * however the row was run, a hotkey included. A run the app's page asked
 * for is the window's, whatever opened that page.
 */
export function runSource(run: {
  by: PrincipalKind;
  own: boolean;
}): UsageParams<'tool_run'>['source'] {
  if (run.by === 'grant') return 'mcp';
  if (run.by === 'launcher' || run.own) return 'launcher';
  return 'window';
}

/** A run that ended, as its event's values. */
export function toolRunParams(run: RunEnded): UsageParams<'tool_run'> {
  return {
    tool_id: run.toolId,
    source: runSource(run),
    outcome: run.status,
    duration: durationBucket(run.ms),
  };
}

/** How the core was started: again after a restart, at login, or by the
 *  app (or anything else that found no core running). */
export function coreStart(how: {
  login: boolean;
  restarted: boolean;
}): UsageParams<'core_started'>['start'] {
  if (how.restarted) return 'restart';
  return how.login ? 'login' : 'app';
}

/**
 * What installing a toolkit does, from how it stood before: an update when
 * the build that is installed is asked for again, else an install (a first
 * one, or a switch to another build). Null while it already installs: the
 * ask that started it is the one counted.
 */
export function toolkitInstallAction(
  before: Pick<ToolkitStatus, 'installed' | 'install'> | undefined,
  variant: string | undefined,
): 'install' | 'update' | null {
  const state = before?.install.state;
  if (state !== undefined && state !== 'idle' && state !== 'error') return null;
  const installed = before?.installed;
  return installed &&
    installed.source === 'user' &&
    (variant === undefined || variant === installed.variant)
    ? 'update'
    : 'install';
}

/** Tells of what the core saw. Nothing here throws or is waited for. */
export type UsageEmitter = {
  /** The core has started. */
  coreStarted(start: UsageParams<'core_started'>['start']): void;
  /** A tool's run ended. */
  toolRun(run: RunEnded): void;
  /** A toolkit was installed, removed or updated, or that was tried. */
  toolkit(
    id: string,
    action: UsageParams<'toolkit_action'>['action'],
    outcome: Outcome,
  ): void;
};

export type UsageEmitterDeps = {
  usage: Pick<UsageService, 'record'>;
  /** Whether to say nothing: the core is stopping, and what ends now was
   *  ended by that and not by the person. */
  quiet?: () => boolean;
};

/**
 * The core's own events, each from the core itself with nothing on screen:
 * a run ends when it ends, whatever the person is looking at.
 */
export function createUsageEmitter(deps: UsageEmitterDeps): UsageEmitter {
  const from = { face: 'core', background: true } as const;
  /** Whoever counts never stops the work that was counted. */
  const tell = (send: () => Promise<void>) => {
    try {
      if (deps.quiet?.()) return;
      send().catch(() => {});
    } catch {
      // Not counted, and nothing else.
    }
  };
  return {
    coreStarted: (start) =>
      tell(() => deps.usage.record('core_started', { start }, from)),
    toolRun: (run) =>
      tell(() => deps.usage.record('tool_run', toolRunParams(run), from)),
    toolkit: (id, action, outcome) =>
      tell(() =>
        deps.usage.record('toolkit_action', { id, action, outcome }, from),
      ),
  };
}
