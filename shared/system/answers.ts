// SPDX-License-Identifier: GPL-3.0-or-later
// Answer rows: a value the core reads at once (an address, the free space,
// how long the Mac has been on, the battery's charge) shown as a row whose
// ↵ copies it, as the calculator's answer is. What each says is decided
// here; nothing here reads the Mac. The battery's health is the one part
// read from a program, `system_profiler`, only once its row is run. No
// Electron, Node or React imports, so the core, the launcher page and the
// unit tests load it.
import { bytes, hoursMinutes, percent } from './gauges';
import type { PowerSource } from './readings';

/** An answer: the value, large, and what it is, under it. */
export interface Answer {
  title: string;
  subtitle: string;
}

const plural = (count: number, one: string) =>
  `${count} ${one}${count === 1 ? '' : 's'}`;

/** How long the Mac has been on, from its uptime in seconds: "Up 46 days",
 *  "Up 2 days 3 hours", "Up 3 hours 12 minutes", "Up 4 minutes". */
export function uptimeText(seconds: number): string {
  const minutes = Math.max(0, Math.floor(seconds / 60));
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days >= 7) return `Up ${plural(days, 'day')}`;
  if (days >= 1) {
    const rest = hours % 24;
    return rest === 0
      ? `Up ${plural(days, 'day')}`
      : `Up ${plural(days, 'day')} ${plural(rest, 'hour')}`;
  }
  if (hours >= 1) {
    const rest = minutes % 60;
    return rest === 0
      ? `Up ${plural(hours, 'hour')}`
      : `Up ${plural(hours, 'hour')} ${plural(rest, 'minute')}`;
  }
  return `Up ${plural(minutes, 'minute')}`;
}

/** The startup disk's space: "245 GB free", of how much. */
export function diskAnswer(free: number, total: number): Answer {
  const used = total > 0 ? Math.min(1, Math.max(0, 1 - free / total)) : 0;
  return {
    title: `${bytes(free)} free`,
    subtitle: `Of ${bytes(total)} on the startup disk, ${percent(used)} used`,
  };
}

/** The battery's charge and what it is doing, as a row. */
export function batteryAnswer(power: PowerSource): Answer {
  const charge =
    power.percent === null ? 'Battery' : percent(power.percent / 100);
  if (power.onBattery) {
    return {
      title: charge,
      subtitle:
        power.minutesLeft >= 0
          ? `On battery, ${hoursMinutes(power.minutesLeft)} left`
          : 'On battery, working out the time left',
    };
  }
  if (power.charged || (!power.charging && power.percent === 100)) {
    return { title: charge, subtitle: 'Charged, on the power adapter' };
  }
  if (power.charging) {
    return {
      title: charge,
      subtitle:
        power.minutesToFull > 0
          ? `Charging, full in ${hoursMinutes(power.minutesToFull)}`
          : 'Charging',
    };
  }
  return { title: charge, subtitle: 'On the power adapter, not charging' };
}

/** Where the battery's health is read from: its condition, how much it
 *  holds of what it held new, and how many times it has been charged. */
export const POWER_FILE = '/usr/sbin/system_profiler';
export const POWER_ARGS = ['SPPowerDataType', '-json'] as const;
/** How long it may take: it asks the battery itself. */
export const POWER_LIMIT_MS = 10_000;

/** The battery's health, as `system_profiler` says it. */
export interface BatteryHealth {
  /** "Good", "Service Recommended"; null where it isn't said. */
  condition: string | null;
  /** "89%"; null where it isn't said. */
  maximum: string | null;
  cycles: number | null;
}

/** A short text `system_profiler` gives, if it reads as one: no more than
 *  a few plain words. */
const shortText = (value: unknown): string | null =>
  typeof value === 'string' && /^[\p{L}\p{N} %.,'’-]{1,40}$/u.test(value)
    ? value
    : null;

/**
 * The battery's health, from what `system_profiler SPPowerDataType -json`
 * printed; null where it holds no battery, or isn't that.
 */
export function readBatteryHealth(text: string): BatteryHealth | null {
  let read: unknown;
  try {
    read = JSON.parse(text);
  } catch {
    return null;
  }
  const sections = (read as { SPPowerDataType?: unknown } | null)
    ?.SPPowerDataType;
  if (!Array.isArray(sections)) return null;
  for (const section of sections) {
    const info = (section as Record<string, unknown> | null)?.[
      'sppower_battery_health_info'
    ];
    if (!info || typeof info !== 'object') continue;
    const health = info as Record<string, unknown>;
    const cycles = health.sppower_battery_cycle_count;
    return {
      condition: shortText(health.sppower_battery_health),
      maximum: shortText(health.sppower_battery_health_maximum_capacity),
      cycles:
        typeof cycles === 'number' &&
        Number.isSafeInteger(cycles) &&
        cycles >= 0
          ? cycles
          : null,
    };
  }
  return null;
}

/** The battery's health in words, a line each. */
export function healthLines(
  health: BatteryHealth,
): { label: string; value: string }[] {
  return [
    ...(health.condition
      ? [{ label: 'Condition', value: health.condition }]
      : []),
    ...(health.maximum
      ? [{ label: 'Maximum Capacity', value: health.maximum }]
      : []),
    ...(health.cycles === null
      ? []
      : [{ label: 'Cycle Count', value: String(health.cycles) }]),
  ];
}
