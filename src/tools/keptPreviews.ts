// SPDX-License-Identifier: GPL-3.0-or-later
// Tools' previews waiting to be fetched: each one's file is kept from when
// it is made until its last piece has been read, and belongs to the caller
// that made it. This is the only owner of those files, so each is deleted
// from here whatever ends it: it was fetched, cancelled or replaced, its
// caller went, or nobody asked for it in time.
import { rmSync } from 'node:fs';

import type { OwnerKey } from '../../shared/core/owner';

/** How long a preview's file waits for its next piece to be asked for. */
export const PREVIEW_KEPT_MS = 60_000;

type Kept = {
  owner: OwnerKey;
  id: string;
  file: string;
  timer: NodeJS.Timeout;
};

export class KeptPreviews {
  private readonly kept = new Map<string, Kept>();

  constructor(private readonly keptMs = PREVIEW_KEPT_MS) {}

  private key(owner: OwnerKey, id: string) {
    return `${owner}|${id}`;
  }

  /** Takes `file` as the caller's preview `id`, in place of any before. */
  keep(owner: OwnerKey, id: string, file: string): void {
    this.drop(owner, id);
    const timer = setTimeout(() => this.drop(owner, id), this.keptMs);
    // A preview nobody fetched never keeps the process going.
    timer.unref();
    this.kept.set(this.key(owner, id), { owner, id, file, timer });
  }

  /** The caller's preview `id`, given its full time again as it is still
   *  being fetched; null if there is none. */
  use(owner: OwnerKey, id: string): string | null {
    const found = this.kept.get(this.key(owner, id));
    if (!found) return null;
    found.timer.refresh();
    return found.file;
  }

  /** Deletes the caller's preview `id`. Given `file`, only if it is still
   *  that one, not another made since with the same id. */
  drop(owner: OwnerKey, id: string, file?: string): void {
    const key = this.key(owner, id);
    const found = this.kept.get(key);
    if (!found || (file !== undefined && found.file !== file)) return;
    clearTimeout(found.timer);
    this.kept.delete(key);
    try {
      rmSync(found.file, { force: true });
    } catch {
      // It couldn't be deleted now: the whole folder is cleared at launch.
    }
  }

  /** Deletes every preview whose owner `which` holds for. */
  dropWhere(which: (owner: OwnerKey) => boolean): void {
    for (const { owner, id } of this.kept.values()) {
      if (which(owner)) this.drop(owner, id);
    }
  }
}
