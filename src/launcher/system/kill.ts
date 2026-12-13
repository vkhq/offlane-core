// SPDX-License-Identifier: GPL-3.0-or-later
// Kill by Name: the apps and processes running with a name, to end. Never
// by a number or a pattern: "kill 3000" is a port, and a name is only
// words.
import { card } from './card';

export const KILL = card({
  id: 'kill',
  title: 'Kill by Name',
  phrases: [
    'kill {name}',
    'kill -9 {name}',
    'killall {name}',
    'killall -9 {name}',
    'pkill {name}',
    'pkill -9 {name}',
    'force quit {name}',
    'end process {name}',
  ],
  program: { file: '/usr/bin/pgrep', args: ['-l'] },
  screen: 'list',
});
