// SPDX-License-Identifier: GPL-3.0-or-later
// A switch from before Tweaks, kept in the launcher's settings: the launcher
// stays its owner and runs it, asking macOS for what it needs as it is
// turned on, and refusing with nothing changed where this Mac can't. Its
// tweak only reads it and changes it through the launcher's own settings.
import type { LauncherSettingsService } from '../launcher';

/** The launcher's settings, as a tweak reaches them. */
export type LauncherSwitches = Pick<LauncherSettingsService, 'get' | 'set'>;
