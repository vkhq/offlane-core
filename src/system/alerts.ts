// SPDX-License-Identifier: GPL-3.0-or-later
// System Alerts: a notification when the startup disk is nearly full, the
// battery is low while unplugged, or the processor has been busy for a
// while. Which to say, and when, is decided in shared/system/alerts.ts;
// this keeps what was said between readings and says it. Nothing is kept
// on disk: a core started afresh says again what still holds.
import {
  type AlertId,
  type AlertReading,
  type AlertSettings,
  alertNote,
  checkAlerts,
  NO_ALERTS,
} from '../../shared/system/alerts';
import { bytes } from '../../shared/system/gauges';

export interface SystemAlertsDeps {
  /** Which alerts are on now. */
  on: () => AlertSettings;
  /** Shows a notification. */
  notify: (title: string, body: string) => void;
}

export class SystemAlerts {
  #memory = NO_ALERTS;
  readonly #deps: SystemAlertsDeps;

  constructor(deps: SystemAlertsDeps) {
    this.#deps = deps;
  }

  /** Which alerts are on now. */
  settings(): AlertSettings {
    return this.#deps.on();
  }

  /** Whether any alert is on, and readings are wanted for them. */
  wanted(): boolean {
    return Object.values(this.#deps.on()).some(Boolean);
  }

  /** A reading came: whatever has just started to hold is said. */
  check(reading: AlertReading): AlertId[] {
    const { say, memory } = checkAlerts(this.#memory, reading, this.#deps.on());
    this.#memory = memory;
    for (const id of say) {
      const { title, body } = alertNote(id, reading, bytes);
      this.#deps.notify(title, body);
    }
    return say;
  }

  /** Forgets what was said, and how long the processor has been busy:
   *  readings stopped, and what still holds is said once they start. */
  forget(): void {
    this.#memory = NO_ALERTS;
  }
}
