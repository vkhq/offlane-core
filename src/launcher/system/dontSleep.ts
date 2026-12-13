// SPDX-License-Identifier: GPL-3.0-or-later
// Don't Sleep: keeps the Mac awake for as long as asked, with macOS's own
// `caffeinate`. "don't sleep", "awake 2h", "caffeinate -t 5400" and "don't
// sleep until 6pm" all name it; a time in the phrase moves its dial there.
import { card } from './card';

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
