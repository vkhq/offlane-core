// SPDX-License-Identifier: GPL-3.0-or-later
// Copied pictures, as a source of the queue that reads pictures' text
// (../../screenshots/queue.ts), so that a picture is found by the words in
// it. Which picture is next, and how reading it went, is clipboard
// history's to keep (./history.ts): nothing waits here.
//
// An engine reads a file, and clipboard history keeps pictures only sealed,
// so a picture is written out for as long as it is read, in a folder of its
// own that only the person can open, under a name that says nothing, and
// deleted as soon as reading ends, however it ends. Any left by a crash go
// as the launcher starts, and with clipboard history when it is cleared.
// No Electron import, so unit tests can load it.
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { TextEngine } from '../../../../shared/launcher/screenshots';
import type {
  LentPicture,
  QueueItem,
  QueueSource,
} from '../../screenshots/queue';

import type { ClipHistory } from './history';

export interface ClipPicturesDeps {
  history: Pick<
    ClipHistory,
    | 'nextUnread'
    | 'unreadDue'
    | 'setImageText'
    | 'imageUnread'
    | 'image'
    | 'get'
  >;
  /** The folder pictures are written out in while they are read. */
  dir: string;
}

/** A picture as clipboard history knows it. */
const pictureOf = (item: QueueItem) => ({ id: item.id, created: item.stamp });

export class ClipPictures implements QueueSource {
  constructor(private readonly deps: ClipPicturesDeps) {}

  next(now: number): QueueItem | null {
    const picture = this.deps.history.nextUnread(now);
    return picture && { id: picture.id, file: '', stamp: picture.created };
  }

  nextDue(): number | null {
    return this.deps.history.unreadDue();
  }

  /** Writes the picture out to be read; null if it was deleted, or
   *  clipboard history turned off, since its turn came. */
  async lend(item: QueueItem): Promise<LentPicture | null> {
    const { history, dir } = this.deps;
    const png = await history.image(item.id);
    // Its id may be another copy's by now.
    if (!png || history.get(item.id)?.created !== item.stamp) return null;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${randomUUID()}.png`);
    const back = () => rm(file, { force: true });
    try {
      await writeFile(file, png, { mode: 0o600, flag: 'wx' });
    } catch (error) {
      // Half-written, it goes too.
      await back().catch(() => {});
      throw error;
    }
    return { file, back };
  }

  done(item: QueueItem, text: string, engine: TextEngine): void {
    this.deps.history.setImageText(pictureOf(item), text, engine);
  }

  failed(item: QueueItem, now: number): void {
    this.deps.history.imageUnread(pictureOf(item), now);
  }

  /** Deletes every picture written out to be read: those a crash left, or
   *  all of them as clipboard history is cleared. Never throws. */
  async removeFiles(): Promise<void> {
    const { dir } = this.deps;
    const names = await readdir(dir).catch(() => [] as string[]);
    for (const name of names) {
      await rm(path.join(dir, name), { force: true }).catch((error) =>
        console.error(
          '[launcher] A picture written out to be read stayed behind:',
          error instanceof Error ? error.message : 'unknown error',
        ),
      );
    }
  }
}
