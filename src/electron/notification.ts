// SPDX-License-Identifier: GPL-3.0-or-later
// Notifications, which only the core posts (see types.ts).
import { Notification } from 'electron';

import type { NoteWindow } from '../launcher/service/notify';
import type { LauncherNotifier } from '../launcher/service';
import { reveal } from './shell';

/** Notifications that can still be clicked: one that is collected as garbage
 *  no longer can. */
const shown = new Set<Notification>();

/** Shows a notification; clicked, shows `file` in Finder. */
function showNotification(
  { title, body, file }: { title: string; body: string; file?: string },
  onRefused: () => void,
): void {
  const notification = new Notification({
    title,
    body,
    ...(file && { actions: [{ type: 'button', text: 'Reveal' }] }),
  });
  shown.add(notification);
  const gone = () => void shown.delete(notification);
  const show = () => {
    gone();
    if (file) void reveal(file);
  };
  notification.on('click', show);
  notification.on('action', show);
  notification.on('close', gone);
  // The person turned them off, or the app isn't signed.
  notification.on('failed', (_event, error) => {
    gone();
    console.warn('[launcher] notification not shown:', error);
    onRefused();
  });
  notification.show();
}

/** A notification for a run that ended, with buttons. */
function makeNote({
  title,
  body,
  buttons,
}: {
  title: string;
  body: string;
  buttons: readonly string[];
}): NoteWindow {
  return new Notification({
    title,
    body,
    actions: buttons.map((text) => ({ type: 'button' as const, text })),
  }) as NoteWindow;
}

export const notifier: LauncherNotifier = {
  show: showNotification,
  make: makeNote,
};
