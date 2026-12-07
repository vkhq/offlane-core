// SPDX-License-Identifier: GPL-3.0-or-later
// The shortcuts macOS has for itself, as they stand now: read from the
// person's own settings when the page that lists hotkeys asks, and kept
// until it asks again. Only read, never changed. No Electron import: how
// the settings are read is passed in, so unit tests can load it.
import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';

import { parsePlist } from '../../../shared/launcher/plist';
import {
  type SystemHotkey,
  systemHotkeys,
} from '../../../shared/launcher/systemHotkeys';

/** The symbolic hotkeys settings as an XML property list; null where the
 *  Mac has none yet, so every shortcut is as a new Mac has it. */
export type ReadSystemShortcuts = () => Promise<string | null>;

export class SystemHotkeys {
  private known: SystemHotkey[] | null = null;
  /** A read under way, so callers share it. */
  private reading: Promise<void> | null = null;

  constructor(private readonly read?: ReadSystemShortcuts) {}

  /** Those turned on, as last read; null where they couldn't be. */
  list(): SystemHotkey[] | null {
    return this.known;
  }

  /** Reads them again. Never fails: what can't be read isn't known. */
  refresh(): Promise<void> {
    const { read } = this;
    if (!read) return Promise.resolve();
    this.reading ??= read()
      .then((xml) => {
        this.known = systemHotkeys(
          xml === null ? { AppleSymbolicHotKeys: {} } : parsePlist(xml),
        );
      })
      .catch(() => {
        this.known = null;
      })
      .finally(() => {
        this.reading = null;
      });
    return this.reading;
  }
}

/** Reads the settings with plutil, which takes them as macOS keeps them
 *  (binary) and writes XML. */
export function systemShortcutsReader(home: string): ReadSystemShortcuts {
  const file = path.join(
    home,
    'Library',
    'Preferences',
    'com.apple.symbolichotkeys.plist',
  );
  return async () => {
    const there = await access(file).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      },
    );
    if (!there) return null;
    return new Promise<string>((resolve, reject) =>
      execFile(
        '/usr/bin/plutil',
        ['-convert', 'xml1', '-o', '-', file],
        { timeout: 2000, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout) => (error ? reject(error) : resolve(String(stdout))),
      ),
    );
  };
}
