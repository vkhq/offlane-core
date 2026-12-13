// SPDX-License-Identifier: GPL-3.0-or-later
// Every command card, in the order what is typed is read against them: a
// phrase names at most one, which a test holds them to.
import { AWAKE_WHY } from './awakeWhy';
import type { Card } from './card';
import { DONT_SLEEP } from './dontSleep';
import { KILL } from './kill';
import { FREE_PORT, PORT, PORTS } from './ports';
import { TOP } from './top';

export const CARDS: readonly Card[] = [
  DONT_SLEEP,
  AWAKE_WHY,
  TOP,
  PORTS,
  PORT,
  FREE_PORT,
  KILL,
];
