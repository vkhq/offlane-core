// SPDX-License-Identifier: GPL-3.0-or-later
// Worker processes of the app's own, for the core's engines (see types.ts).
import { utilityProcess } from 'electron';

import type { CoreFork } from './types';

export const fork: CoreFork = (file, args, options) =>
  utilityProcess.fork(file, args, options);
