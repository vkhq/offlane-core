// SPDX-License-Identifier: GPL-3.0-or-later
// Security Check: whether FileVault, the firewall, Gatekeeper and System
// Integrity Protection are on. "security check", "firewall" and
// "filevault" name it. Nothing is read until its row is run.
import { phraseItemId } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import { card, commandOf } from './card';
import type { PhraseFeature } from './phrases';

export const SECURITY_CHECK = card({
  id: 'security-check',
  title: 'Security Check',
  phrases: [
    'security check',
    'security status',
    'is my mac secure',
    'is my mac safe',
    'firewall',
    'firewall status',
    'is my firewall on',
    'filevault',
    'filevault status',
    'is filevault on',
    'gatekeeper',
    'gatekeeper status',
    'sip status',
    'system integrity protection',
    'csrutil status',
    'fdesetup status',
    'spctl --status',
  ],
  program: { file: '/usr/bin/fdesetup', args: ['status'] },
  screen: 'list',
});

/** Its one row, which reads and opens the list once it is run. */
export const securityCheckFeature = (
  open: () => Promise<RunResult>,
): PhraseFeature => ({
  rows: () => [
    {
      id: phraseItemId(SECURITY_CHECK.id, 'open'),
      source: 'phrase',
      title: 'Security Check',
      subtitle: 'FileVault, the firewall, Gatekeeper and SIP',
      command: commandOf(SECURITY_CHECK),
      actions: ['run'],
    },
  ],
  run: () => open(),
});
