// SPDX-License-Identifier: GPL-3.0-or-later
// Background Services: what runs in the background for the person, from
// their own LaunchAgents, Homebrew's among them. "services", "launch
// agents" and "brew services" name it.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import {
  LAUNCHCTL_FILE,
  LAUNCHCTL_LIST_ARGS,
} from '../../../shared/system/services';
import { card, commandOf } from './card';
import type { PhraseFeature } from './phrases';

export const SERVICES = card({
  id: 'services',
  title: 'Background Services',
  phrases: [
    'services',
    'background services',
    'my services',
    'launch agents',
    'launchagents',
    'launch agent',
    'launchctl',
    'launchctl list',
    'brew services',
    'brew services list',
    'homebrew services',
    'what runs in the background',
    'what is running in the background',
    "what's running in the background",
  ],
  program: { file: LAUNCHCTL_FILE, args: LAUNCHCTL_LIST_ARGS },
  screen: 'list',
});

/** Its one row, which reads and opens the list once it is run. */
export const servicesFeature = (
  open: () => Promise<RunResult>,
): PhraseFeature => ({
  rows: () => [
    {
      id: phraseItemId(SERVICES.id, 'open'),
      source: 'phrase',
      title: 'Background Services',
      subtitle: 'What runs in the background for you',
      command: commandOf(SERVICES),
      actions: ['run'],
    },
  ],
  run: () => open(),
});
