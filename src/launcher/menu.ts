// SPDX-License-Identifier: GPL-3.0-or-later
// What the menu bar icon's menu lists, as the launcher's service says it;
// the screen draws it (../screen/trayMenu.ts). Types only.
import type { ReadingLine } from '../../shared/launcher/readAloud';
import type { ProjectMenuLine } from '../../shared/projects/launcher';
import type { WorkSessionLine } from '../../shared/launcher/workSessions';
import type { JobStatus } from '../../shared/types';

export interface TrayState {
  /** The launcher's hotkey; null if macOS didn't give it, so it isn't
   *  shown as if it worked. */
  hotkey: string | null;
  downloads: readonly { status: JobStatus }[];
  /** The launcher's runs under way, as their cards say them. */
  runs?: readonly { title: string; detail: string }[];
  /** Those running. */
  timers: readonly { id: string; name: string; ends: string }[];
  /** Whether clipboard history is recording, paused, or neither. */
  clipboard: 'off' | 'on' | 'paused';
  /** While the Mac is kept awake, how: "Staying Awake Until 15:42". */
  awake?: string;
  /** While every microphone is muted. */
  micsMuted?: true;
  /** While a work session runs. */
  workSession?: WorkSessionLine;
  /** While a project is open: its id, name and colour. The command Close
   *  Project (`command:close-project`) puts away what it started. Absent
   *  while none is. */
  project?: ProjectMenuLine;
  /** While External Display Brightness is on. */
  brightness?: true;
  /** While something is read aloud, or paused. */
  reading?: ReadingLine;
}
