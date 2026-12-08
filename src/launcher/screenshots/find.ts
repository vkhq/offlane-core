// SPDX-License-Identifier: GPL-3.0-or-later
// Finds the screenshots and screen recordings on this Mac. macOS marks each
// one it takes, and Spotlight lists the marked files wherever they are and
// whatever they were renamed to, so that is what is asked; the folder macOS
// saves them in is only read from its setting, to watch it for new ones.
// Programs are run with an argv array and a time limit, never a shell.
import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';

import {
  type FoundCapture,
  captureKind,
  listedCaptures,
} from '../../../shared/launcher/screenshots';
import { stopChild } from '../../signal';

/** Spotlight's search program, and what it is asked: every file marked as
 *  a capture of the screen, with a NUL after each path. */
export const MDFIND = '/usr/bin/mdfind';
export const MDFIND_ARGS = ['-0', 'kMDItemIsScreenCapture == 1'];

const DEFAULTS = '/usr/bin/defaults';

/** How long Spotlight may take, and the most it may answer with. */
const FIND_MS = 30_000;
const MAX_FIND_BYTES = 64 * 1024 * 1024;

/** What a program wrote; null if it failed, took too long or wrote too
 *  much. */
function output(
  program: string,
  args: string[],
  timeoutMs: number,
  maxBytes: number,
): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    const out: Buffer[] = [];
    let length = 0;
    let failed = false;
    const stop = () => {
      failed = true;
      stopChild(child, 'SIGKILL');
    };
    const timer = setTimeout(stop, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      length += chunk.length;
      if (length > maxBytes) return stop();
      out.push(chunk);
    });
    const end = (code: number | null) => {
      clearTimeout(timer);
      resolve(
        !failed && code === 0 ? Buffer.concat(out).toString('utf8') : null,
      );
    };
    child.on('error', () => end(null));
    child.on('close', end);
  });
}

/** Every capture Spotlight lists, as paths; null if it couldn't be asked
 *  (Spotlight is off, or this isn't a Mac). */
export async function findCaptures(): Promise<string[] | null> {
  const listed = await output(MDFIND, MDFIND_ARGS, FIND_MS, MAX_FIND_BYTES);
  return listed === null ? null : listedCaptures(listed);
}

/** Where macOS is set to save screenshots, as its setting says; null where
 *  it says nothing (the Desktop). Reads a preference, never a folder. */
export function readCaptureLocation(): Promise<string | null> {
  return output(
    DEFAULTS,
    ['read', 'com.apple.screencapture', 'location'],
    2000,
    64 * 1024,
  );
}

/** A capture as it is on disk now; null for one that is gone, isn't a
 *  plain file, or isn't a picture or a recording. */
export async function statCapture(file: string): Promise<FoundCapture | null> {
  const kind = captureKind(file);
  if (!kind) return null;
  try {
    const stats = await stat(file);
    if (!stats.isFile()) return null;
    return {
      path: file,
      kind,
      created: Math.round(stats.birthtimeMs),
      modified: Math.round(stats.mtimeMs),
      size: stats.size,
    };
  } catch {
    return null;
  }
}
