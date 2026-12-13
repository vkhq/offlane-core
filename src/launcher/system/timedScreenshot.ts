// SPDX-License-Identifier: GPL-3.0-or-later
// Screenshot in 5 Seconds: "screenshot in 10s", "timed screenshot". The
// panel goes, macOS's own `screencapture` waits and takes the whole screen
// into the Screenshots folder, and a notification says where it is.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import {
  MAX_SCREENSHOT_WAIT,
  screenshotTitle,
  screenshotWait,
  waitTooLong,
} from '../../../shared/system/timedScreenshot';
import { card } from './card';
import type { PhraseFeature } from './phrases';

export const TIMED_SCREENSHOT = card({
  id: 'timed-screenshot',
  title: 'Screenshot in 5 Seconds',
  phrases: [
    'timed screenshot',
    'delayed screenshot',
    'screenshot timer',
    'screenshot with timer',
    'screenshot with a timer',
    'screenshot later',
    'screenshot in {seconds}',
    'screenshot in {seconds}s',
    'screenshot in {seconds} s',
    'screenshot in {seconds} sec',
    'screenshot in {seconds} secs',
    'screenshot in {seconds} second',
    'screenshot in {seconds} seconds',
    'screen shot in {seconds} seconds',
    'take a screenshot in {seconds} seconds',
    'screencapture -T {seconds}',
  ],
  program: { file: '/usr/sbin/screencapture', args: ['-T', '5'] },
  screen: 'list',
});

export interface TimedScreenshotDeps {
  /** Hides the panel, waits `wait` seconds and takes the whole screen,
   *  saying where the picture is once it is saved. Resolves once it has
   *  started. */
  capture: (wait: number) => Promise<RunResult>;
}

export function timedScreenshotFeature(
  deps: TimedScreenshotDeps,
): PhraseFeature {
  return {
    rows: ({ blanks }) => {
      const wait = screenshotWait(blanks.seconds);
      return [
        {
          id: phraseItemId(TIMED_SCREENSHOT.id, 'take'),
          source: 'phrase',
          title: screenshotTitle(wait),
          subtitle: waitTooLong(blanks.seconds)
            ? `At most ${MAX_SCREENSHOT_WAIT} seconds`
            : 'The whole screen, into your Screenshots folder',
          enter: 'Take Screenshot',
          actions: ['run'],
        },
      ];
    },
    run: (_run, { blanks }) => deps.capture(screenshotWait(blanks.seconds)),
  };
}
