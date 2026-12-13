// SPDX-License-Identifier: GPL-3.0-or-later
// Don't Sleep: keeps the Mac awake for as long as asked, with macOS's own
// `caffeinate`. "don't sleep", "awake 2h", "caffeinate -t 5400" and "don't
// sleep until 6pm" all name it; a time in the phrase moves its dial there.
import { stopOf } from '../../../shared/launcher/dial';
import { askedLength, awakeDial } from '../../../shared/launcher/dontSleep';
import {
  type AwakeState,
  awakeLine,
} from '../../../shared/launcher/systemState';
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunDone, RunResult } from '../../../shared/launcher/types';
import type { AwakeRequest } from '../features/awake';
import { card } from './card';
import type { PhraseFeature } from './phrases';

export const DONT_SLEEP = card({
  id: 'dont-sleep',
  title: 'Don’t Sleep',
  phrases: [
    "don't sleep",
    "don't sleep {time}",
    "don't sleep for {time}",
    "don't sleep until {clock}",
    "don't sleep forever",
    "don't sleep for eternity",
    "don't let my mac sleep",
    "don't let the mac sleep",
    'no sleep',
    'no sleep {time}',
    'no sleep for {time}',
    'stay awake {time}',
    'stay awake for {time}',
    'stay awake until {clock}',
    'keep awake {time}',
    'keep awake for {time}',
    'keep awake until {clock}',
    'keep my mac awake',
    'keep the mac awake',
    'awake',
    'awake {time}',
    'awake for {time}',
    'awake until {clock}',
    'caffeinate',
    'caffeinate {time}',
    'caffeinate -d',
    'caffeinate -i',
    'caffeinate -di',
    'caffeinate -t {seconds}',
    'caffeinate -di -t {seconds}',
    'caffeinate -dit {seconds}',
    'caffeine',
    'caffeine {time}',
  ],
  program: { file: '/usr/bin/caffeinate', args: ['-di'] },
  screen: 'dial',
});

/** Row ids, under the card's. */
const DIAL_ROW = phraseItemId(DONT_SLEEP.id, 'dial');
const UNTIL_ROW = phraseItemId(DONT_SLEEP.id, 'until');
const STOP_ROW = phraseItemId(DONT_SLEEP.id, 'stop');

export interface DontSleepDeps {
  /** Keeps the Mac awake as asked, in place of how it was, and says so. */
  stayAwake: (request: AwakeRequest) => RunDone;
  /** Lets the Mac sleep again, and says so. */
  letSleep: () => Promise<RunResult>;
  /** Asks which command or app to stay awake for: until something
   *  finishes. */
  chooseUntil: () => Promise<RunResult>;
  /** How it is being kept awake now; null while it isn't. */
  state: () => AwakeState | null;
  now: () => number;
  timeZone: () => string;
  locale: () => string;
}

/**
 * Don't Sleep's rows: Let the Mac Sleep Again first while it is kept
 * awake; the dial, at the time the phrase holds or at two hours; and,
 * unless a time was typed, Until Something Finishes. ↵ keeps the Mac awake
 * at the stop chosen, ⌘↵ the same with the screen let turn off.
 */
export function dontSleepFeature(deps: DontSleepDeps): PhraseFeature {
  const clock = () => ({
    now: deps.now(),
    timeZone: deps.timeZone(),
    locale: deps.locale(),
  });
  return {
    rows: (match) => {
      const { dial } = awakeDial(match, clock());
      const chosen = dial.stops[dial.at];
      const state = deps.state();
      return [
        ...(state
          ? [
              {
                id: STOP_ROW,
                source: 'phrase' as const,
                title: 'Let the Mac Sleep Again',
                subtitle: awakeLine(state),
                actions: ['let-sleep' as const],
              },
            ]
          : []),
        {
          id: DIAL_ROW,
          source: 'phrase',
          title: chosen.title,
          subtitle: chosen.note,
          dial,
          ...(chosen.command && { command: chosen.command }),
          actions: ['stay-awake', 'stay-awake-screen-off'],
        },
        ...(askedLength(match, clock()) === undefined
          ? [
              {
                id: UNTIL_ROW,
                source: 'phrase' as const,
                title: 'Until Something Finishes…',
                subtitle: 'Choose a command or an app',
                actions: ['stay-awake' as const],
              },
            ]
          : []),
      ];
    },
    run: (run, match, row) => {
      if (row.id === STOP_ROW) return deps.letSleep();
      if (row.id === UNTIL_ROW) return deps.chooseUntil();
      const { dial, lengths } = awakeDial(match, clock());
      const at = run.stop ?? dial.at;
      if (!stopOf(dial, at)) {
        throw new Error('That time isn’t on the dial any more');
      }
      const ms = lengths[at];
      return deps.stayAwake({
        ...(ms !== null && { ms }),
        screenOff: run.action === 'stay-awake-screen-off',
      });
    },
  };
}
