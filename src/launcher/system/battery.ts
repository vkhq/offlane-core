// SPDX-License-Identifier: GPL-3.0-or-later
// Battery: its charge and what it is doing, read at once as the menu bar's
// gauge reads it, as a row that ↵ copies; and its health (its condition,
// what it holds of what it held new, its cycles), read from macOS's
// `system_profiler` only once that row is run.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import {
  batteryAnswer,
  type BatteryHealth,
  healthLines,
  POWER_ARGS,
  POWER_FILE,
} from '../../../shared/system/answers';
import type { PowerSource } from '../../../shared/system/readings';
import { card, commandOf } from './card';
import type { PhraseFeature } from './phrases';
import type { Views } from '../views';

export const BATTERY = card({
  id: 'battery',
  title: 'Battery',
  phrases: [
    'battery',
    'battery level',
    'battery status',
    'battery life',
    'battery health',
    'battery condition',
    'battery cycles',
    'battery cycle count',
    'cycle count',
    'pmset -g batt',
  ],
  program: { file: '/usr/bin/pmset', args: ['-g', 'batt'] },
  screen: 'list',
});

const CHARGE_ROW = phraseItemId(BATTERY.id, 'charge');
const HEALTH_ROW = phraseItemId(BATTERY.id, 'health');

export interface BatteryDeps {
  /** The battery as it is now, read at once; null on a Mac without one. */
  power: () => PowerSource | null;
  /** Its health, read from system_profiler; null where it couldn't be. */
  health: () => Promise<BatteryHealth | null>;
  copy: (text: string) => RunResult;
  views: Pick<Views, 'push'>;
}

export const batteryFeature = (deps: BatteryDeps): PhraseFeature => ({
  rows: (match) => {
    const power = deps.power();
    if (!power) return [];
    const rows: LauncherItem[] = [
      {
        id: CHARGE_ROW,
        source: 'phrase',
        ...batteryAnswer(power),
        command: commandOf(BATTERY),
        actions: ['copy-result'],
      },
      {
        id: HEALTH_ROW,
        source: 'phrase',
        title: 'Battery Health',
        subtitle: 'Its condition, capacity and cycles',
        command: [POWER_FILE.split('/').at(-1), ...POWER_ARGS].join(' '),
        actions: ['run'],
      },
    ];
    return /health|condition|cycle/.test(match.phrase) ? rows.reverse() : rows;
  },
  run: async (_run, _match, row) => {
    if (row.id === CHARGE_ROW) return deps.copy(row.title);
    const health = await deps.health();
    const lines = health ? healthLines(health) : [];
    if (lines.length === 0) {
      return {
        kind: 'done',
        hide: false,
        toast: 'The battery’s health couldn’t be read',
      };
    }
    return deps.views.push({
      type: 'detail',
      title: 'Battery Health',
      markdown: '',
      metadata: lines,
    });
  },
});
