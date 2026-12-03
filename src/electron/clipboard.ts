// SPDX-License-Identifier: GPL-3.0-or-later
// The clipboard, as the core reads it: it never writes it, which is the
// screen's work (see types.ts).
import { clipboard } from 'electron';

import { readClipboardPng } from '../clipboardPng';
import { launcherNative } from '../launcher/native';
import type { LauncherPasteboard } from '../launcher/service';

/** The picture on the clipboard, as PNG; one too big isn't read. */
async function readClipboardImage(
  max: number,
): Promise<Buffer | 'too-big' | null> {
  const items = await clipboard.read();
  const item = items.find(({ types }) => types.includes('image/png'));
  if (!item) return null;
  const blob = await item.getType('image/png');
  if (blob.size > max) return 'too-big';
  return Buffer.from(await blob.arrayBuffer());
}

export const pasteboard: LauncherPasteboard = {
  has: (format) => clipboard.has(format),
  filePaths: () => launcherNative()?.filePaths() ?? [],
  readPng: readClipboardPng,
  readText: () => clipboard.readText(),
  changeCount: () => launcherNative()?.changeCount() ?? null,
  readImage: readClipboardImage,
};
