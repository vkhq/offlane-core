// SPDX-License-Identifier: GPL-3.0-or-later
// Mac Details: which macOS, chip and memory this Mac has, as rows that ↵
// copies, read at once in the core; and the rest (its model and serial
// number), read from `system_profiler` only once that row is run.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import {
  HARDWARE_ARGS,
  HARDWARE_FILE,
  HARDWARE_LIMIT_MS,
  HARDWARE_MAX_BYTES,
  memoryText,
  readHardware,
  type SystemVersion,
} from '../../../shared/system/macDetails';
import type { RunProgram } from '../../system/processes';
import type { Views } from '../views';
import { card, commandOf } from './card';
import type { PhraseFeature } from './phrases';

export const MAC_DETAILS = card({
  id: 'mac-details',
  title: 'Mac Details',
  phrases: [
    'mac info',
    'mac details',
    'about this mac',
    'about my mac',
    'macos version',
    'mac version',
    'which macos',
    'what macos am i on',
    'what mac do i have',
    'mac model',
    'serial number',
    'mac serial number',
    'sw_vers',
    'system_profiler',
  ],
  program: { file: '/usr/bin/sw_vers', args: [] },
  screen: 'list',
});

const ALL_ROW = phraseItemId(MAC_DETAILS.id, 'all');

export interface MacDetailsDeps {
  /** macOS's version, read at once; null where it can't be. */
  system: () => SystemVersion | null;
  /** The chip's name, read at once; null where it isn't known. */
  chip: () => string | null;
  /** Bytes of memory. */
  memory: () => number;
  /** Runs a program by its full path, with a time limit and a limit on
   *  what it prints. */
  run: RunProgram;
  views: Pick<Views, 'push'>;
  copy: (text: string) => RunResult;
}

export const macDetailsFeature = (deps: MacDetailsDeps): PhraseFeature => ({
  rows: (match) => {
    const system = deps.system();
    const chip = deps.chip();
    const known: LauncherItem[] = [
      ...(system
        ? [
            {
              id: phraseItemId(MAC_DETAILS.id, 'macos'),
              source: 'phrase' as const,
              title: `macOS ${system.version}`,
              subtitle: system.build ? `Build ${system.build}` : 'macOS',
              command: commandOf(MAC_DETAILS),
              actions: ['copy-result' as const],
            },
          ]
        : []),
      ...(chip
        ? [
            {
              id: phraseItemId(MAC_DETAILS.id, 'chip'),
              source: 'phrase' as const,
              title: chip,
              subtitle: 'Chip',
              command: 'sysctl -n machdep.cpu.brand_string',
              actions: ['copy-result' as const],
            },
          ]
        : []),
      {
        id: phraseItemId(MAC_DETAILS.id, 'memory'),
        source: 'phrase',
        title: memoryText(deps.memory()),
        subtitle: 'Memory',
        command: 'sysctl -n hw.memsize',
        actions: ['copy-result'],
      },
    ];
    const all: LauncherItem = {
      id: ALL_ROW,
      source: 'phrase',
      title: 'All Details…',
      subtitle: 'Its model and serial number too',
      command: [HARDWARE_FILE.split('/').at(-1), ...HARDWARE_ARGS].join(' '),
      actions: ['run'],
    };
    return /serial|model|what mac|about|info|profiler/.test(match.phrase)
      ? [all, ...known]
      : [...known, all];
  },
  run: async (_run, _match, row): Promise<RunResult> => {
    if (row.id !== ALL_ROW) return deps.copy(row.title);
    let lines: { label: string; value: string }[] = [];
    try {
      const out = await deps.run(HARDWARE_FILE, HARDWARE_ARGS, {
        timeoutMs: HARDWARE_LIMIT_MS,
        maxBytes: HARDWARE_MAX_BYTES,
      });
      if (out.code === 0) lines = readHardware(out.stdout);
    } catch (error) {
      console.error('[launcher] The Mac’s details couldn’t be read:', error);
    }
    const system = deps.system();
    const shown = [
      ...lines,
      ...(system
        ? [
            {
              label: 'macOS',
              value: system.build
                ? `${system.version} (${system.build})`
                : system.version,
            },
          ]
        : []),
    ];
    if (lines.length === 0) {
      return {
        kind: 'done',
        hide: false,
        toast: 'The Mac’s details couldn’t be read',
      };
    }
    return deps.views.push({
      type: 'detail',
      title: 'Mac Details',
      markdown: '',
      metadata: shown,
    });
  },
});
